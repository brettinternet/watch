import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { CommonSourceFields, floors } from "../../core/config";
import { agentCacheDir, serverEnv } from "../../core/slack-env";
import {
  type CollectorModule,
  type DoctorCheck,
  collectorRegistry,
  signalToNormalized,
} from "../contract";
import { parseCsv } from "../csv";
import type { Resolver } from "../resolver";
import type { CollectCtx, Signal } from "../signal";

export const slackConfigSchema = z
  .object({
    url: z.url().optional(), // workspace URL, e.g. https://acme.slack.com; enables message links
    channel_types: z.enum(["all", "dm", "group_dm", "partner", "internal"]).default("all"),
    mentions_only: z.boolean().default(false),
    thread_mentions: z.boolean().default(true), // also collect thread replies that mention me or are in my threads
    max_channels: z.number().int().positive().default(30),
    max_messages_per_channel: z.number().int().positive().default(10),
    exclude_channels: z
      .array(
        z
          .string()
          .transform((c) => c.replace(/^#/, ""))
          .pipe(z.string().min(1)),
      )
      .default([]),
    // Channel name (with or without #) → minimum priority for its messages
    priority_channels: floors(z.string().min(1), (k) => k.replace(/^#/, "")),
    // Track Slack "Later" (saved) messages as explicit follow-ups (requires xoxc/xoxd tokens)
    saved: z.boolean().default(false),
    ...CommonSourceFields,
  })
  .strict();
export type SlackSource = z.infer<typeof slackConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    slack: SlackSource;
  }
}

export { agentCacheDir, serverEnv };

const TIMEOUT_MS = 5 * 60_000; // first sync of a large workspace's user/channel cache is slow

export function hasSlackTokens(name: string, env: Record<string, string | undefined>): boolean {
  const prefix = `SLACK_${name.toUpperCase()}_`;
  return Boolean(
    (env[`${prefix}XOXC_TOKEN`] && env[`${prefix}XOXD_TOKEN`]) || env[`${prefix}XOXP_TOKEN`],
  );
}

/**
 * `SLACK_<NAME>_*` variables become this workspace's `SLACK_MCP_*` server settings
 * (e.g. SLACK_ACME_XOXC_TOKEN → SLACK_MCP_XOXC_TOKEN). Nothing else is inherited, so one
 * workspace's server never sees another's tokens.
 */
export type WebApi = (method: string, args?: Record<string, string>) => Promise<any>;

/**
 * Whether this workspace allows direct Slack web API calls via Bun's fetch (using the desktop
 * User-Agent, without slack-mcp-server's custom TLS). Enabled by default for desktop-session
 * (`xoxc`/`xoxd`) workspaces; set `SLACK_<NAME>_DIRECT_WEB_API=false` to restrict the workspace
 * strictly to slack-mcp-server's custom TLS.
 */
export function directWebApiAllowed(
  name: string,
  env: Record<string, string | undefined>,
): boolean {
  const prefix = `SLACK_${name.toUpperCase()}_`;
  if (!env[`${prefix}XOXC_TOKEN`] || !env[`${prefix}XOXD_TOKEN`]) return false;
  return env[`${prefix}DIRECT_WEB_API`]?.toLowerCase() !== "false";
}

/**
 * Slack's internal web API with this workspace's desktop session, for endpoints
 * slack-mcp-server lacks (reactions.get, agenda Home tab, thread mark_read, saved.add, and
 * doctor's auth.test). Uses Bun's fetch with the required desktop User-Agent (not
 * slack-mcp-server's custom TLS); governed by `SLACK_<NAME>_DIRECT_WEB_API`.
 */
export function webApi(name: string, env: Record<string, string | undefined>): WebApi {
  const out = serverEnv(name, env, "");
  const prefix = `SLACK_${name.toUpperCase()}_`;
  const token = out.SLACK_MCP_XOXC_TOKEN;
  if (!token) throw new Error(`needs ${prefix}XOXC_TOKEN/XOXD_TOKEN`);
  if (env[`${prefix}DIRECT_WEB_API`]?.toLowerCase() === "false") {
    throw new Error(
      `${prefix}DIRECT_WEB_API=false disables direct web API calls (only slack-mcp-server's custom TLS is allowed)`,
    );
  }
  return async (method, args = {}) => {
    const form = new FormData();
    form.set("token", token);
    for (const [k, v] of Object.entries(args)) form.set(k, v);
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      body: form,
      headers: { cookie: `d=${out.SLACK_MCP_XOXD_TOKEN}`, "user-agent": out.SLACK_MCP_USER_AGENT! },
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as any;
    if (!json.ok) throw new Error(`slack/${name} ${method}: ${json.error ?? "failed"}`);
    return json;
  };
}

type Call = (tool: string, args: Record<string, unknown>) => Promise<Record<string, string>[]>;
export type CallText = (tool: string, args: Record<string, unknown>) => Promise<string>;

/** A workspace's running server, reused across collection, context, follow-ups, and built-in
 * mark_read so one triage run opens one Slack session per source. */
export type SlackServer = Workspace & {
  call: Call;
  callText: CallText;
  close: () => Promise<void>;
};

/** What turns this workspace's message rows into signals. */
type Workspace = { users: Users; channels: Channel[]; me: Me };

/** What tells which messages are meant for me. */
type Me = {
  /** Empty when search finds no message of mine to learn it from. */
  id: string;
  /** User groups I belong to. */
  groups: Set<string>;
  /** `channel:thread` of the threads I started or replied in lately. */
  threads: Set<string>;
  /** Channel → timestamps of my recent top-level messages there. */
  posts: Map<string, string[]>;
  /** My recent messages; a reply here resolves a follow-up. */
  mine: Mine[];
};

export type Mine = { channel: string; ts: string; thread?: string };

/** Stream of thread replies found by search, which carry no unread state. */
export const THREAD_STREAM = "thread-mentions";

/**
 * Channel id → last-read ts ("" if never) of each channel with unread messages, scanned with the
 * source's own filters. Fixed-width "seconds.micros" timestamps compare as strings.
 */
export async function lastRead(
  client: Client | CallText,
  source: SlackSource | undefined,
): Promise<Map<string, string>> {
  const invoke: CallText =
    typeof client === "function" ? client : (tool, args) => callText(client, tool, args);
  const text = await invoke("conversations_unreads", {
    include_messages: false,
    channel_types: source?.channel_types,
    mentions_only: source?.mentions_only,
    max_channels: source?.max_channels,
  });
  // xoxp tokens prepend a note to the CSV.
  const rows = parseCsv(text.slice(Math.max(0, text.indexOf("ChannelID"))));
  return new Map(rows.map((r) => [r.ChannelID ?? "", r.LastRead ?? ""]));
}

/** Starts a workspace's slack-mcp-server with `env`. Caller must `close()` the client. */
export async function connectServer(name: string, env: Record<string, string>): Promise<Client> {
  const transport = new StdioClientTransport({
    command: "slack-mcp-server",
    args: ["--transport", "stdio"],
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "watch", version: "1" });
  try {
    await client.connect(transport, { timeout: TIMEOUT_MS });
  } catch (e) {
    // The server exits at startup on invalid_auth, so connect just sees the pipe close.
    await client.close();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      `${msg} — if the log shows invalid_auth, the stealth tokens expired; re-run: task setup:slack ${name}`,
    );
  }
  return client;
}

/** Slack errors from its own side that usually clear within seconds. */
const TRANSIENT = /\b(internal_error|fatal_error|service_unavailable|request_timeout)\b/;
const RETRY_DELAYS_MS = [2_000, 5_000];

/** Calls a tool and returns its text, retrying transient Slack errors and throwing on others. */
export async function callText(
  client: Client,
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const result = await client.callTool({ name: tool, arguments: args }, { timeout: TIMEOUT_MS });
    const text = (result.content as { type: string; text?: string }[])
      .flatMap((c) => (c.type === "text" && c.text ? [c.text] : []))
      .join("");
    if (!result.isError) return text;
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined || !TRANSIENT.test(text)) throw new Error(`${tool}: ${text}`);
    console.warn(`${tool}: ${text}; retrying`);
    await Bun.sleep(delay);
  }
}

