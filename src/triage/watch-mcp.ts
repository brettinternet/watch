/**
 * Unified `watch` stdio MCP server for interactive and cross-repo agent sessions. Reads curated
 * local state from the primary checkout's `.state/` directory and config without requiring
 * Varlock secrets, and lazily connects read-only per-workspace `slack-mcp-server` instances when
 * Slack tokens are present and `--no-slack` is not set. Pass `--read-only` to omit
 * state-mutating follow-up tools.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { channelIds } from "./actions";
import {
  type AgendaResult,
  type CreateCalendarEventOptions,
  type CreatedCalendarEvent,
  createCalendarEvent,
  type DeleteCalendarEventOptions,
  deleteCalendarEvent,
  type FetchAgendaOptions,
  fetchAgenda,
} from "./agenda";
import { type FetchStandupOptions, fetchStandup, type StandupJson } from "./standup";
import "../collectors/registry";
import { type EgressMode, loadConfig, Priority, type RelayEgress, sourceIds } from "../core/config";
import {
  applyEgressToInboxItem,
  applyEgressToLoop,
  applyEgressToSkippedSignal,
  egressBlockedError,
  hasActiveEgress,
  loopEgressMode,
  mergeRedactions,
  type RedactionCounts,
  resolveEgressMode,
  resolveExplicitMcpToolMode,
  resolveSlackSearchMode,
  scrubToolResult,
  strictestMode,
  totalRedactions,
} from "../core/egress";
import {
  dismissFollowup,
  type FollowupEntry,
  type Followups,
  ledgerPath,
  snoozeFollowup,
} from "./followups";
import { DEFAULT_INBOX_DAYS, inboxPath, queryInbox, readInbox } from "./inbox";
import { formatCsvRows, parseCsvRows } from "../collectors/csv";
import type { Owners } from "../collectors/owners";
import { readPause } from "../core/pause";
import { type Collected, readState, type SourceFailures } from "../collectors/signal";
import {
  agentCacheDir,
  callText,
  type Channel,
  channelNamer,
  connectServer,
  directWebApiAllowed,
  hasSlackTokens,
  readChannels,
  serverEnv,
} from "../collectors/sources/slack";
import { DEFAULT_STATS_DAYS, parseRunLogs, type RunLog, summarizeRuns } from "./stats";

export type SlackConnector = (source: string, env: Record<string, string>) => Promise<Client>;

export const WATCH_SLACK_READ_ONLY_TOOLS =
  "channels_list,conversations_history,conversations_replies,conversations_search_messages,conversations_unreads,users_search";

const WRITE_TOOL_GATES = [
  "SLACK_MCP_ADD_MESSAGE_TOOL",
  "SLACK_MCP_REACTION_TOOL",
  "SLACK_MCP_MARK_TOOL",
  "SLACK_MCP_ATTACHMENT_TOOL",
] as const;

export type ToolResult = {
  content: [{ type: "text"; text: string }];
  isError?: true;
};

export type ToolAuditMeta = {
  egressMode?: EgressMode;
  redactions?: number;
};

export type ToolPostProcessor = (
  tool: string,
  result: ToolResult,
  durationMs: number,
  meta?: ToolAuditMeta,
) => ToolResult;

export type WatchMcpContext = {
  primary: string;
  stateDir: string;
  readOnly: boolean;
  noSlack: boolean;
  env: Record<string, string | undefined>;
  now: () => number;
  connectSlack: SlackConnector;
  fetchAgenda: (opts: FetchAgendaOptions) => Promise<AgendaResult>;
  createCalendarEvent?: (opts: CreateCalendarEventOptions) => Promise<CreatedCalendarEvent>;
  deleteCalendarEvent?: (
    opts: DeleteCalendarEventOptions,
  ) => Promise<{ deleted: true; event: CreatedCalendarEvent }>;
  fetchStandup: (opts: FetchStandupOptions) => Promise<StandupJson>;
  egress?: RelayEgress;
  afterTool?: ToolPostProcessor;
  onClose?: (fn: () => Promise<void>) => void;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function fail(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function run(
  ctx: WatchMcpContext,
  tool: string,
  fn: (meta: ToolAuditMeta) => ToolResult,
): ToolResult {
  const start = Date.now();
  const meta: ToolAuditMeta = {};
  let result: ToolResult;
  if (resolveExplicitMcpToolMode(ctx.egress, tool) === "block") {
    meta.egressMode = "block";
    result = fail(egressBlockedError(`tool "${tool}" is blocked by host egress policy`));
  } else {
    try {
      result = fn(meta);
    } catch (e) {
      result = fail(message(e));
    }
  }
  return ctx.afterTool ? ctx.afterTool(tool, result, Date.now() - start, meta) : result;
}

async function runAsync(
  ctx: WatchMcpContext,
  tool: string,
  fn: (meta: ToolAuditMeta) => Promise<ToolResult>,
): Promise<ToolResult> {
  const start = Date.now();
  const meta: ToolAuditMeta = {};
  let result: ToolResult;
  if (resolveExplicitMcpToolMode(ctx.egress, tool) === "block") {
    meta.egressMode = "block";
    result = fail(egressBlockedError(`tool "${tool}" is blocked by host egress policy`));
  } else {
    try {
      result = await fn(meta);
    } catch (e) {
      result = fail(message(e));
    }
  }
  return ctx.afterTool ? ctx.afterTool(tool, result, Date.now() - start, meta) : result;
}

/** Builds a strictly read-only `slack-mcp-server` environment for one workspace. */
export function slackReadOnlyEnv(
  source: string,
  env: Record<string, string | undefined>,
  stateDir: string,
): Record<string, string> {
  const out = serverEnv(source, env, agentCacheDir(stateDir, source));
  for (const gate of WRITE_TOOL_GATES) delete out[gate];
  out.SLACK_MCP_ENABLED_TOOLS = WATCH_SLACK_READ_ONLY_TOOLS;
  return out;
}

