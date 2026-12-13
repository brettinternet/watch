/**
 * Item-scoped Slack, GitHub, Linear, and Jira action and staged-draft tools for the unified host
 * relay MCP server. Fail-closed by default (`relay.actions.mode: "disabled"` registers zero tools);
 * `draft_only` exposes staged draft & item-scoped follow-up tools (plus optional `slack_mark_read`);
 * `scoped_write` adds atomic `draft_send` and direct item-scoped reply/comment/reaction tools.
 * Every invocation enforces strict target confinement against `.state/replies.json`, isolates
 * per-workspace credentials, and logs structured audit entries to `.state/mcp-audit.jsonl`.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  loadReplyRecord,
  REPLIES_TTL_MS,
  resolveGithubTarget,
  resolveJiraTarget,
  resolveLinearTarget,
  resolveSlackTarget,
} from "./actions";
import {
  ACTION_KINDS,
  ActionKind,
  type Config,
  Duration,
  type EgressMode,
  type RelayActionMode,
} from "./config";
import {
  egressBlockedError,
  hasActiveEgress,
  itemEgressMode,
  resolveExplicitMcpToolMode,
  scrubToolResult,
} from "./egress";
import { inboxPath, readInbox } from "./inbox";
import {
  approveDraft,
  type Draft,
  discardDraft,
  draftsPath,
  findDraft,
  formatDraftTarget,
  pruneDrafts,
  readDrafts,
  stageDraft,
} from "./drafts";
import { type FollowupEntry, type Followups, ledgerPath, settle, settleKeys } from "./followups";
import { readState, writeState } from "./signal";
import { gh } from "./sources/github";
import { jiraGet } from "./sources/jira";
import { linearQuery } from "./sources/linear";
import { agentCacheDir, serverEnv, type webApi } from "./sources/slack";
import {
  addSlackReaction,
  createGithubPendingReview,
  markSlackRead,
  postGithubComment,
  postJiraComment,
  postLinearComment,
  postSlackReply,
} from "./target-actions";
import type { SlackConnector, ToolResult } from "./watch-mcp";

export type RelayActionAuditMeta = {
  item_key?: string;
  draft_id?: string;
  kind?: string;
  source?: string;
  egress_mode?: EgressMode;
  redactions?: number;
};

export type RelayActionsContext = {
  primary: string;
  stateDir: string;
  cfg: Config;
  readOnly: boolean;
  noSlack: boolean;
  env: Record<string, string | undefined>;
  now: () => number;
  boundResult: (result: ToolResult) => ToolResult;
  connectSlack: SlackConnector;
  webApiFn?: typeof webApi;
  runGh?: typeof gh;
  runLinear?: typeof linearQuery;
  runJira?: typeof jiraGet;
  sendNotify?: (argv: string[]) => Promise<{ delivered: boolean; detail: string }>;
  recordAudit: (
    tool: string,
    ok: boolean,
    durationMs: number,
    meta: RelayActionAuditMeta,
    error?: string,
  ) => void;
  redactError: (text: string) => string;
  onClose: (fn: () => Promise<void>) => void;
};

/**
 * Builds a per-workspace `slack-mcp-server` environment for relay action tools. Only maps
 * `SLACK_<SOURCE>_*` credentials and enables strictly the tools permitted by `opts`.
 */
export function slackActionEnv(
  source: string,
  env: Record<string, string | undefined>,
  stateDir: string,
  opts: { write: boolean; markRead: boolean },
): Record<string, string> {
  const out = serverEnv(source, env, agentCacheDir(stateDir, source));
  delete out.SLACK_MCP_ADD_MESSAGE_TOOL;
  delete out.SLACK_MCP_REACTION_TOOL;
  delete out.SLACK_MCP_MARK_TOOL;
  delete out.SLACK_MCP_ATTACHMENT_TOOL;

  const tools = ["conversations_unreads"];
  if (opts.markRead) {
    tools.push("conversations_mark");
    out.SLACK_MCP_MARK_TOOL = "true";
  }
  if (opts.write) {
    tools.push("conversations_add_message", "reactions_add");
    out.SLACK_MCP_ADD_MESSAGE_TOOL = "true";
    out.SLACK_MCP_REACTION_TOOL = "true";
  }
  out.SLACK_MCP_ENABLED_TOOLS = tools.join(",");
  return out;
}