/**
 * The cache for servers that agents use, apart from the one triage reads so they never write
 * it mid-run; seeded from it to skip the slow first sync.
 */
export const SLACK_CONCURRENCY = 4;

/** Runs `fn` over `items` with at most `limit` in flight, preserving input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

function fetchUnreads(call: Call, source: SlackSource): Promise<Row[]> {
  return call("conversations_unreads", {
    include_messages: true,
    channel_types: source.channel_types,
    mentions_only: source.mentions_only,
    max_channels: source.max_channels,
    max_messages_per_channel: source.max_messages_per_channel,
  });
}

/**
 * Starts this workspace's server and collects its signals, overlapping `conversations_unreads`
 * with `whoAmI`. Exposes read tools by default; `markRead` also enables `conversations_mark` for
 * triage's built-in `mark_read` action. Caller must `close()` the returned server.
 */
export async function openAndCollectSlack(
  name: string,
  source: SlackSource,
  ctx: CollectCtx,
  { markRead = false }: { markRead?: boolean } = {},
): Promise<{ server: SlackServer; signals: Signal[] }> {
  const cacheDir = join(ctx.stateDir, "slack", name);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const client = await connectServer(
    name,
    serverEnv(name, ctx.env, cacheDir, { markRead, saved: source.saved }),
  );
  const text: CallText = (tool, args) => callText(client, tool, args);
  const call: Call = async (tool, args) => parseCsv(await text(tool, args));
  try {
    const channels = readChannels(cacheDir);
    const unreadsPromise = fetchUnreads(call, source);
    // Prevent unhandled rejection if whoAmI throws before unreadsPromise is awaited.
    unreadsPromise.catch(() => {});
    const me = await whoAmI(call, ctx.since, channels);
    const server: SlackServer = {
      call,
      callText: text,
      users: readUsers(cacheDir),
      channels,
      me,
      close: () => client.close(),
    };
    const signals = await collectSlack(name, source, ctx, server, unreadsPromise);
    return { server, signals };
  } catch (e) {
    await client.close();
    throw e;
  }
}