function sourceMatches(anchor: { kind: string; source: string }, filter: string): boolean {
  const target = filter.trim().toLowerCase();
  if (!target) return true;
  if (target.includes("/")) return `${anchor.kind}/${anchor.source}`.toLowerCase() === target;
  return anchor.kind.toLowerCase() === target || anchor.source.toLowerCase() === target;
}

function followupMatchesRepo(entry: FollowupEntry, repo: string): boolean {
  const needle = repo.trim().toLowerCase();
  if (!needle) return true;
  if (entry.prs?.some((p) => p.toLowerCase().includes(needle))) return true;
  if (entry.url?.toLowerCase().includes(needle)) return true;
  if (entry.ask.toLowerCase().includes(needle)) return true;
  return entry.anchors.some(
    (a) =>
      a.channel.toLowerCase().includes(needle) ||
      (a.stream?.toLowerCase().includes(needle) ?? false),
  );
}

function readRuns(stateDir: string): RunLog[] {
  const path = join(stateDir, "runs.jsonl");
  if (!existsSync(path)) return [];
  const content = readFileSync(path, "utf8");
  if (!content.trim()) return [];
  return parseRunLogs(content).logs;
}

/** Registers local state tools (inbox, follow-ups, stats, owners, status) on `server`. */
export function registerStateTools(server: McpServer, ctx: WatchMcpContext): void {
  server.registerTool(
    "inbox_recent",
    {
      description:
        "Query recent triaged items (and optionally skipped signals) from .state/inbox.json.",
      inputSchema: {
        days: z.number().positive().optional().describe("Lookback window in days (default: 2)"),
        min_priority: Priority.optional().describe("Minimum priority threshold"),
        category: z.string().min(1).optional().describe("Filter by category (case-insensitive)"),
        source: z
          .string()
          .min(1)
          .optional()
          .describe("Filter by source kind, name, or kind/name (e.g. slack/acme)"),
        query: z
          .string()
          .min(1)
          .optional()
          .describe("Substring search across reason, author, channel, text, and research"),
        notified_only: z
          .boolean()
          .optional()
          .describe("Return only items that triggered a notification"),
        include_skipped: z
          .boolean()
          .optional()
          .describe("Also include skipped-signal audit records"),
        limit: z.number().int().positive().optional().describe("Maximum entries to return"),
      },
    },
    (args) =>
      run(ctx, "inbox_recent", (meta) => {
        const inbox = readInbox(inboxPath(ctx.primary));
        const result = queryInbox(inbox, {
          days: args.days ?? DEFAULT_INBOX_DAYS,
          now: ctx.now(),
          ...(args.min_priority ? { minPriority: args.min_priority } : {}),
          ...(args.category ? { category: args.category } : {}),
          ...(args.source ? { source: args.source } : {}),
          ...(args.query ? { query: args.query } : {}),
          ...(args.notified_only !== undefined ? { notifiedOnly: args.notified_only } : {}),
          ...(args.include_skipped !== undefined ? { includeSkipped: args.include_skipped } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        if (!ctx.egress) return ok(result);
        const redactions: RedactionCounts = {};
        const items = [];
        for (const item of result.items) {
          const applied = applyEgressToInboxItem(item, ctx.egress);
          mergeRedactions(redactions, applied.redactions);
          if (applied.item) items.push(applied.item);
        }
        const skipped = [];
        for (const entry of result.skipped) {
          const applied = applyEgressToSkippedSignal(entry, ctx.egress);
          mergeRedactions(redactions, applied.redactions);
          if (applied.entry) skipped.push(applied.entry);
        }
        meta.egressMode = ctx.egress.default_mode;
        const count = totalRedactions(redactions);
        if (count > 0) meta.redactions = count;
        return ok({ ...result, items, skipped });
      }),
  );

  server.registerTool(
    "inbox_get",
    {
      description:
        "Return the full stored inbox item record for an item key, including all signal previews, metadata, and any research brief.",
      inputSchema: {
        key: z.string().min(1).describe("Inbox item key"),
      },
    },
    ({ key }) =>
      run(ctx, "inbox_get", (meta) => {
        const inbox = readInbox(inboxPath(ctx.primary));
        const item = inbox.items.find((i) => i.key === key);
        if (!item) return fail(`no inbox item found for key: ${key}`);
        if (!ctx.egress) return ok(item);
        const applied = applyEgressToInboxItem(item, ctx.egress);
        meta.egressMode = applied.mode;
        if (applied.mode === "block" || !applied.item) {
          return fail(egressBlockedError(`inbox item "${key}" is blocked by host egress policy`));
        }
        const count = totalRedactions(applied.redactions);
        if (count > 0) meta.redactions = count;
        return ok(applied.item);
      }),
  );

  server.registerTool(
    "followups_list",
    {
      description: "List follow-ups from .state/followups.json with optional filters.",
      inputSchema: {
        status: z
          .enum(["open", "closed", "all"])
          .optional()
          .describe("Filter by loop status (default: open)"),
        priority: Priority.optional().describe("Filter by priority"),
        source: z
          .string()
          .min(1)
          .optional()
          .describe("Filter by anchor source kind, name, or kind/name"),
        repo: z
          .string()
          .min(1)
          .optional()
          .describe("Substring filter matching repo in prs, url, ask, or anchor streams"),
      },
    },
    (args) =>
      run(ctx, "followups_list", (meta) => {
        const statusFilter = args.status ?? "open";
        const ledger = readState<Followups>(ledgerPath(ctx.primary));
        const entries: FollowupEntry[] = Object.entries(ledger)
          .map(([id, loop]) => ({ id, ...loop }))
          .filter((entry) => {
            if (statusFilter === "open" && entry.closed) return false;
            if (statusFilter === "closed" && !entry.closed) return false;
            if (args.priority && entry.priority !== args.priority) return false;
            if (args.source && !entry.anchors.some((a) => sourceMatches(a, args.source!))) {
              return false;
            }
            if (args.repo && !followupMatchesRepo(entry, args.repo)) return false;
            return true;
          })
          .sort((a, b) => a.next.localeCompare(b.next));
        if (!ctx.egress) return ok({ count: entries.length, followups: entries });
        const redactions: RedactionCounts = {};
        const filtered: FollowupEntry[] = [];
        for (const entry of entries) {
          const { id, ...loop } = entry;
          const applied = applyEgressToLoop(loop, ctx.egress);
          mergeRedactions(redactions, applied.redactions);
          if (applied.loop) filtered.push({ id, ...applied.loop });
        }
        meta.egressMode = ctx.egress.default_mode;
        const count = totalRedactions(redactions);
        if (count > 0) meta.redactions = count;
        return ok({ count: filtered.length, followups: filtered });
      }),
  );

  if (!ctx.readOnly) {
    server.registerTool(
      "followups_dismiss",
      {
        description: "Dismiss (close) an open follow-up by ID or unique prefix.",
        inputSchema: {
          id: z.string().min(1).describe("Follow-up ID or unique prefix"),
        },
      },
      ({ id }) =>
        run(ctx, "followups_dismiss", (meta) => {
          if (ctx.egress) {
            const ledger = readState<Followups>(ledgerPath(ctx.primary));
            const openMatches = Object.entries(ledger).filter(
              ([loopId, loop]) => !loop.closed && loopId.startsWith(id),
            );
            if (openMatches.length === 1) {
              const mode = loopEgressMode(ctx.egress, openMatches[0]![1]);
              if (mode === "block") {
                meta.egressMode = "block";
                return fail(
                  egressBlockedError(`follow-up "${id}" is blocked by host egress policy`),
                );
              }
            }
          }
          const result = dismissFollowup(ledgerPath(ctx.primary), id, ctx.now());
          if ("error" in result) return fail(result.error);
          if (!ctx.egress) return ok(result.entry);
          const { id: entryId, ...loop } = result.entry;
          const applied = applyEgressToLoop(loop, ctx.egress);
          meta.egressMode = applied.mode;
          const count = totalRedactions(applied.redactions);
          if (count > 0) meta.redactions = count;
          return ok({ id: entryId, ...(applied.loop ?? loop) });
        }),
    );

    server.registerTool(
      "followups_snooze",
      {
        description:
          "Snooze an open follow-up by ID or unique prefix for a duration (e.g. 4h, 2d).",
        inputSchema: {
          id: z.string().min(1).describe("Follow-up ID or unique prefix"),
          for: z.string().min(1).describe("Duration to snooze, e.g. 4h or 2d"),
        },
      },
      ({ id, for: duration }) =>
        run(ctx, "followups_snooze", (meta) => {
          if (ctx.egress) {
            const ledger = readState<Followups>(ledgerPath(ctx.primary));
            const openMatches = Object.entries(ledger).filter(
              ([loopId, loop]) => !loop.closed && loopId.startsWith(id),
            );
            if (openMatches.length === 1) {
              const mode = loopEgressMode(ctx.egress, openMatches[0]![1]);
              if (mode === "block") {
                meta.egressMode = "block";
                return fail(
                  egressBlockedError(`follow-up "${id}" is blocked by host egress policy`),
                );
              }
            }
          }
          const result = snoozeFollowup(ledgerPath(ctx.primary), id, duration, ctx.now());
          if ("error" in result) return fail(result.error);
          if (!ctx.egress) return ok(result.entry);
          const { id: entryId, ...loop } = result.entry;
          const applied = applyEgressToLoop(loop, ctx.egress);
          meta.egressMode = applied.mode;
          const count = totalRedactions(applied.redactions);
          if (count > 0) meta.redactions = count;
          return ok({ id: entryId, ...(applied.loop ?? loop) });
        }),
    );
  }

  server.registerTool(
    "stats_summary",
    {
      description: "Summarize .state/runs.jsonl telemetry over a lookback window.",
      inputSchema: {
        days: z.number().positive().optional().describe("Lookback window in days (default: 7)"),
      },
    },
    ({ days }) =>
      run(ctx, "stats_summary", (meta) => {
        const logs = readRuns(ctx.stateDir);
        const res = ok(summarizeRuns(logs, { days: days ?? DEFAULT_STATS_DAYS, now: ctx.now() }));
        if (!ctx.egress || !hasActiveEgress(ctx.egress)) return res;
        const scrubbed = scrubToolResult(res, ctx.egress);
        meta.egressMode = ctx.egress.default_mode;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
        return scrubbed.result;
      }),
  );

  server.registerTool(
    "standup_report",
    {
      description:
        "Summarize the previous work day's PRs opened/merged/reviewed and Linear/Jira status changes, plus what's open now. Read-only; sources blocked by egress policy are omitted.",
      inputSchema: {
        ignore_work_hours: z
          .boolean()
          .optional()
          .describe("Report even on non-work days (default: true)"),
      },
    },
    (args) =>
      runAsync(ctx, "standup_report", async (meta) => {
        const report = await ctx.fetchStandup({
          root: ctx.primary,
          now: new Date(ctx.now()),
          env: ctx.env,
          ignoreWorkHours: args.ignore_work_hours ?? true,
        });
        const res = ok(report);
        if (!ctx.egress || !hasActiveEgress(ctx.egress)) return res;
        const scrubbed = scrubToolResult(res, ctx.egress);
        meta.egressMode = ctx.egress.default_mode;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
        return scrubbed.result;
      }),
  );

  server.registerTool(
    "owners_info",
    {
      description:
        "Return GitHub ownership metadata (.state/owners.json), configured source IDs, and watched GitHub repos without secrets or location coordinates.",
      inputSchema: {},
    },
    () =>
      run(ctx, "owners_info", (meta) => {
        const owners = readState<Partial<Owners>>(join(ctx.stateDir, "owners.json"));
        const cfg = loadConfig(ctx.primary);
        const repos = [
          ...new Set(Object.values(cfg.collectors.github).flatMap((g) => g.repos)),
        ].sort();
        const res = ok({
          login: owners.login ?? null,
          teams: owners.teams ?? [],
          owned: owners.owned ?? {},
          refreshedAt: owners.at ?? null,
          sources: sourceIds(cfg),
          repos,
        });
        if (!ctx.egress || !hasActiveEgress(ctx.egress)) return res;
        const scrubbed = scrubToolResult(res, ctx.egress);
        meta.egressMode = ctx.egress.default_mode;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
        return scrubbed.result;
      }),
  );

  server.registerTool(
    "status",
    {
      description:
        "Summarize watch health: last run, open follow-up count, per-source last collected timestamps, source failure streaks, and active pause state.",
      inputSchema: {},
    },
    () =>
      run(ctx, "status", (meta) => {
        const logs = readRuns(ctx.stateDir);
        const rawLastRun = logs.at(-1) ?? null;
        const lastRun =
          rawLastRun && ctx.egress && hasActiveEgress(ctx.egress)
            ? {
                ...rawLastRun,
                ...(rawLastRun.items ? { items: undefined } : {}),
                ...(rawLastRun.followups ? { followups: undefined } : {}),
              }
            : rawLastRun;
        const ledger = readState<Followups>(ledgerPath(ctx.primary));
        const openFollowups = Object.values(ledger).filter((l) => !l.closed).length;
        const collected = readState<Collected>(join(ctx.stateDir, "collected.json"));
        const sourceFailures = readState<SourceFailures>(
          join(ctx.stateDir, "source-failures.json"),
        );
        const pause = readPause(ctx.primary, ctx.now(), { cleanup: false }) ?? null;
        const res = ok({
          lastRun,
          openFollowups,
          collected,
          sourceFailures,
          pause,
        });
        if (!ctx.egress || !hasActiveEgress(ctx.egress)) return res;
        const scrubbed = scrubToolResult(res, ctx.egress);
        meta.egressMode = ctx.egress.default_mode;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
        return scrubbed.result;
      }),
  );
}

type SlackRef = {
  key: string;
  source: string;
  channel: string;
  threadTs: string;
};

function resolveChannelId(stateDir: string, source: string, channel: string): string | undefined {
  const lookup = channelIds(stateDir, source);
  const direct = lookup(channel);
  if (direct) return direct;
  const alt = channel.startsWith("#") ? channel.slice(1) : `#${channel}`;
  return lookup(alt);
}

const SLACK_TOOLS_WITH_CHANNEL_OUTPUT = new Set([
  "conversations_replies",
  "conversations_history",
  "conversations_search_messages",
  "conversations_unreads",
]);

function readWorkspaceChannels(stateDir: string, source: string): Channel[] {
  const byId = new Map<string, Channel>();
  for (const dir of [join(stateDir, "slack", source), join(stateDir, "slack", source, "mcp")]) {
    for (const ch of readChannels(dir)) byId.set(ch.id, ch);
  }
  return [...byId.values()];
}

function findSlackCsvHeaderOffset(text: string): number {
  let offset = 0;
  let inspected = 0;
  while (offset < text.length && inspected < 5) {
    const nl = text.indexOf("\n", offset);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(offset, end).replace(/\r$/, "");
    if (line.trim()) {
      inspected++;
      if (line.includes(",")) {
        const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
        if (
          cols.includes("Channel") ||
          (cols.includes("ChannelID") && cols.includes("ChannelName")) ||
          (cols.includes("MsgID") && cols.includes("Text"))
        ) {
          return offset;
        }
      }
    }
    if (nl === -1) break;
    offset = nl + 1;
  }
  return -1;
}

/**
 * Rewrites raw Slack channel IDs ("C123", "C123 (#ops)", and `<#C123>` / `<#C123|ops>` markup)
 * in `slack-mcp-server` CSV responses to human-readable `#channel` / `@user` names using the
 * local channel cache. Leaves non-CSV text (errors, empty messages, plain text) untouched.
 */
export function rewriteSlackOutputChannels(text: string, channels: readonly Channel[]): string {
  if (!text.trim()) return text;
  const headerOffset = findSlackCsvHeaderOffset(text);
  if (headerOffset === -1) return text;

  const prefix = text.slice(0, headerOffset);
  const csvPart = text.slice(headerOffset);
  let rows: string[][];
  try {
    rows = parseCsvRows(csvPart);
  } catch {
    return text;
  }
  if (rows.length < 2) return text;

  const header = rows[0]!;
  const channelIdx = header.indexOf("Channel");
  const channelIdIdx = header.indexOf("ChannelID");
  const channelNameIdx = header.indexOf("ChannelName");
  const textIdx = header.indexOf("Text");
  if (channelIdx === -1 && (channelIdIdx === -1 || channelNameIdx === -1) && textIdx === -1) {
    return text;
  }

  const namer = channelNamer(channels);
  const byId = new Map(channels.map((c) => [c.id, c.name]));
  let changed = false;
  const outRows: string[][] = [header];

  for (let i = 1; i < rows.length; i++) {
    const row = [...rows[i]!];
    if (channelIdx !== -1 && row[channelIdx]) {
      const next = namer(row[channelIdx]!);
      if (next !== row[channelIdx]) {
        row[channelIdx] = next;
        changed = true;
      }
    }
    if (channelIdIdx !== -1 && channelNameIdx !== -1) {
      const id = row[channelIdIdx]?.trim() ?? "";
      const curName = row[channelNameIdx]?.trim() ?? "";
      if (id && (!curName || curName === id)) {
        const resolved = byId.get(id);
        if (resolved && resolved !== curName) {
          row[channelNameIdx] = resolved;
          changed = true;
        }
      }
    }
    if (textIdx !== -1 && row[textIdx]) {
      const next = row[textIdx]!.replace(
        /<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g,
        (_, id: string, label?: string) => (label ? `#${label}` : (byId.get(id) ?? `#${id}`)),
      );
      if (next !== row[textIdx]) {
        row[textIdx] = next;
        changed = true;
      }
    }
    outRows.push(row);
  }

  if (!changed) return text;
  const trailingNewline = csvPart.endsWith("\n") ? "\n" : "";
  return prefix + formatCsvRows(outRows) + trailingNewline;
}

/**
 * Resolves a Slack channel ID back to its human name from the local channel cache for egress rule
 * matching. Returns `{ name, resolved }` so callers can fail closed on uncached raw channel IDs
 * when channel-scoped block/metadata_only rules exist.
 */
function resolveChannelName(
  stateDir: string,
  source: string,
  channelOrId: string,
): { name: string; uncachedId: boolean } {
  const channels = readWorkspaceChannels(stateDir, source);
  const byId = channels.find((c) => c.id === channelOrId);
  if (byId) return { name: byId.name, uncachedId: false };
  const looksLikeId = /^[CDG][A-Z0-9_]{4,}$/.test(channelOrId);
  return { name: channelOrId, uncachedId: looksLikeId };
}

function findSlackSignalRef(primary: string, signalKey: string): SlackRef | undefined {
  const inbox = readInbox(inboxPath(primary));
  for (const item of inbox.items) {
    const s = item.signals.find((sig) => sig.kind === "slack" && sig.key === signalKey);
    if (s) return { key: s.key, source: s.source, channel: s.channel, threadTs: s.thread ?? s.ts };
  }
  const skipped = inbox.skipped.find((sig) => sig.kind === "slack" && sig.key === signalKey);
  if (skipped) {
    return {
      key: skipped.key,
      source: skipped.source,
      channel: skipped.channel,
      threadTs: skipped.thread ?? skipped.ts,
    };
  }
  const followups = readState<Followups>(ledgerPath(primary));
  for (const loop of Object.values(followups)) {
    const anchor = loop.anchors.find((a) => a.kind === "slack" && a.key === signalKey);
    if (anchor) {
      return {
        key: anchor.key,
        source: anchor.source,
        channel: anchor.channel,
        threadTs: anchor.thread ?? anchor.ts,
      };
    }
  }
  return undefined;
}

function findItemSlackRef(primary: string, itemKey: string, signalKey?: string): SlackRef {
  const inbox = readInbox(inboxPath(primary));
  const item = inbox.items.find((i) => i.key === itemKey);
  if (!item) throw new Error(`no inbox item found for item_key: ${itemKey}`);
  const slackSignals = item.signals.filter((s) => s.kind === "slack");
  if (!slackSignals.length) throw new Error(`inbox item "${itemKey}" has no Slack signals`);
  if (signalKey !== undefined) {
    const match = slackSignals.find((s) => s.key === signalKey);
    if (!match) {
      throw new Error(
        `no Slack signal "${signalKey}" in item "${itemKey}" (have: ${slackSignals.map((s) => s.key).join(", ")})`,
      );
    }
    return {
      key: match.key,
      source: match.source,
      channel: match.channel,
      threadTs: match.thread ?? match.ts,
    };
  }
  const refs = slackSignals.map((s) => ({
    key: s.key,
    source: s.source,
    channel: s.channel,
    threadTs: s.thread ?? s.ts,
  }));
  const distinct = new Set(refs.map((r) => `${r.source}:${r.channel}:${r.threadTs}`));
  if (distinct.size > 1) {
    throw new Error(
      `inbox item "${itemKey}" spans multiple Slack threads; pass signal_key, one of: ${refs.map((r) => r.key).join(", ")}`,
    );
  }
  return refs[0]!;
}

/**
 * Registers read-only multi-workspace Slack tools on `server` when Slack is enabled and at least
 * one configured Slack workspace has tokens. Per-workspace `slack-mcp-server` processes are
 * started lazily on the first tool call and evicted on startup failure so transient errors retry.
 */
export function registerSlackTools(server: McpServer, ctx: WatchMcpContext): void {
  if (ctx.noSlack || ctx.env.WATCH_MCP_SLACK?.toLowerCase() === "false") return;
  const cfg = loadConfig(ctx.primary);
  const configured = Object.keys(cfg.collectors.slack);
  const active = configured.filter((name) => hasSlackTokens(name, ctx.env));
  if (!active.length) return;

  const defaultSource = active[0]!;
  const sourceDesc = `Slack workspace name (default: ${defaultSource}; available: ${active.join(", ")})`;

  const resolveSource = (source?: string): string => {
    if (!source) return defaultSource;
    if (!configured.includes(source)) {
      throw new Error(`unknown Slack source "${source}" (configured: ${configured.join(", ")})`);
    }
    if (!active.includes(source)) {
      throw new Error(
        `Slack source "${source}" has no tokens configured (available: ${active.join(", ")})`,
      );
    }
    return source;
  };

  const clients = new Map<string, Promise<Client>>();
  const getClient = (source: string): Promise<Client> => {
    let c = clients.get(source);
    if (!c) {
      const next = ctx.connectSlack(source, slackReadOnlyEnv(source, ctx.env, ctx.stateDir));
      clients.set(source, next);
      next.catch(() => {
        if (clients.get(source) === next) clients.delete(source);
      });
      c = next;
    }
    return c;
  };

  const closeClients = async () => {
    const activeClients = [...clients.values()];
    clients.clear();
    await Promise.allSettled(activeClients.map((c) => c.then((x) => x.close())));
  };
  ctx.onClose?.(closeClients);
  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    prevOnClose?.();
    void closeClients();
  };

  const callSlack = async (source: string, tool: string, args: Record<string, unknown>) => {
    const raw = await callText(await getClient(source), tool, args);
    const output = SLACK_TOOLS_WITH_CHANNEL_OUTPUT.has(tool)
      ? rewriteSlackOutputChannels(raw, readWorkspaceChannels(ctx.stateDir, source))
      : raw;
    return textResult(output);
  };

  const applySlackOutputEgress = (
    mode: EgressMode,
    result: ToolResult,
    meta: ToolAuditMeta,
  ): ToolResult => {
    if (ctx.egress) meta.egressMode = mode;
    if (!ctx.egress || mode === "allow") return result;
    const scrubbed = scrubToolResult(result, ctx.egress);
    if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
    return scrubbed.result;
  };

  server.registerTool(
    "slack_thread",
    {
      description:
        "Read a Slack thread (conversations_replies, default limit 100). Pass either item_key/signal_key (resolved from .state/inbox.json and .state/followups.json) or explicit channel_id and thread_ts.",
      inputSchema: {
        item_key: z.string().min(1).optional().describe("Inbox item key from .state/inbox.json"),
        signal_key: z
          .string()
          .min(1)
          .optional()
          .describe("Slack signal key from .state/inbox.json or .state/followups.json"),
        source: z.string().min(1).optional().describe(sourceDesc),
        channel_id: z.string().min(1).optional().describe("Slack channel ID or channel name"),
        thread_ts: z.string().min(1).optional().describe("Thread root timestamp"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum messages to return (default: 100)"),
        cursor: z.string().min(1).optional().describe("Pagination cursor"),
      },
    },
    (args) =>
      runAsync(ctx, "slack_thread", async (meta) => {
        const hasLookup = args.item_key !== undefined || args.signal_key !== undefined;
        const hasExplicit = args.channel_id !== undefined || args.thread_ts !== undefined;
        if (hasLookup && hasExplicit) {
          throw new Error("pass either item_key/signal_key or channel_id + thread_ts, not both");
        }
        let source: string;
        let channelId: string;
        let channelInfo: { name: string; uncachedId: boolean };
        let threadTs: string;
        if (hasLookup) {
          const ref =
            args.item_key !== undefined
              ? findItemSlackRef(ctx.primary, args.item_key, args.signal_key)
              : findSlackSignalRef(ctx.primary, args.signal_key!);
          if (!ref) {
            throw new Error(`no Slack signal found for signal_key: ${args.signal_key}`);
          }
          source = resolveSource(ref.source);
          channelInfo = resolveChannelName(ctx.stateDir, source, ref.channel);
          const resolved = resolveChannelId(ctx.stateDir, source, ref.channel);
          if (!resolved) {
            throw new Error(
              `channel "${ref.channel}" not found in slack/${source} channel cache; pass an explicit channel_id`,
            );
          }
          channelId = resolved;
          threadTs = ref.threadTs;
        } else {
          if (!args.channel_id || !args.thread_ts) {
            throw new Error("pass either item_key/signal_key or both channel_id and thread_ts");
          }
          source = resolveSource(args.source);
          channelInfo = resolveChannelName(ctx.stateDir, source, args.channel_id);
          channelId = resolveChannelId(ctx.stateDir, source, args.channel_id) ?? args.channel_id;
          threadTs = args.thread_ts;
        }
        const mode = channelInfo.uncachedId
          ? resolveSlackSearchMode(ctx.egress, source)
          : resolveEgressMode(ctx.egress, {
              kind: "slack",
              source,
              channel: channelInfo.name,
              mcpTool: "slack_thread",
            });
        if (mode === "block" || mode === "metadata_only") {
          meta.egressMode = mode;
          return fail(
            egressBlockedError(
              `slack_thread targeting slack/${source} ${channelInfo.name} is refused under "${mode}" egress policy`,
            ),
          );
        }
        const res = await callSlack(source, "conversations_replies", {
          channel_id: channelId,
          thread_ts: threadTs,
          limit: String(args.limit ?? 100),
          ...(args.cursor ? { cursor: args.cursor } : {}),
        });
        return applySlackOutputEgress(mode, res, meta);
      }),
  );

  server.registerTool(
    "slack_history",
    {
      description: "Read recent messages from a Slack channel (conversations_history).",
      inputSchema: {
        source: z.string().min(1).optional().describe(sourceDesc),
        channel_id: z.string().min(1).describe("Slack channel ID or channel name"),
        limit: z.number().int().positive().optional().describe("Maximum messages to return"),
        cursor: z.string().min(1).optional().describe("Pagination cursor"),
      },
    },
    (args) =>
      runAsync(ctx, "slack_history", async (meta) => {
        const source = resolveSource(args.source);
        const channelInfo = resolveChannelName(ctx.stateDir, source, args.channel_id);
        const mode = channelInfo.uncachedId
          ? resolveSlackSearchMode(ctx.egress, source)
          : resolveEgressMode(ctx.egress, {
              kind: "slack",
              source,
              channel: channelInfo.name,
              mcpTool: "slack_history",
            });
        if (mode === "block" || mode === "metadata_only") {
          meta.egressMode = mode;
          return fail(
            egressBlockedError(
              `slack_history targeting slack/${source} ${channelInfo.name} is refused under "${mode}" egress policy`,
            ),
          );
        }
        const channelId =
          resolveChannelId(ctx.stateDir, source, args.channel_id) ?? args.channel_id;
        const res = await callSlack(source, "conversations_history", {
          channel_id: channelId,
          ...(args.limit !== undefined ? { limit: String(args.limit) } : {}),
          ...(args.cursor ? { cursor: args.cursor } : {}),
        });
        return applySlackOutputEgress(mode, res, meta);
      }),
  );

  server.registerTool(
    "slack_search",
    {
      description: "Search Slack messages (conversations_search_messages).",
      inputSchema: {
        source: z.string().min(1).optional().describe(sourceDesc),
        search_query: z.string().min(1).describe("Slack search query"),
        filter_in_channel: z
          .string()
          .min(1)
          .optional()
          .describe("Restrict search to a channel ID or #channel"),
        filter_users_from: z
          .string()
          .min(1)
          .optional()
          .describe("Restrict search to messages from a user ID or @handle"),
        filter_date_after: z
          .string()
          .min(1)
          .optional()
          .describe("Restrict search to messages after YYYY-MM-DD"),
        limit: z.number().int().positive().optional().describe("Maximum results to return"),
      },
    },
    (args) =>
      runAsync(ctx, "slack_search", async (meta) => {
        const source = resolveSource(args.source);
        const channelInfo = args.filter_in_channel
          ? resolveChannelName(ctx.stateDir, source, args.filter_in_channel)
          : undefined;
        const mode = resolveSlackSearchMode(
          ctx.egress,
          source,
          channelInfo && !channelInfo.uncachedId ? channelInfo.name : undefined,
        );
        if (mode === "block" || mode === "metadata_only") {
          meta.egressMode = mode;
          const scope = channelInfo
            ? `slack/${source} ${channelInfo.name}`
            : `slack/${source} (pass filter_in_channel for an allowed channel)`;
          return fail(
            egressBlockedError(
              `slack_search targeting ${scope} is refused under "${mode}" egress policy`,
            ),
          );
        }
        const res = await callSlack(source, "conversations_search_messages", {
          search_query: args.search_query,
          ...(args.filter_in_channel ? { filter_in_channel: args.filter_in_channel } : {}),
          ...(args.filter_users_from ? { filter_users_from: args.filter_users_from } : {}),
          ...(args.filter_date_after ? { filter_date_after: args.filter_date_after } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return applySlackOutputEgress(mode, res, meta);
      }),
  );

  server.registerTool(
    "slack_unreads",
    {
      description: "List unread Slack conversations/messages (conversations_unreads).",
      inputSchema: {
        source: z.string().min(1).optional().describe(sourceDesc),
        channel_types: z
          .string()
          .min(1)
          .optional()
          .describe("Channel types filter (e.g. all, dm, group_dm, internal, partner)"),
      },
    },
    (args) =>
      runAsync(ctx, "slack_unreads", async (meta) => {
        const source = resolveSource(args.source);
        const mode = resolveEgressMode(ctx.egress, {
          kind: "slack",
          source,
          mcpTool: "slack_unreads",
        });
        if (mode === "block" || mode === "metadata_only") {
          meta.egressMode = mode;
          return fail(
            egressBlockedError(
              `slack_unreads targeting slack/${source} is refused under "${mode}" egress policy`,
            ),
          );
        }
        const res = await callSlack(source, "conversations_unreads", {
          ...(args.channel_types ? { channel_types: args.channel_types } : {}),
        });
        return applySlackOutputEgress(mode, res, meta);
      }),
  );

  server.registerTool(
    "slack_channels",
    {
      description: "List Slack channels (channels_list).",
      inputSchema: {
        source: z.string().min(1).optional().describe(sourceDesc),
        channel_types: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Comma-separated channel types (default: public_channel,private_channel; also im,mpim)",
          ),
        cursor: z.string().min(1).optional().describe("Pagination cursor"),
        limit: z.number().int().positive().optional().describe("Maximum channels to return"),
      },
    },
    (args) =>
      runAsync(ctx, "slack_channels", async (meta) => {
        const source = resolveSource(args.source);
        const mode = resolveEgressMode(ctx.egress, {
          kind: "slack",
          source,
          mcpTool: "slack_channels",
        });
        if (mode === "block") {
          meta.egressMode = mode;
          return fail(
            egressBlockedError(
              `slack_channels targeting slack/${source} is blocked by egress policy`,
            ),
          );
        }
        const res = await callSlack(source, "channels_list", {
          channel_types: args.channel_types ?? "public_channel,private_channel",
          ...(args.cursor ? { cursor: args.cursor } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return applySlackOutputEgress(mode, res, meta);
      }),
  );

  server.registerTool(
    "slack_users",
    {
      description: "Search Slack workspace users (users_search).",
      inputSchema: {
        source: z.string().min(1).optional().describe(sourceDesc),
        query: z.string().min(1).describe("Name, handle, or email query"),
      },
    },
    (args) =>
      runAsync(ctx, "slack_users", async (meta) => {
        const source = resolveSource(args.source);
        const mode = resolveEgressMode(ctx.egress, {
          kind: "slack",
          source,
          mcpTool: "slack_users",
        });
        if (mode === "block") {
          meta.egressMode = mode;
          return fail(
            egressBlockedError(`slack_users targeting slack/${source} is blocked by egress policy`),
          );
        }
        const res = await callSlack(source, "users_search", { query: args.query });
        return applySlackOutputEgress(mode, res, meta);
      }),
  );

  const agendaSources = active.filter((name) => directWebApiAllowed(name, ctx.env));
  if (agendaSources.length > 0) {
    server.registerTool(
      "calendar_agenda",
      {
        description:
          "Read Outlook Calendar events for a target date (default: today) from Slack's Outlook Calendar Home tab. Returns title, start/end times, calendar account, RSVP status, Outlook link, and meeting join URL.",
        inputSchema: {
          date: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional()
            .describe("Target date in YYYY-MM-DD format (default: today)"),
          source: z
            .string()
            .min(1)
            .optional()
            .describe(
              `Slack workspace name (default: all installed among ${agendaSources.join(", ")})`,
            ),
        },
      },
      (args) =>
        runAsync(ctx, "calendar_agenda", async (meta) => {
          const targets = args.source ? [args.source] : agendaSources;
          const mode = ctx.egress
            ? strictestMode(
                targets.map((s) =>
                  resolveEgressMode(ctx.egress, {
                    kind: "slack",
                    source: s,
                    mcpTool: "calendar_agenda",
                  }),
                ),
                ctx.egress.default_mode,
              )
            : "allow";
          if (mode === "block" || mode === "metadata_only") {
            meta.egressMode = mode;
            return fail(
              egressBlockedError(`calendar_agenda is refused under "${mode}" egress policy`),
            );
          }
          const result = await ctx.fetchAgenda({
            root: ctx.primary,
            date: args.date,
            source: args.source,
            now: new Date(ctx.now()),
            env: ctx.env,
          });
          const res = ok({
            date: result.date,
            sources: result.sources,
            count: result.meetings.length,
            meetings: result.meetings,
          });
          return applySlackOutputEgress(mode, res, meta);
        }),
    );

    if (!ctx.readOnly) {
      server.registerTool(
        "calendar_create_event",
        {
          description:
            "Create an Outlook Calendar event via Slack's Outlook Calendar app. Records the created event in .state/calendar-created.json so calendar_delete_event can remove it later.",
          inputSchema: {
            title: z.string().min(1).max(200).describe("Event title"),
            date: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .describe("Event date in YYYY-MM-DD format"),
            start_time: z
              .string()
              .regex(/^([01]\d|2[0-3]):(00|30)$/)
              .describe(
                "Start time in HH:MM 24-hour format (30-minute increments, e.g. 09:00, 14:30)",
              ),
            duration_minutes: z
              .number()
              .int()
              .positive()
              .optional()
              .describe(
                "Duration in minutes (default: 30; supported: 15, 30, 45, 60, 90, 120, 150, 180, 210, 240)",
              ),
            description: z.string().max(2000).optional().describe("Optional event description"),
            attendees: z
              .array(z.string().min(1))
              .max(50)
              .optional()
              .describe("Optional Slack user IDs to invite"),
            source: z
              .string()
              .min(1)
              .optional()
              .describe(`Slack workspace name (default: ${agendaSources[0]})`),
          },
        },
        (args) =>
          runAsync(ctx, "calendar_create_event", async (meta) => {
            const target = args.source ?? agendaSources[0]!;
            const mode = resolveEgressMode(ctx.egress, {
              kind: "slack",
              source: target,
              mcpTool: "calendar_create_event",
            });
            if (mode === "block" || mode === "metadata_only") {
              meta.egressMode = mode;
              return fail(
                egressBlockedError(
                  `calendar_create_event is refused under "${mode}" egress policy`,
                ),
              );
            }
            const created = await (ctx.createCalendarEvent ?? createCalendarEvent)({
              root: ctx.primary,
              source: args.source,
              title: args.title,
              date: args.date,
              startTime: args.start_time,
              durationMinutes: args.duration_minutes,
              description: args.description,
              attendees: args.attendees,
              now: new Date(ctx.now()),
              env: ctx.env,
            });
            return applySlackOutputEgress(mode, ok(created), meta);
          }),
      );

      server.registerTool(
        "calendar_delete_event",
        {
          description:
            "Delete an Outlook Calendar event via Slack's Outlook Calendar app. Only events created by watch (tracked in .state/calendar-created.json) can be deleted.",
          inputSchema: {
            id: z.string().min(1).describe("Event ID returned by calendar_create_event"),
            source: z
              .string()
              .min(1)
              .optional()
              .describe(`Optional Slack workspace name (one of: ${agendaSources.join(", ")})`),
          },
        },
        (args) =>
          runAsync(ctx, "calendar_delete_event", async (meta) => {
            const targets = args.source ? [args.source] : agendaSources;
            const mode = ctx.egress
              ? strictestMode(
                  targets.map((s) =>
                    resolveEgressMode(ctx.egress, {
                      kind: "slack",
                      source: s,
                      mcpTool: "calendar_delete_event",
                    }),
                  ),
                  ctx.egress.default_mode,
                )
              : "allow";
            if (mode === "block" || mode === "metadata_only") {
              meta.egressMode = mode;
              return fail(
                egressBlockedError(
                  `calendar_delete_event is refused under "${mode}" egress policy`,
                ),
              );
            }
            const result = await (ctx.deleteCalendarEvent ?? deleteCalendarEvent)({
              root: ctx.primary,
              id: args.id,
              source: args.source,
              now: new Date(ctx.now()),
              env: ctx.env,
            });
            return applySlackOutputEgress(mode, ok(result), meta);
          }),
      );
    }
  }
}

/** Creates the `watch` MCP server instance. */
export function createWatchServer(opts: {
  primary: string;
  readOnly?: boolean;
  noSlack?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => number;
  connectSlack?: SlackConnector;
  fetchAgenda?: (opts: FetchAgendaOptions) => Promise<AgendaResult>;
  createCalendarEvent?: (opts: CreateCalendarEventOptions) => Promise<CreatedCalendarEvent>;
  deleteCalendarEvent?: (
    opts: DeleteCalendarEventOptions,
  ) => Promise<{ deleted: true; event: CreatedCalendarEvent }>;
  fetchStandup?: (opts: FetchStandupOptions) => Promise<StandupJson>;
}): McpServer {
  const ctx: WatchMcpContext = {
    primary: opts.primary,
    stateDir: join(opts.primary, ".state"),
    readOnly: opts.readOnly ?? false,
    noSlack: opts.noSlack ?? false,
    env: opts.env ?? process.env,
    now: opts.now ?? Date.now,
    connectSlack: opts.connectSlack ?? connectServer,
    fetchAgenda: opts.fetchAgenda ?? fetchAgenda,
    createCalendarEvent: opts.createCalendarEvent ?? createCalendarEvent,
    deleteCalendarEvent: opts.deleteCalendarEvent ?? deleteCalendarEvent,
    fetchStandup: opts.fetchStandup ?? fetchStandup,
  };
  const server = new McpServer({ name: "watch", version: "1" });
  registerStateTools(server, ctx);
  registerSlackTools(server, ctx);
  return server;
}

export function parseWatchMcpArgs(
  argv: string[],
  defaultPrimary = resolve(import.meta.dir, "../.."),
): { primary: string; readOnly: boolean; noSlack: boolean } | { error: string } {
  const usage = "usage: bun src/watch-mcp.ts [primary-dir] [--read-only] [--no-slack]";
  let primary: string | undefined;
  let readOnly = false;
  let noSlack = false;
  for (const arg of argv) {
    if (arg === "--read-only") {
      readOnly = true;
    } else if (arg === "--no-slack") {
      noSlack = true;
    } else if (arg.startsWith("-")) {
      return { error: usage };
    } else if (!primary) {
      primary = arg;
    } else {
      return { error: usage };
    }
  }
  return { primary: primary ?? defaultPrimary, readOnly, noSlack };
}

if (import.meta.main) {
  const parsed = parseWatchMcpArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  serveStdio(() => createWatchServer(parsed));
}