const SlackTargetInput = z
  .union([
    z.string().min(1),
    z
      .object({
        message: z.string().min(1).optional(),
        source: z.string().min(1).optional(),
        channel: z.string().min(1).optional(),
        thread: z.string().min(1).optional(),
        ts: z.string().min(1).optional(),
      })
      .strict(),
  ])
  .optional();

const GithubTargetInput = z
  .union([
    z.string().min(1),
    z
      .object({
        repo: z.string().min(1).optional(),
        number: z.number().int().positive().optional(),
        source: z.string().min(1).optional(),
      })
      .strict(),
  ])
  .optional();

const LinearTargetInput = z
  .union([
    z.string().min(1),
    z
      .object({
        id: z.string().min(1).optional(),
        source: z.string().min(1).optional(),
      })
      .strict(),
  ])
  .optional();

const JiraTargetInput = z
  .union([
    z.string().min(1),
    z
      .object({
        key: z.string().min(1).optional(),
        source: z.string().min(1).optional(),
      })
      .strict(),
  ])
  .optional();

const AnyTargetInput = z
  .union([
    z.string().min(1),
    z
      .object({
        message: z.string().min(1).optional(),
        source: z.string().min(1).optional(),
        channel: z.string().min(1).optional(),
        thread: z.string().min(1).optional(),
        ts: z.string().min(1).optional(),
        repo: z.string().min(1).optional(),
        number: z.number().int().positive().optional(),
        id: z.string().min(1).optional(),
        key: z.string().min(1).optional(),
      })
      .strict(),
  ])
  .optional();

const ReviewCommentSchema = z
  .object({
    path: z.string().min(1).describe("Relative file path in the PR diff"),
    line: z.number().int().positive().describe("Line number in the diff"),
    side: z.enum(["LEFT", "RIGHT"]).optional().describe("Diff side (default RIGHT)"),
    body: z.string().min(1).describe("Inline comment body (Markdown)"),
  })
  .strict();