// Search indexes with a delay. Taking only settled results keeps the mentions cursor from
// skipping a reply that is indexed after a newer one.
const SEARCH_LAG_S = 120;

/** Slack's after: excludes the given day, so start a day early; unseen() applies max_age. */
const searchAfter = (since: string) =>
  new Date(Date.parse(since) - 864e5).toISOString().slice(0, 10);

const MAX_MY_PAGES = 5;

/** My id, groups, and recent messages. Search finds me by my own messages. */
export async function whoAmI(call: Call, since: string, channels: Channel[]): Promise<Me> {
  const groupsPromise = call("usergroups_me", { action: "list" }).catch((e: unknown) => {
    console.warn(`usergroups_me: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  });
  const recent: Row[] = [];
  let cursor = "";
  let truncated = false;
  for (let page = 0; page < MAX_MY_PAGES; page++) {
    const rows = await call("conversations_search_messages", {
      search_query: "from:me",
      filter_date_after: searchAfter(since),
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    recent.push(...rows);
    const next = rows.at(-1)?.Cursor || "";
    if (!next || next === cursor) {
      cursor = "";
      break;
    }
    cursor = next;
    if (page === MAX_MY_PAGES - 1) truncated = true;
  }
  if (truncated) {
    console.warn(
      `slack whoAmI: capped at ${recent.length} from:me messages (${MAX_MY_PAGES} pages); older replies may be missed`,
    );
  }
  const [any] = recent.length
    ? recent
    : await call("conversations_search_messages", { search_query: "from:me", limit: 1 });
  const id = any?.UserID ?? "";
  const groups = await groupsPromise;
  const channel = channelNamer(channels);
  const threads = new Set<string>();
  const posts = new Map<string, string[]>();
  const mine: Mine[] = [];
  for (const r of recent) {
    if (!r.MsgID) continue;
    const name = channel(r.Channel ?? "");
    const thread = r.ThreadTs && r.ThreadTs !== r.MsgID ? r.ThreadTs : undefined;
    mine.push({ channel: name, ts: r.MsgID, ...(thread ? { thread } : {}) });
    // Search rows carry a thread only for replies; any top-level message may start one.
    threads.add(`${name}:${r.ThreadTs || r.MsgID}`);
    if (!r.ThreadTs || r.ThreadTs === r.MsgID)
      posts.set(name, [...(posts.get(name) ?? []), r.MsgID]);
  }
  return { id, groups: new Set(groups.flatMap((g) => g.id || [])), threads, posts, mine };
}

/** True when `value` looks like a raw Slack channel/DM/group ID (e.g. C08ABC1234). */
export function isSlackChannelId(value: string): boolean {
  return /^[CDG][A-Z0-9]{6,}$/.test(value);
}

/**
 * Maps the channel ids that search and history rows carry ("C123 (#name)" or "C123") to the
 * unread scan's channel names, so keys, cursors, and my threads line up. Preserves inline names
 * ("C123 (#name)" → "#name") when a channel isn't in the local cache yet.
 */
export function channelNamer(channels: readonly Channel[]): (raw: string) => string {
  const names = new Map(channels.map((c) => [c.id, c.name]));
  return (raw) => {
    const match = /^(\S+) \(([^)]+)\)$/.exec(raw);
    if (match) {
      const [, id, inlineName] = match;
      return names.get(id!) ?? inlineName!;
    }
    return names.get(raw) ?? raw;
  };
}

/**
 * Best-effort resolution of bare uncached Slack channel IDs seen in message rows: first re-reads
 * `channels_cache_v2.json` (which slack-mcp-server may finish writing after startup), then falls
 * back to `conversations.info` when direct Web API access is allowed. Mutates `server.channels` in
 * place so downstream signal building, link generation, and markup formatting all see the names.
 */
export async function resolveUncachedChannels(
  name: string,
  ctx: Pick<CollectCtx, "stateDir" | "env">,
  server: Pick<SlackServer, "channels" | "users">,
  rows: readonly Row[],
  api?: WebApi,
): Promise<void> {
  const knownIds = new Set(server.channels.map((c) => c.id));
  const collectMissing = () => {
    const namer = channelNamer(server.channels);
    const missing = new Set<string>();
    for (const r of rows) {
      const raw = r.Channel?.trim();
      if (!raw) continue;
      const mapped = namer(raw);
      if (isSlackChannelId(mapped) && !knownIds.has(mapped)) missing.add(mapped);
    }
    return [...missing];
  };

  let missing = collectMissing();
  if (missing.length === 0) return;

  for (const ch of readChannels(join(ctx.stateDir, "slack", name))) {
    if (!knownIds.has(ch.id)) {
      server.channels.push(ch);
      knownIds.add(ch.id);
    }
  }
  missing = collectMissing();
  if (missing.length === 0 || (!api && !directWebApiAllowed(name, ctx.env))) return;

  const callApi = api ?? webApi(name, ctx.env);
  const resolved = await mapLimit(
    missing,
    SLACK_CONCURRENCY,
    async (id): Promise<Channel | null> => {
      try {
        const res = (await callApi("conversations.info", { channel: id })) as {
          channel?: {
            id?: string;
            name?: string;
            is_im?: boolean;
            is_mpim?: boolean;
            user?: string;
          };
        };
        const ch = res.channel;
        if (!ch) return null;
        if (ch.is_im) {
          const userName = ch.user ? server.users.get(ch.user)?.name : undefined;
          return userName ? { id, name: `@${userName.replace(/^@/, "")}`, im: true } : null;
        }
        if (ch.is_mpim && ch.name) {
          return { id, name: `@${ch.name.replace(/^[@#]/, "")}`, mpim: true };
        }
        if (ch.name) {
          return { id, name: `#${ch.name.replace(/^#/, "")}` };
        }
        return null;
      } catch {
        return null;
      }
    },
  );
  for (const ch of resolved) {
    if (ch && !knownIds.has(ch.id)) {
      server.channels.push(ch);
      knownIds.add(ch.id);
    }
  }
}

export async function collectSlack(
  name: string,
  source: SlackSource,
  ctx: CollectCtx,
  server: SlackServer,
  unreadsPromise?: Promise<Row[]>,
  api?: WebApi,
): Promise<Signal[]> {
  const { call, users, channels } = server;
  const excludedChannels = new Set(source.exclude_channels.map((c) => c.replace(/^#/, "")));
  // VIPs are never excluded.
  const excluded: Excluded = (r) =>
    excludedChannels.has((r.Channel ?? "").replace(/^#/, "")) &&
    !ctx.vips.has(users.get(r.UserID ?? "")?.email ?? "");
  const [unreadRows, replies] = await Promise.all([
    unreadsPromise ?? fetchUnreads(call, source),
    source.thread_mentions ? threadReplies(name, server, ctx, excluded, api) : Promise.resolve([]),
  ]);
  await resolveUncachedChannels(name, ctx, server, unreadRows, api);
  const unreads = toSignals(
    name,
    server,
    unreadRows,
    excluded,
    source.url ? linker(source.url, channels) : undefined,
  );
  if (!source.thread_mentions) return unreads;
  const seen = new Set(unreads.map((s) => s.key));
  return [...unreads, ...replies.filter((s) => !seen.has(s.key))];
}

/**
 * Thread replies that mention me or land in threads I'm in. Unreads only cover top-level
 * messages, so these come from search, on their own cursor stream because search lags behind
 * the unread scan. The stream keeps its original name so handled replies stay handled.
 */
async function threadReplies(
  name: string,
  server: SlackServer,
  ctx: CollectCtx,
  excluded: Excluded,
  api?: WebApi,
): Promise<Signal[]> {
  const { id } = server.me;
  if (!id) return [];
  const search = (args: Record<string, unknown>) =>
    server.call("conversations_search_messages", {
      ...args,
      filter_threads_only: true,
      filter_date_after: searchAfter(ctx.since),
      limit: 100,
    });
  // with: matches threads I'm in, however long ago I joined them.
  const [mentions, mine] = await Promise.all([
    search({ search_query: `<@${id}>` }),
    search({ filter_users_with: id }),
  ]);
  await resolveUncachedChannels(name, ctx, server, [...mentions, ...mine], api);
  const channel = channelNamer(server.channels);
  const settled = Date.now() / 1000 - SEARCH_LAG_S;
  const replies = (rows: Row[]) =>
    rows.flatMap((r) =>
      !r.ThreadTs || r.ThreadTs === r.MsgID || r.UserID === id || Number(r.MsgID) > settled
        ? []
        : [{ ...r, Channel: channel(r.Channel ?? "") }],
    );
  const mentioned = toSignals(name, server, replies(mentions), excluded);
  const seen = new Set(mentioned.map((s) => s.key));
  const inMine = toSignals(name, server, replies(mine), excluded).flatMap((s) =>
    seen.has(s.key) ? [] : [{ ...s, to: s.to === "dm" || s.to === "me" ? s.to : "my_thread" }],
  );
  return [...mentioned, ...inMine].map((s) => ({ ...s, stream: THREAD_STREAM }));
}

/** The thread of the item's last Slack message, asked for as "thread". */
export const resolveThread: Resolver = (want, item) => {
  const id =
    want === "thread" ? item.ids.findLast((id) => item.at(id)?.kind === "slack") : undefined;
  const signal = id && item.at(id);
  if (!id || !signal) return [];
  return [
    {
      for: id,
      label: `thread of ${id}`,
      fetch: async ({ servers }) => {
        const server = servers.get(signal.source);
        if (!server) return []; // its session failed to open during collection
        return (await slackContext(signal.source, server, [signal]))[0]!;
      },
    },
  ];
};

/** Each signal's thread plus the channel's recent messages, so triage can understand it. */
export async function slackContext(
  name: string,
  server: SlackServer,
  signals: Pick<Signal, "channel" | "ts" | "thread">[],
): Promise<Signal[][]> {
  const channel = channelNamer(server.channels);
  return mapLimit(signals, SLACK_CONCURRENCY, async (s) => {
    const [thread, recent] = await Promise.all([
      server.call("conversations_replies", {
        channel_id: s.channel,
        thread_ts: s.thread ?? s.ts,
        limit: "30",
      }),
      server.call("conversations_history", {
        channel_id: s.channel,
        limit: "15",
      }),
    ]);
    // History rows carry the resolved channel id.
    const rows = [...recent, ...thread].map((r) => ({ ...r, Channel: channel(r.Channel ?? "") }));
    return toSignals(name, server, rows);
  });
}

/**
 * My emoji on each of these messages I reacted to, by `channel:ts`, so a reaction can answer a
 * follow-up.
 * Reaction rows from the server carry counts, not who reacted, so this asks Slack's web API.
 * Desktop session tokens can't call reactions.list, so each message is read with reactions.get.
 */
export async function myReactions(
  name: string,
  server: SlackServer,
  env: Record<string, string | undefined>,
  messages: { channel: string; ts: string }[],
  api?: WebApi,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!server.me.id || !messages.length || (!api && !directWebApiAllowed(name, env))) return out;
  const callApi = api ?? webApi(name, env);
  const ids = new Map(server.channels.map((c) => [c.name, c.id]));
  const entries = await mapLimit(messages, SLACK_CONCURRENCY, async ({ channel, ts }) => {
    let res: { message?: { reactions?: { name: string; users?: string[] }[] } };
    try {
      res = await callApi("reactions.get", {
        channel: ids.get(channel) ?? channel,
        timestamp: ts,
        full: "true",
      });
    } catch (e) {
      // A deleted message or a channel I left can't be answered by reacting.
      if (/message_not_found|channel_not_found/.test(String(e))) return undefined;
      throw e;
    }
    const mine = (res.message?.reactions ?? []).filter((r) => r.users?.includes(server.me.id));
    return mine.length ? ([`${channel}:${ts}`, mine.map((r) => r.name)] as const) : undefined;
  });
  for (const entry of entries) if (entry) out.set(entry[0], entry[1]);
  return out;
}

export type SavedItem = {
  /** Signal-compatible key: `${source}:${channel}:${ts}`. */
  key: string;
  source: string;
  channel: string;
  channelId: string;
  ts: string;
  /** ISO timestamp when the item was saved, if reported. */
  created?: string;
  /** ISO timestamp for Slack's Later due/reminder time, if set. */
  due?: string;
  url?: string;
};

/** Parses slack-mcp-server's UTC timestamp ("YYYY-MM-DD HH:MM") or ISO string into ISO-8601. */
function parseSlackUtc(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}:00Z` : s;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/**
 * Active Slack "Later" (saved) items for this workspace, fetched via slack-mcp-server's
 * `saved_list` with `include_messages: false` (one lightweight call over custom TLS).
 */
export async function slackSaved(
  name: string,
  source: SlackSource,
  server: SlackServer,
): Promise<SavedItem[]> {
  const rows = await server.call("saved_list", {
    filter: "saved",
    include_messages: false,
    limit: 100,
  });
  const byId = new Map(server.channels.map((c) => [c.id, c.name]));
  const link = source.url ? linker(source.url, server.channels) : undefined;
  const out: SavedItem[] = [];
  for (const r of rows) {
    const channelId = (r.ChannelID || r.ItemID || "").trim();
    const ts = (r.Ts || "").trim();
    if (!channelId || !ts) continue;
    const rawName = r.ChannelName?.trim();
    const fallbackName =
      rawName && !rawName.startsWith("#") && !rawName.startsWith("@") && !isSlackChannelId(rawName)
        ? channelId.startsWith("D")
          ? `@${rawName}`
          : `#${rawName}`
        : rawName;
    const channel = byId.get(channelId) ?? (fallbackName || channelId);
    const created = parseSlackUtc(r.DateCreated);
    const due = parseSlackUtc(r.DateDue);
    const url = link?.(channel, ts) ?? link?.(channelId, ts);
    out.push({
      key: `${name}:${channel}:${ts}`,
      source: name,
      channel,
      channelId,
      ts,
      ...(created ? { created } : {}),
      ...(due ? { due } : {}),
      ...(url ? { url } : {}),
    });
  }
  return out;
}

/** Fetches the single Slack message for a newly seen saved item, or undefined if unavailable. */
export async function slackSavedMessage(
  name: string,
  source: SlackSource,
  server: SlackServer,
  item: SavedItem,
): Promise<Signal | undefined> {
  try {
    const rows = await server.call("conversations_replies", {
      channel_id: item.channelId,
      thread_ts: item.ts,
      limit: "1",
    });
    const namer = channelNamer(server.channels);
    const normalized = rows.map((r) => ({
      ...r,
      Channel: r.Channel ? namer(r.Channel) : item.channel,
    }));
    const link = source.url ? linker(source.url, server.channels) : undefined;
    const signals = toSignals(name, server, normalized, undefined, link);
    return signals.find((s) => s.ts === item.ts) ?? signals[0];
  } catch (e) {
    console.warn(
      `slack/${name} saved message ${item.channel}:${item.ts}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return undefined;
  }
}

export type Channel = { id: string; name: string; im?: boolean; mpim?: boolean };

/** The server's channel cache, written on its first sync. */
export function readChannels(cacheDir: string): Channel[] {
  const path = join(cacheDir, "channels_cache_v2.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Channel[]) : [];
}

/** User id → profile display name (or real name), email, and title, from the server's users
 * cache. Message rows only carry the handle and real name, and handles are often opaque. */
type Users = Map<string, { name?: string; email?: string; title?: string; bot?: boolean }>;

export function readUsers(cacheDir: string): Users {
  const path = join(cacheDir, "users_cache.json");
  if (!existsSync(path)) return new Map();
  const users = JSON.parse(readFileSync(path, "utf8")) as {
    id: string;
    is_bot?: boolean;
    profile?: { display_name?: string; real_name?: string; email?: string; title?: string };
  }[];
  return new Map(
    users.map((u) => [
      u.id,
      {
        name: u.profile?.display_name || u.profile?.real_name || undefined,
        email: u.profile?.email?.toLowerCase(),
        title: u.profile?.title?.trim() || undefined,
        bot: u.is_bot || u.id === "USLACKBOT",
      },
    ]),
  );
}

type Row = Record<string, string>;
type Excluded = (row: Row) => boolean;

type Link = (channel: string, ts: string, thread?: string) => string | undefined;

/**
 * Unread rows carry channel names, not ids, so map names to ids through the server's channel
 * cache. Thread replies need thread_ts and cid to open in their thread.
 */
function linker(base: string, channels: Channel[]): Link {
  const ids = new Map(channels.map((c) => [c.name, c.id]));
  return (channel, ts, thread) => {
    // The server reports an uncached channel by its id.
    const id = ids.get(channel) ?? (/^[CDG][A-Z0-9]{6,}$/.test(channel) ? channel : undefined);
    if (!id) return undefined;
    const url = new URL(`archives/${id}/p${ts.replace(".", "")}`, base.replace(/\/*$/, "/"));
    if (thread) {
      url.searchParams.set("thread_ts", thread);
      url.searchParams.set("cid", id);
    }
    return url.href;
  };
}

export function toSignals(
  name: string,
  ws: Workspace,
  rows: Row[],
  excluded: Excluded = () => false,
  link?: Link,
): Signal[] {
  const namer = channelNamer(ws.channels);
  const kinds = new Map(ws.channels.map((c) => [c.name, c.im ? "dm" : c.mpim ? "group_dm" : ""]));
  return rows
    .filter((r) => r.MsgID && r.Channel)
    .map((r): Row => ({ ...r, Channel: namer(r.Channel!) }))
    .filter((r) => !excluded(r))
    .map((r) => {
      const user = ws.users.get(r.UserID ?? "");
      const thread = r.ThreadTs && r.ThreadTs !== r.MsgID ? r.ThreadTs : undefined;
      const url = r.Permalink || link?.(r.Channel!, r.MsgID!, thread); // search rows carry one
      // The server reports an uncached channel by its id.
      const kind = kinds.get(r.Channel!) ?? (/^D[A-Z0-9]+$/.test(r.Channel!) ? "dm" : "");
      const fromMe = !!ws.me.id && r.UserID === ws.me.id;
      const to = fromMe
        ? undefined
        : addressedTo(ws.me, r.Channel!, kind, r.MsgID!, thread, r.Text ?? "");
      return {
        key: `${name}:${r.Channel}:${r.MsgID}`,
        source: name,
        kind: "slack",
        channel: r.Channel!,
        ts: r.MsgID!,
        time: r.Time ?? "",
        author: user?.name || r.RealName || r.UserName || r.BotName || r.UserID || "unknown",
        ...(user?.email ? { email: user.email } : {}),
        ...(user?.title ? { authorTitle: user.title } : {}),
        text: readable(r.Text ?? "", ws),
        ...(thread ? { thread } : {}),
        ...(url ? { url } : {}),
        ...(to ? { to } : {}),
        ...(r.BotName || user?.bot ? { bot: true as const } : {}),
        ...(fromMe ? { fromMe: true as const } : {}),
      };
    });
}

// A message soon after my own in the same channel likely answers me.
const AFTER_ME_S = 30 * 60;

/**
 * Who a message is for, from my point of view, most specific first. Reads Slack's mention
 * markup, which typed text cannot produce (Slack escapes a typed `<` as `&lt;`).
 */
function addressedTo(
  me: Me,
  channel: string,
  kind: string,
  ts: string,
  thread: string | undefined,
  text: string,
): string | undefined {
  if (kind === "dm") return "dm";
  const people = [...text.matchAll(/<@([UW][A-Z0-9]+)/g)].map((m) => m[1]);
  if (people.includes(me.id)) return "me";
  if (thread && me.threads.has(`${channel}:${thread}`)) return "my_thread";
  const groups = [...text.matchAll(/<!subteam\^([A-Z0-9]+)/g)].map((m) => m[1]!);
  if (groups.some((g) => me.groups.has(g))) return "my_team";
  if (/<!(here|channel|everyone)[|>]/.test(text)) return "everyone";
  if (people.length || groups.length) return "others";
  const after = (mine: string) => Number(ts) - Number(mine);
  if (!thread && me.posts.get(channel)?.some((m) => after(m) > 0 && after(m) <= AFTER_ME_S))
    return "after_me";
  if (kind === "group_dm") return "group_dm";
}

/** Slack mention and channel markup as the names a reader would see. */
function readable(text: string, { users, channels }: Workspace): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) => {
      return `@${users.get(id)?.name || label || id}`;
    })
    .replace(
      /<!subteam\^[A-Z0-9]+(?:\|@?([^>]*))?>/g,
      (_, handle?: string) => `@${handle || "group"}`,
    )
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) => {
      return label ? `#${label}` : (channels.find((c) => c.id === id)?.name ?? `#${id}`);
    });
}

async function slackAuthDoctorCheck(
  instance: string,
  env: Record<string, string>,
): Promise<DoctorCheck> {
  const label = `slack/${instance}`;
  let sEnv: Record<string, string>;
  try {
    sEnv = serverEnv(instance, env, "");
  } catch (e) {
    return { status: "fail", name: label, detail: (e as Error).message };
  }
  const xoxp = sEnv.SLACK_MCP_XOXP_TOKEN;
  if (!xoxp) {
    if (!directWebApiAllowed(instance, env)) {
      return {
        status: "warn",
        name: label,
        detail: `xoxc/xoxd not live-tested; SLACK_${instance.toUpperCase()}_DIRECT_WEB_API=false disables non-custom-TLS calls`,
      };
    }
    try {
      const body = (await webApi(instance, env)("auth.test")) as {
        user?: string;
        team?: string;
      };
      return { status: "ok", name: label, detail: `${body.user} @ ${body.team} (direct web API)` };
    } catch (e) {
      return {
        status: "fail",
        name: label,
        detail: `${(e as Error).message}; re-run: task setup:slack -- ${instance}`,
      };
    }
  }
  try {
    const res = await fetch("https://slack.com/api/auth.test", {
      method: "POST",
      headers: { Authorization: `Bearer ${xoxp}` },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as {
      ok: boolean;
      error?: string;
      user?: string;
      team?: string;
    };
    if (body.ok) return { status: "ok", name: label, detail: `${body.user} @ ${body.team}` };
    return {
      status: "fail",
      name: label,
      detail: `${body.error}; re-run: task setup:slack -- ${instance}`,
    };
  } catch (e) {
    return { status: "fail", name: label, detail: `auth.test: ${(e as Error).message}` };
  }
}

export const slackCollector: CollectorModule<SlackSource> = {
  kind: "slack",
  configSchema: slackConfigSchema,
  secretEnvPrefix: "SLACK_",
  requiredTools: ["slack-mcp-server"],
  async collect(ctx) {
    const { server, signals } = await openAndCollectSlack(
      ctx.instance,
      ctx.config,
      {
        stateDir: ctx.stateDir,
        env: ctx.env,
        since: ctx.since,
        vips: new Set(ctx.vips),
        httpCache: ctx.httpCache,
      },
      { markRead: Boolean(ctx.hooks?.slackMarkRead) },
    );
    ctx.hooks?.onSlackServer?.(ctx.instance, server);
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const checks: DoctorCheck[] = [await slackAuthDoctorCheck(ctx.instance, ctx.env)];
    const cacheDir = join(ctx.stateDir, "slack", ctx.instance);
    const channelChecks: [string, string[]][] = [
      ["priority_channels", Object.keys(ctx.config.priority_channels)],
      ["exclude_channels", ctx.config.exclude_channels],
    ];
    if (channelChecks.some(([, wanted]) => wanted.length > 0)) {
      const known = new Set(readChannels(cacheDir).map((c) => c.name.replace(/^#/, "")));
      for (const [field, wanted] of channelChecks) {
        if (!wanted.length) continue;
        const label = `slack/${ctx.instance} ${field}`;
        const unknown = wanted.filter((c) => !known.has(c));
        if (!known.size)
          checks.push({
            status: "warn",
            name: label,
            detail: "not checked; no channel cache before the first run",
          });
        else if (unknown.length)
          checks.push({ status: "warn", name: label, detail: `unknown: ${unknown.join(", ")}` });
        else checks.push({ status: "ok", name: label, detail: wanted.join(", ") });
      }
    }
    return checks;
  },
};

collectorRegistry.register(slackCollector);
