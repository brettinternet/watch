/**
 * Core `watch` stdio MCP server for interactive and cross-repo agent sessions. Reads curated
 * local state from the primary checkout's `.state/` directory and config without requiring
 * Varlock secrets. Pass `--read-only` to omit state-mutating follow-up tools.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, Priority, sourceIds } from "./config";
import {
  dismissFollowup,
  type FollowupEntry,
  type Followups,
  ledgerPath,
  snoozeFollowup,
} from "./followups";
import { DEFAULT_INBOX_DAYS, inboxPath, queryInbox, readInbox } from "./inbox";
import type { Owners } from "./owners";
import { readPause } from "./pause";
import { type Collected, readState, type SourceFailures } from "./signal";
import { DEFAULT_STATS_DAYS, parseRunLogs, type RunLog, summarizeRuns } from "./stats";

export type WatchMcpContext = {
  primary: string;
  stateDir: string;
  readOnly: boolean;
  now: () => number;
};

type ToolResult = {
  content: [{ type: "text"; text: string }];
  isError?: true;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function run(fn: () => ToolResult): ToolResult {
  try {
    return fn();
  } catch (e) {
    return fail(message(e));
  }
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
      run(() => {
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
        return ok(result);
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
      run(() => {
        const inbox = readInbox(inboxPath(ctx.primary));
        const item = inbox.items.find((i) => i.key === key);
        if (!item) return fail(`no inbox item found for key: ${key}`);
        return ok(item);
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
      run(() => {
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
        return ok({ count: entries.length, followups: entries });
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
        run(() => {
          const result = dismissFollowup(ledgerPath(ctx.primary), id, ctx.now());
          if ("error" in result) return fail(result.error);
          return ok(result.entry);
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
        run(() => {
          const result = snoozeFollowup(ledgerPath(ctx.primary), id, duration, ctx.now());
          if ("error" in result) return fail(result.error);
          return ok(result.entry);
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
      run(() => {
        const logs = readRuns(ctx.stateDir);
        return ok(summarizeRuns(logs, { days: days ?? DEFAULT_STATS_DAYS, now: ctx.now() }));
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
      run(() => {
        const owners = readState<Partial<Owners>>(join(ctx.stateDir, "owners.json"));
        const cfg = loadConfig(ctx.primary);
        const repos = [
          ...new Set(Object.values(cfg.sources.github).flatMap((g) => g.repos)),
        ].sort();
        return ok({
          login: owners.login ?? null,
          teams: owners.teams ?? [],
          owned: owners.owned ?? {},
          refreshedAt: owners.at ?? null,
          sources: sourceIds(cfg),
          repos,
        });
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
      run(() => {
        const logs = readRuns(ctx.stateDir);
        const lastRun = logs.at(-1) ?? null;
        const ledger = readState<Followups>(ledgerPath(ctx.primary));
        const openFollowups = Object.values(ledger).filter((l) => !l.closed).length;
        const collected = readState<Collected>(join(ctx.stateDir, "collected.json"));
        const sourceFailures = readState<SourceFailures>(
          join(ctx.stateDir, "source-failures.json"),
        );
        const pause = readPause(ctx.primary, ctx.now(), { cleanup: false }) ?? null;
        return ok({
          lastRun,
          openFollowups,
          collected,
          sourceFailures,
          pause,
        });
      }),
  );
}

/** Creates the `watch` MCP server instance. */
export function createWatchServer(opts: {
  primary: string;
  readOnly?: boolean;
  now?: () => number;
}): McpServer {
  const ctx: WatchMcpContext = {
    primary: opts.primary,
    stateDir: join(opts.primary, ".state"),
    readOnly: opts.readOnly ?? false,
    now: opts.now ?? Date.now,
  };
  const server = new McpServer({ name: "watch", version: "1" });
  registerStateTools(server, ctx);
  return server;
}

export function parseWatchMcpArgs(
  argv: string[],
  defaultPrimary = resolve(import.meta.dir, ".."),
): { primary: string; readOnly: boolean } | { error: string } {
  let primary: string | undefined;
  let readOnly = false;
  for (const arg of argv) {
    if (arg === "--read-only") {
      readOnly = true;
    } else if (arg.startsWith("-")) {
      return { error: "usage: bun src/watch-mcp.ts [primary-dir] [--read-only]" };
    } else if (!primary) {
      primary = arg;
    } else {
      return { error: "usage: bun src/watch-mcp.ts [primary-dir] [--read-only]" };
    }
  }
  return { primary: primary ?? defaultPrimary, readOnly };
}

if (import.meta.main) {
  const parsed = parseWatchMcpArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  const server = createWatchServer(parsed);
  await server.connect(new StdioServerTransport());
}
