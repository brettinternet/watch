/**
 * Run log persistence, retention pruning, and summary telemetry for `.state/runs.jsonl`.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Priority } from "../core/config";
import type { PauseMode } from "../core/pause";
import type { RelayMode } from "../core/relay";
import type { ResearchLog } from "./research";

const DAY_MS = 86_400_000;

export const RUN_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const RUN_LOG_RETENTION_DAYS = 30;
export const DEFAULT_STATS_DAYS = 7;

/**
 * One line of `.state/runs.jsonl`: what a run collected, decided, and did.
 * Raw message text is excluded, though `items[].reason` and `followups` contain LLM paraphrases.
 */
export type RunLog = {
  at: string;
  exit?: number;
  paused?: PauseMode;
  afterHours?: Priority;
  /** Signals collected per source that ran. */
  sources?: Record<string, number>;
  new?: number;
  priority?: Priority;
  items?: {
    key: string;
    priority: Priority;
    category: string;
    reason: string;
    signals: string[];
    repeat?: true;
  }[];
  notified?: boolean;
  relay_mode?: RelayMode;
  relay_pushed?: boolean;
  suppressed_by_relay?: boolean;
  spool_enqueued?: number;
  spool_delivered?: number;
  spool_pending?: number;
  spool_passthrough?: number;
  egress_redactions?: number;
  egress_redactions_by_type?: Record<string, number>;
  actions?: string[];
  triggers?: string[];
  followups?: string[];
  /** Research runs: the item, profile, duration, cost, and any error. */
  research?: ResearchLog[];
  warnings?: string[];
  failures?: string[];
};

export type RunStats = {
  days: number;
  runs: { total: number; notified: number; noop: number; failed: number; newSignals: number };
  sources: { source: string; signals: number; runs: number }[];
  research: { calls: number; errors: number; usd: number; avgMs: number; p95Ms: number };
  followups: {
    opened: number;
    closed: number;
    closedByReason: Record<string, number>;
    reminded: number;
    snoozed: number;
  };
  failures: { target: string; count: number }[];
};

function parseLine(line: string): { log: RunLog; ts: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const entry = parsed as RunLog;
    if (typeof entry.at !== "string") return undefined;
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts)) return undefined;
    return { log: entry, ts };
  } catch {
    return undefined;
  }
}

/** Atomically rewrites `path` keeping only valid entries within `retentionDays` of `now`. */
export function pruneRunLog(
  path: string,
  now = Date.now(),
  retentionDays = RUN_LOG_RETENTION_DAYS,
): { kept: number; dropped: number } {
  if (!existsSync(path)) return { kept: 0, dropped: 0 };
  const cutoff = now - retentionDays * DAY_MS;
  const keptLines: string[] = [];
  let dropped = 0;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = parseLine(line);
    if (parsed && parsed.ts >= cutoff) keptLines.push(line);
    else dropped++;
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, keptLines.length ? `${keptLines.join("\n")}\n` : "", { mode: 0o600 });
  renameSync(tmp, path);
  return { kept: keptLines.length, dropped };
}

/** Appends a run log line and prunes old entries when the file exceeds `maxBytes`. */
export function appendRunLog(
  path: string,
  log: RunLog,
  opts: { now?: number; maxBytes?: number; retentionDays?: number } = {},
): boolean {
  appendFileSync(path, `${JSON.stringify(log)}\n`, { mode: 0o600 });
  const maxBytes = opts.maxBytes ?? RUN_LOG_MAX_BYTES;
  if (statSync(path).size > maxBytes) {
    pruneRunLog(path, opts.now ?? Date.now(), opts.retentionDays ?? RUN_LOG_RETENTION_DAYS);
    return true;
  }
  return false;
}

export function parseRunLogs(content: string): { logs: RunLog[]; malformed: number } {
  const logs: RunLog[] = [];
  let malformed = 0;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = parseLine(line);
    if (parsed) logs.push(parsed.log);
    else malformed++;
  }
  return { logs, malformed };
}

function failureTarget(entry: string): string {
  const colon = entry.indexOf(":");
  if (colon > 0) return entry.slice(0, colon).trim();
  const trimmed = entry.trim();
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed;
}