function okJson(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function parseDurationMs(s: string): number {
  const parsed = Duration.safeParse(s);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  return parsed.data;
}

function settleItemFollowups(
  primary: string,
  recordKeys: readonly string[],
  itemKey: string,
  now: number,
  opts: { id?: string; until?: number },
): FollowupEntry[] {
  const keys = new Set(recordKeys);
  const path = ledgerPath(primary);
  const ledger = readState<Followups>(path);

  if (opts.id !== undefined) {
    const ids = Object.keys(ledger).filter(
      (loopId) => loopId.startsWith(opts.id!) && !ledger[loopId]!.closed,
    );
    if (ids.length === 0) throw new Error(`no open follow-up ${opts.id}`);
    if (ids.length > 1) throw new Error(`${opts.id} matches ${ids.join(", ")}`);
    const matchedId = ids[0]!;
    const loop = ledger[matchedId]!;
    if (!loop.anchors.some((a) => keys.has(a.key))) {
      throw new Error(`follow-up "${matchedId}" is out of scope for item_key "${itemKey}"`);
    }
    const updated = settle(loop, now, opts.until);
    ledger[matchedId] = updated;
    writeState(path, ledger);
    return [{ id: matchedId, ...updated }];
  }

  const beforeOpen = new Set(
    Object.entries(ledger)
      .filter(([, l]) => !l.closed && l.anchors.some((a) => keys.has(a.key)))
      .map(([loopId]) => loopId),
  );
  if (!beforeOpen.size) return [];

  const { ledger: next } = settleKeys(ledger, keys, now, opts.until);
  writeState(path, next);
  return [...beforeOpen].map((loopId) => ({ id: loopId, ...next[loopId]! }));
}

function verifyDraftConfinement(
  stateDir: string,
  draft: Draft,
  now: number,
  replyTtl: number,
  allowedKinds: ReadonlySet<ActionKind>,
  slackDisabled: boolean,
): void {
  if (!allowedKinds.has(draft.kind)) {
    throw new Error(`action kind "${draft.kind}" is not enabled in relay.actions.allow_kinds`);
  }
  if (draft.kind === "slack" && slackDisabled) {
    throw new Error("Slack actions are disabled");
  }
  const record = loadReplyRecord(stateDir, draft.itemKey, { now, ttlMs: replyTtl });
  switch (draft.kind) {
    case "slack":
      resolveSlackTarget(record.targets, {
        source: draft.source,
        channel: draft.target.channel,
        thread: draft.target.thread,
        ...(draft.target.ts ? { ts: draft.target.ts } : {}),
        ...(draft.target.message ? { message: draft.target.message } : {}),
      });
      break;
    case "github":
      resolveGithubTarget(record.github ?? [], {
        source: draft.source,
        repo: draft.target.repo,
        number: draft.target.number,
      });
      break;
    case "linear":
      resolveLinearTarget(record.linear ?? [], {
        source: draft.source,
        id: draft.target.id,
      });
      break;
    case "jira":
      resolveJiraTarget(record.jira ?? [], {
        source: draft.source,
        key: draft.target.key,
      });
      break;
  }
}

/**
 * Registers item-scoped action and draft tools on `server` according to `cfg.relay.actions`.
 * Fail-closed: registers zero tools when `mode` is `"disabled"` (default) or `readOnly` is true.
 */
export function registerRelayActionTools(server: McpServer, ctx: RelayActionsContext): void {
  const actionsCfg = ctx.cfg.relay?.actions;
  const mode: RelayActionMode = ctx.readOnly ? "disabled" : (actionsCfg?.mode ?? "disabled");
  if (mode === "disabled") return;

  const allowedKinds = new Set<ActionKind>(actionsCfg?.allow_kinds ?? ACTION_KINDS);
  const allowMarkRead = actionsCfg?.allow_mark_read ?? true;
  const replyTtl = actionsCfg?.reply_ttl ?? REPLIES_TTL_MS;
  const slackDisabled = ctx.noSlack || ctx.env.WATCH_MCP_SLACK?.toLowerCase() === "false";
  const isScopedWrite = mode === "scoped_write";

  const runGh = ctx.runGh ?? gh;
  const runLinear = ctx.runLinear ?? linearQuery;
  const runJira = ctx.runJira ?? jiraGet;

  const slackClients = new Map<string, Promise<Client>>();
  let closed = false;

  const getSlackClient = (source: string): Promise<Client> => {
    if (closed) return Promise.reject(new Error("relay server is shutting down"));
    let pending = slackClients.get(source);
    if (!pending) {
      const clientEnv = slackActionEnv(source, ctx.env, ctx.stateDir, {
        write: isScopedWrite,
        markRead: allowMarkRead,
      });
      const next = ctx.connectSlack(source, clientEnv).then(async (client) => {
        if (closed) {
          await client.close().catch(() => {});
          throw new Error("relay server is shutting down");
        }
        const prevOnClose = client.onclose;
        client.onclose = () => {
          prevOnClose?.();
          if (slackClients.get(source) === next) slackClients.delete(source);
        };
        return client;
      });
      slackClients.set(source, next);
      next.catch(() => {
        if (slackClients.get(source) === next) slackClients.delete(source);
      });
      pending = next;
    }
    return pending;
  };

  ctx.onClose(async () => {
    closed = true;
    const active = [...slackClients.values()];
    slackClients.clear();
    await Promise.allSettled(active.map((p) => p.then((c) => c.close())));
  });

  const requireJiraSource = (sourceName: string) => {
    const source = ctx.cfg.sources.jira[sourceName];
    if (!source) throw new Error(`Jira source "${sourceName}" is not configured`);
    return source;
  };

  const execTool = async (
    tool: string,
    initialMeta: RelayActionAuditMeta,
    fn: (meta: RelayActionAuditMeta) => Promise<unknown>,
  ): Promise<ToolResult> => {
    const start = Date.now();
    const meta: RelayActionAuditMeta = { ...initialMeta };
    const egress = ctx.cfg.relay?.egress;
    try {
      if (resolveExplicitMcpToolMode(egress, tool) === "block") {
        meta.egress_mode = "block";
        throw new Error(egressBlockedError(`tool "${tool}" is blocked by host egress policy`));
      }
      if (egress && meta.item_key) {
        const inbox = readInbox(inboxPath(ctx.primary));
        const item = inbox.items.find((i) => i.key === meta.item_key);
        if (item && itemEgressMode(egress, item.signals) === "block") {
          meta.egress_mode = "block";
          throw new Error(
            egressBlockedError(`item "${meta.item_key}" is blocked by host egress policy`),
          );
        }
      }
      const data = await fn(meta);
      let res = okJson(data);
      if (egress && hasActiveEgress(egress)) {
        const scrubbed = scrubToolResult(res, egress);
        res = scrubbed.result;
        meta.egress_mode = meta.egress_mode ?? egress.default_mode;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
      }
      const bounded = ctx.boundResult(res);
      ctx.recordAudit(tool, true, Date.now() - start, meta);
      return bounded;
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const safe = ctx.redactError(raw);
      ctx.recordAudit(tool, false, Date.now() - start, meta, safe);
      return ctx.boundResult({ content: [{ type: "text", text: safe }], isError: true });
    }
  };

  // --- Tools available in both `draft_only` and `scoped_write` ---

  server.registerTool(
    "draft_list",
    {
      description: "List staged drafts from .state/drafts.json with optional status/kind filters.",
      inputSchema: {
        status: z
          .enum(["pending", "sent", "discarded", "all"])
          .optional()
          .describe("Filter by draft status (default: pending)"),
        kind: ActionKind.optional().describe("Filter by target kind"),
      },
    },
    ({ status, kind }) =>
      execTool("draft_list", { ...(kind ? { kind } : {}) }, async () => {
        const statusFilter = status ?? "pending";
        const ledger = pruneDrafts(readDrafts(draftsPath(ctx.primary)), ctx.now());
        const drafts = Object.values(ledger)
          .filter((d) => {
            if (statusFilter !== "all" && d.status !== statusFilter) return false;
            if (kind && d.kind !== kind) return false;
            return true;
          })
          .sort((a, b) => b.at.localeCompare(a.at));
        return { count: drafts.length, drafts };
      }),
  );

  server.registerTool(
    "draft_stage",
    {
      description:
        "Stage a Slack/GitHub/Linear/Jira reply or comment draft bound strictly to item_key's recorded targets in .state/replies.json.",
      inputSchema: {
        item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
        kind: ActionKind.describe("Target kind: slack, github, linear, or jira"),
        text: z.string().min(1).describe("Draft reply/comment text"),
        target: AnyTargetInput.describe(
          "Optional target selector (signal key, owner/repo#num, issue id/key, or structured object) confined to item_key's recorded targets",
        ),
        rationale: z.string().optional().describe("Optional brief explanation for the draft"),
      },
    },
    ({ item_key, kind, text, target, rationale }) =>
      execTool("draft_stage", { item_key, kind }, async (meta) => {
        if (!allowedKinds.has(kind)) {
          throw new Error(`action kind "${kind}" is not enabled in relay.actions.allow_kinds`);
        }
        const record = loadReplyRecord(ctx.stateDir, item_key, {
          now: ctx.now(),
          ttlMs: replyTtl,
        });
        const common = {
          primary: ctx.primary,
          itemKey: item_key,
          text,
          ...(rationale ? { rationale } : {}),
          keys: [...record.keys],
          now: ctx.now,
          loadConfig: () => ctx.cfg,
          ...(ctx.sendNotify ? { sendNotify: ctx.sendNotify } : {}),
        };

        let staged;
        switch (kind) {
          case "slack": {
            const parsedTarget = SlackTargetInput.parse(target);
            const t = resolveSlackTarget(record.targets, parsedTarget);
            meta.source = t.source;
            staged = await stageDraft({
              ...common,
              kind: "slack",
              source: t.source,
              target: { channel: t.channel, thread: t.thread, ts: t.ts, message: t.message },
            });
            break;
          }
          case "github": {
            const parsedTarget = GithubTargetInput.parse(target);
            const t = resolveGithubTarget(record.github ?? [], parsedTarget);
            meta.source = t.source;
            staged = await stageDraft({
              ...common,
              kind: "github",
              source: t.source,
              target: { repo: t.repo, number: t.number },
              url: `https://github.com/${t.repo}/pull/${t.number}`,
            });
            break;
          }
          case "linear": {
            const parsedTarget = LinearTargetInput.parse(target);
            const t = resolveLinearTarget(record.linear ?? [], parsedTarget);
            meta.source = t.source;
            staged = await stageDraft({
              ...common,
              kind: "linear",
              source: t.source,
              target: { id: t.id },
            });
            break;
          }
          case "jira": {
            const parsedTarget = JiraTargetInput.parse(target);
            const t = resolveJiraTarget(record.jira ?? [], parsedTarget);
            meta.source = t.source;
            const jiraSrc = ctx.cfg.sources.jira[t.source];
            const url = jiraSrc ? `${jiraSrc.url.replace(/\/$/, "")}/browse/${t.key}` : undefined;
            staged = await stageDraft({
              ...common,
              kind: "jira",
              source: t.source,
              target: { key: t.key },
              ...(url ? { url } : {}),
            });
            break;
          }
        }
        meta.draft_id = staged.draft.id;
        return {
          draft: staged.draft,
          target: formatDraftTarget(staged.draft),
          notified: staged.notified,
        };
      }),
  );

  server.registerTool(
    "draft_discard",
    {
      description: "Discard a pending staged draft by draft_id (or unique prefix).",
      inputSchema: {
        draft_id: z.string().min(1).describe("Draft ID or unique prefix"),
      },
    },
    ({ draft_id }) =>
      execTool("draft_discard", { draft_id }, async (meta) => {
        const discarded = discardDraft(ctx.primary, draft_id, ctx.now());
        meta.draft_id = discarded.id;
        meta.item_key = discarded.itemKey;
        meta.kind = discarded.kind;
        meta.source = discarded.source;
        return { draft: discarded };
      }),
  );

  server.registerTool(
    "followup_dismiss",
    {
      description:
        "Dismiss open follow-ups anchored on item_key's recorded signals in .state/followups.json.",
      inputSchema: {
        item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional follow-up ID or unique prefix (must belong to item_key)"),
      },
    },
    ({ item_key, id }) =>
      execTool("followup_dismiss", { item_key }, async () => {
        const record = loadReplyRecord(ctx.stateDir, item_key, {
          now: ctx.now(),
          ttlMs: replyTtl,
        });
        const dismissed = settleItemFollowups(ctx.primary, record.keys, item_key, ctx.now(), {
          ...(id !== undefined ? { id } : {}),
        });
        return { item_key, dismissed };
      }),
  );

  server.registerTool(
    "followup_snooze",
    {
      description:
        "Snooze open follow-ups anchored on item_key's recorded signals in .state/followups.json.",
      inputSchema: {
        item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
        duration: z.string().min(1).describe("Snooze duration, e.g. 4h or 2d"),
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional follow-up ID or unique prefix (must belong to item_key)"),
      },
    },
    ({ item_key, duration, id }) =>
      execTool("followup_snooze", { item_key }, async () => {
        const durationMs = parseDurationMs(duration);
        const record = loadReplyRecord(ctx.stateDir, item_key, {
          now: ctx.now(),
          ttlMs: replyTtl,
        });
        const until = ctx.now() + durationMs;
        const snoozed = settleItemFollowups(ctx.primary, record.keys, item_key, ctx.now(), {
          ...(id !== undefined ? { id } : {}),
          until,
        });
        return { item_key, until: new Date(until).toISOString(), snoozed };
      }),
  );

  if (allowMarkRead && allowedKinds.has("slack") && !slackDisabled) {
    server.registerTool(
      "slack_mark_read",
      {
        description:
          "Safely mark a recorded Slack item target read without moving unread markers backward.",
        inputSchema: {
          item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
          target: SlackTargetInput.describe("Optional Slack target selector"),
        },
      },
      ({ item_key, target }) =>
        execTool("slack_mark_read", { item_key, kind: "slack" }, async (meta) => {
          const record = loadReplyRecord(ctx.stateDir, item_key, {
            now: ctx.now(),
            ttlMs: replyTtl,
          });
          const t = resolveSlackTarget(record.targets, target);
          meta.source = t.source;
          const result = await markSlackRead(t, {
            getClient: getSlackClient,
            env: ctx.env,
            slackSource: ctx.cfg.sources.slack[t.source],
            ...(ctx.webApiFn ? { webApiFn: ctx.webApiFn } : {}),
          });
          return {
            item_key,
            source: t.source,
            channel: t.channel,
            ts: t.ts,
            thread: t.thread,
            result,
          };
        }),
    );
  }

  // --- Additional tools ONLY in `scoped_write` ---
  if (!isScopedWrite) return;

  server.registerTool(
    "draft_send",
    {
      description:
        "Atomically send a pending staged draft by draft_id (single-send, target-confined against .state/replies.json) and settle linked follow-ups.",
      inputSchema: {
        draft_id: z.string().min(1).describe("Pending draft ID or unique prefix"),
      },
    },
    ({ draft_id }) =>
      execTool("draft_send", { draft_id }, async (meta) => {
        // Populate audit metadata even if validation or lock acquisition rejects the call.
        try {
          const preview = findDraft(
            pruneDrafts(readDrafts(draftsPath(ctx.primary)), ctx.now()),
            draft_id,
          );
          meta.draft_id = preview.id;
          meta.item_key = preview.itemKey;
          meta.kind = preview.kind;
          meta.source = preview.source;
        } catch {
          // Handled authoritatively by approveDraft below.
        }

        const res = await approveDraft({
          primary: ctx.primary,
          prefix: draft_id,
          env: ctx.env,
          now: ctx.now,
          dismissFollowups: true,
          loadConfig: () => ctx.cfg,
          validateDraft: (draft) => {
            meta.draft_id = draft.id;
            meta.item_key = draft.itemKey;
            meta.kind = draft.kind;
            meta.source = draft.source;
            verifyDraftConfinement(
              ctx.stateDir,
              draft,
              ctx.now(),
              replyTtl,
              allowedKinds,
              slackDisabled,
            );
          },
          senders: {
            slack: async (draft) => {
              await postSlackReply(await getSlackClient(draft.source), draft.target, draft.text);
              return draft.url;
            },
            github: async (draft) => {
              const posted = await postGithubComment(draft.target, draft.text, ctx.env, runGh);
              return posted.url ?? draft.url;
            },
            linear: async (draft) => {
              const posted = await postLinearComment(
                { id: draft.target.id, source: draft.source },
                draft.text,
                ctx.env,
                runLinear,
              );
              return posted.url ?? draft.url;
            },
            jira: async (draft) => {
              const jiraSrc = requireJiraSource(draft.source);
              const posted = await postJiraComment(
                { key: draft.target.key, source: draft.source },
                draft.text,
                jiraSrc,
                ctx.env,
                runJira,
              );
              return posted.url;
            },
          },
        });
        return {
          draft: res.draft,
          ...(res.postedUrl ? { posted_url: res.postedUrl } : {}),
          dismissed_followups: res.dismissedAsks,
        };
      }),
  );

  if (allowedKinds.has("slack") && !slackDisabled) {
    server.registerTool(
      "slack_reply_item",
      {
        description:
          "Post a Slack reply strictly to a recorded thread for item_key in .state/replies.json.",
        inputSchema: {
          item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
          text: z.string().min(1).describe("Reply text (Markdown)"),
          target: SlackTargetInput.describe("Optional Slack target selector"),
        },
      },
      ({ item_key, text, target }) =>
        execTool("slack_reply_item", { item_key, kind: "slack" }, async (meta) => {
          const record = loadReplyRecord(ctx.stateDir, item_key, {
            now: ctx.now(),
            ttlMs: replyTtl,
          });
          const t = resolveSlackTarget(record.targets, target);
          meta.source = t.source;
          const result = await postSlackReply(await getSlackClient(t.source), t, text);
          return {
            item_key,
            source: t.source,
            channel: t.channel,
            thread: t.thread,
            result,
          };
        }),
    );

    server.registerTool(
      "slack_react_item",
      {
        description:
          "Add an emoji reaction strictly to a recorded Slack message for item_key in .state/replies.json.",
        inputSchema: {
          item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
          emoji: z.string().min(1).describe("Emoji name, e.g. eyes"),
          target: SlackTargetInput.describe("Optional Slack target selector"),
          thread: z
            .boolean()
            .optional()
            .describe("React to the message's thread root instead of the message itself"),
        },
      },
      ({ item_key, emoji, target, thread }) =>
        execTool("slack_react_item", { item_key, kind: "slack" }, async (meta) => {
          const record = loadReplyRecord(ctx.stateDir, item_key, {
            now: ctx.now(),
            ttlMs: replyTtl,
          });
          const t = resolveSlackTarget(record.targets, target);
          meta.source = t.source;
          const result = await addSlackReaction(
            await getSlackClient(t.source),
            t,
            emoji,
            Boolean(thread),
          );
          return {
            item_key,
            source: t.source,
            channel: t.channel,
            ts: thread ? t.thread : t.ts,
            emoji,
            result,
          };
        }),
    );
  }

  if (allowedKinds.has("github")) {
    server.registerTool(
      "github_comment_item",
      {
        description:
          "Post a comment or create a PENDING draft PR review (never approving or merging) strictly on a recorded GitHub PR for item_key.",
        inputSchema: {
          item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
          text: z.string().min(1).describe("Comment or draft review body (Markdown)"),
          target: GithubTargetInput.describe("Optional GitHub target selector"),
          review_draft: z
            .union([
              z.boolean(),
              z.object({ comments: z.array(ReviewCommentSchema).optional() }).strict(),
            ])
            .optional()
            .describe(
              "When true (or { comments }), creates a PENDING draft PR review instead of an issue comment",
            ),
        },
      },
      ({ item_key, text, target, review_draft }) =>
        execTool("github_comment_item", { item_key, kind: "github" }, async (meta) => {
          const record = loadReplyRecord(ctx.stateDir, item_key, {
            now: ctx.now(),
            ttlMs: replyTtl,
          });
          const t = resolveGithubTarget(record.github ?? [], target);
          meta.source = t.source;
          if (review_draft) {
            const comments = typeof review_draft === "object" ? review_draft.comments : undefined;
            const res = await createGithubPendingReview(
              t,
              { body: text, ...(comments ? { comments } : {}) },
              ctx.env,
              runGh,
            );
            return {
              item_key,
              source: t.source,
              repo: t.repo,
              number: t.number,
              mode: "pending_review",
              state: res.state,
              ...(res.id !== undefined ? { review_id: res.id } : {}),
              ...(res.url ? { url: res.url } : {}),
              result: res.message,
            };
          }
          const res = await postGithubComment(t, text, ctx.env, runGh);
          return {
            item_key,
            source: t.source,
            repo: t.repo,
            number: t.number,
            mode: "comment",
            ...(res.url ? { url: res.url } : {}),
            result: res.message,
          };
        }),
    );
  }

  if (allowedKinds.has("linear")) {
    server.registerTool(
      "linear_comment_item",
      {
        description:
          "Post a comment strictly on a recorded Linear issue for item_key in .state/replies.json.",
        inputSchema: {
          item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
          text: z.string().min(1).describe("Comment body (Markdown)"),
          target: LinearTargetInput.describe("Optional Linear issue selector"),
        },
      },
      ({ item_key, text, target }) =>
        execTool("linear_comment_item", { item_key, kind: "linear" }, async (meta) => {
          const record = loadReplyRecord(ctx.stateDir, item_key, {
            now: ctx.now(),
            ttlMs: replyTtl,
          });
          const t = resolveLinearTarget(record.linear ?? [], target);
          meta.source = t.source;
          const res = await postLinearComment(t, text, ctx.env, runLinear);
          return {
            item_key,
            source: t.source,
            id: t.id,
            ...(res.url ? { url: res.url } : {}),
            result: res.message,
          };
        }),
    );
  }

  if (allowedKinds.has("jira")) {
    server.registerTool(
      "jira_comment_item",
      {
        description:
          "Post a comment strictly on a recorded Jira issue for item_key in .state/replies.json.",
        inputSchema: {
          item_key: z.string().min(1).describe("Recorded triage item_key from .state/replies.json"),
          text: z.string().min(1).describe("Comment body"),
          target: JiraTargetInput.describe("Optional Jira issue selector"),
        },
      },
      ({ item_key, text, target }) =>
        execTool("jira_comment_item", { item_key, kind: "jira" }, async (meta) => {
          const record = loadReplyRecord(ctx.stateDir, item_key, {
            now: ctx.now(),
            ttlMs: replyTtl,
          });
          const t = resolveJiraTarget(record.jira ?? [], target);
          meta.source = t.source;
          const jiraSrc = requireJiraSource(t.source);
          const res = await postJiraComment(t, text, jiraSrc, ctx.env, runJira);
          return {
            item_key,
            source: t.source,
            key: t.key,
            url: res.url,
            result: res.message,
          };
        }),
    );
  }
}