export function summarizeRuns(
  logs: readonly RunLog[],
  opts: { days?: number; now?: number } = {},
): RunStats {
  const days = opts.days ?? DEFAULT_STATS_DAYS;
  const now = opts.now ?? Date.now();
  const cutoff = now - days * DAY_MS;

  const runs = { total: 0, notified: 0, noop: 0, failed: 0, newSignals: 0 };
  const sourceMap = new Map<string, { signals: number; runs: number }>();
  const researchMs: number[] = [];
  let researchErrors = 0;
  let researchUsd = 0;
  const followups = {
    opened: 0,
    closed: 0,
    closedByReason: {} as Record<string, number>,
    reminded: 0,
    snoozed: 0,
  };
  const failureMap = new Map<string, number>();

  for (const l of logs) {
    const ts = Date.parse(l.at);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    runs.total++;
    runs.newSignals += l.new ?? 0;

    if (l.exit === 0) runs.notified++;
    else if (l.exit === 78) runs.noop++;
    else if (l.exit !== undefined) runs.failed++;
    else if (l.failures?.length) runs.failed++;
    else if (l.notified) runs.notified++;
    else runs.noop++;

    for (const [source, count] of Object.entries(l.sources ?? {})) {
      const cur = sourceMap.get(source) ?? { signals: 0, runs: 0 };
      cur.signals += count;
      cur.runs += 1;
      sourceMap.set(source, cur);
    }

    for (const r of l.research ?? []) {
      researchMs.push(r.ms);
      if (r.error) researchErrors++;
      researchUsd += r.usd ?? 0;
    }

    for (const entry of l.followups ?? []) {
      if (entry.startsWith("opened ")) followups.opened++;
      else if (entry.startsWith("reminded ")) followups.reminded++;
      else if (entry.startsWith("snoozed ")) followups.snoozed++;
      else {
        const closed = /^closed \S+ \(([^)]+)\):/.exec(entry);
        if (closed) {
          followups.closed++;
          const reason = closed[1]!;
          followups.closedByReason[reason] = (followups.closedByReason[reason] ?? 0) + 1;
        }
      }
    }

    for (const f of l.failures ?? []) {
      const target = failureTarget(f);
      if (target) failureMap.set(target, (failureMap.get(target) ?? 0) + 1);
    }
  }

  const sources = [...sourceMap.entries()]
    .map(([source, v]) => ({ source, ...v }))
    .sort((a, b) => b.signals - a.signals || b.runs - a.runs || a.source.localeCompare(b.source));

  researchMs.sort((a, b) => a - b);
  const calls = researchMs.length;
  const avgMs = calls ? Math.round(researchMs.reduce((s, n) => s + n, 0) / calls) : 0;
  const p95Ms = calls ? researchMs[Math.min(calls - 1, Math.ceil(calls * 0.95) - 1)]! : 0;

  const failures = [...failureMap.entries()]
    .map(([target, count]) => ({ target, count }))
    .sort((a, b) => b.count - a.count || a.target.localeCompare(b.target));

  return {
    days,
    runs,
    sources,
    research: { calls, errors: researchErrors, usd: researchUsd, avgMs, p95Ms },
    followups,
    failures,
  };
}

export function formatStats(stats: RunStats): string {
  if (stats.runs.total === 0) return `No runs in the last ${stats.days}d.`;

  const lines: string[] = [];
  const { total, notified, noop, failed, newSignals } = stats.runs;
  lines.push(
    `Runs (last ${stats.days}d): ${total} total · ${notified} notified · ${noop} noop · ${failed} failed · ${newSignals} new signals`,
  );

  if (stats.sources.length) {
    lines.push("", "Sources:");
    const width = Math.max(...stats.sources.map((s) => s.source.length));
    for (const s of stats.sources) {
      lines.push(`  ${s.source.padEnd(width)}  ${s.signals} signals (${s.runs} runs)`);
    }
  }

  const { calls, errors, usd, avgMs, p95Ms } = stats.research;
  lines.push(
    "",
    calls
      ? `Research: ${calls} calls · ${errors} ${errors === 1 ? "error" : "errors"} · $${usd.toFixed(2)} · avg ${avgMs}ms · p95 ${p95Ms}ms`
      : "Research: 0 calls",
  );

  const { opened, closed, closedByReason, reminded, snoozed } = stats.followups;
  if (opened || closed || reminded || snoozed) {
    const reasons = Object.entries(closedByReason)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([r, n]) => `${r}: ${n}`)
      .join(", ");
    const parts = [
      `${opened} opened`,
      reasons ? `${closed} closed (${reasons})` : `${closed} closed`,
      `${reminded} reminded`,
      ...(snoozed ? [`${snoozed} snoozed`] : []),
    ];
    lines.push("", `Follow-ups: ${parts.join(" · ")}`);
  } else {
    lines.push("", "Follow-ups: none");
  }

  if (stats.failures.length) {
    lines.push("", "Top failures:");
    const top = stats.failures.slice(0, 10);
    const width = Math.max(...top.map((f) => f.target.length));
    for (const f of top) {
      lines.push(`  ${f.target.padEnd(width)}  ${f.count}`);
    }
  } else {
    lines.push("", "Top failures: none");
  }

  return lines.join("\n");
}

export function parseArgs(argv: string[]): { days: number; json: boolean } | { error: string } {
  let days = DEFAULT_STATS_DAYS;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    let raw: string | undefined;
    if (arg === "--days") raw = argv[++i];
    else if (arg.startsWith("--days=")) raw = arg.slice("--days=".length);
    else return { error: "usage: task stats [-- --days N] [--json]" };

    if (!raw || !/^\d+$/.test(raw)) {
      return { error: `invalid --days value: ${raw ?? "(missing)"}` };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { error: `invalid --days value: ${raw}` };
    }
    days = parsed;
  }
  return { days, json };
}

export function cli(
  argv: string[],
  root = resolve(import.meta.dir, "../.."),
  now = Date.now(),
): number {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    console.error(parsed.error);
    return 2;
  }
  const path = join(root, ".state", "runs.jsonl");
  if (!existsSync(path)) {
    if (parsed.json) {
      console.log(JSON.stringify(summarizeRuns([], { days: parsed.days, now }), null, 2));
    } else {
      console.log("No run log found at .state/runs.jsonl.");
    }
    return 0;
  }
  const content = readFileSync(path, "utf8");
  if (!content.trim()) {
    if (parsed.json) {
      console.log(JSON.stringify(summarizeRuns([], { days: parsed.days, now }), null, 2));
    } else {
      console.log("No runs recorded in .state/runs.jsonl.");
    }
    return 0;
  }
  const { logs } = parseRunLogs(content);
  const stats = summarizeRuns(logs, { days: parsed.days, now });
  if (parsed.json) console.log(JSON.stringify(stats, null, 2));
  else console.log(formatStats(stats));
  return 0;
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
