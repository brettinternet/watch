import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Priority } from "./config";
import type { HttpCache } from "./http";

/** One message or event from a source. `ts` orders signals within a channel. */
export type Signal = {
  key: string;
  source: string;
  kind: string;
  channel: string;
  /** Decimal timestamp, e.g. a Slack message ts like "1700000000.000100". */
  ts: string;
  time: string;
  author: string;
  /** Author's email when the source exposes it; matches `vips`. */
  email?: string;
  /** Author's job title from their profile, which they set themselves. */
  authorTitle?: string;
  text: string;
  thread?: string;
  /** Cursor stream within the source when it differs from `channel`. */
  stream?: string;
  /** Link to open the signal at its source. */
  url?: string;
  /** Who a message is for, when the source can tell, e.g. Slack's "dm", "me", or "others". */
  to?: string;
  /** Posted by an app or bot, when the source can tell. */
  bot?: true;
  /** Posted by me, as in a thread looked up for context. */
  fromMe?: true;
  /** Minimum priority from `vips` or `priority_channels`, set after collection. */
  floor?: Priority;
};

/** The configured source a signal came from, as kind/name, e.g. slack/acme. */
export const sourceId = (s: Signal) => `${s.kind}/${s.source}`;

/** kind/name source → stream (channel by default) → highest ts already handled. */
export type Cursors = Record<string, Record<string, string>>;

/** Shared context passed to every source collector. `since` is an ISO lower bound for fetches. */
export type CollectCtx = {
  stateDir: string;
  env: Record<string, string | undefined>;
  since: string;
  /** Lowercased VIP emails, which skip a source's exclusions. */
  vips: Set<string>;
  /** Shared conditional-GET ETag/Last-Modified cache persisted by main. */
  httpCache?: HttpCache;
};

/** Compares decimal timestamps exactly; Number() would lose Slack's microsecond digits. */
export function compareTs(a: string, b: string): number {
  const [ai = "0", af = ""] = a.split(".");
  const [bi = "0", bf = ""] = b.split(".");
  if (ai.length !== bi.length) return ai.length - bi.length;
  if (ai !== bi) return ai < bi ? -1 : 1;
  const width = Math.max(af.length, bf.length);
  const [x, y] = [af.padEnd(width, "0"), bf.padEnd(width, "0")];
  return x === y ? 0 : x < y ? -1 : 1;
}

/** kind/name source → its own lower bound, when it reaches back further than the run's. */
export type Windows = Record<string, string>;

/** kind/name source → ISO time of its last handled collection. */
export type Collected = Record<string, string>;

/** Per source, the later of two collection times. */
export function laterCollected(a: Collected, b: Collected): Collected {
  const next = { ...a };
  for (const [id, at] of Object.entries(b)) if (!next[id] || at > next[id]) next[id] = at;
  return next;
}

export const MAX_CATCHUP_MS = 14 * 86_400_000;

export type SourceWindowInput = { id: string; schedule?: string };

const parseIso = (s: string | undefined): number | undefined => {
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
};

/**
 * Computes per-source lookback windows, skipped scheduled sources, and retention bounds from
 * per-source collection timestamps. Each source tracks its own work-hours timestamp so one
 * persistently failing source never freezes `from` or blocks cursor pruning for healthy sources.
 */
export function sourceWindows(opts: {
  sources: readonly SourceWindowInput[];
  workCollected: Collected;
  afterHoursCollected?: Collected;
  afterHours: boolean;
  from: number;
  now: number;
  lastWorkFallback?: number;
  maxCatchup?: number;
  isDue?: (schedule: string, last: number | undefined, now: number) => boolean;
}): { windows: Windows; skipped: Set<string>; retentionBounds: number[] } {
  const maxCatchup = Math.max(opts.now - opts.from, opts.maxCatchup ?? MAX_CATCHUP_MS);
  const floor = opts.now - maxCatchup;
  const clamp = (t: number) => Math.max(t, floor);
  const lastCollected =
    opts.afterHours && opts.afterHoursCollected
      ? laterCollected(opts.workCollected, opts.afterHoursCollected)
      : opts.workCollected;
  const fallback =
    opts.lastWorkFallback !== undefined && Number.isFinite(opts.lastWorkFallback)
      ? opts.lastWorkFallback
      : undefined;

  const windows: Windows = {};
  const skipped = new Set<string>();
  const retentionBounds: number[] = [];

  for (const { id, schedule } of opts.sources) {
    const workLast = parseIso(opts.workCollected[id]) ?? (schedule ? undefined : fallback);
    if (workLast !== undefined) {
      const boundedWork = clamp(workLast);
      retentionBounds.push(boundedWork);
      if (!opts.afterHours && boundedWork < opts.from)
        windows[id] = String(Math.floor(boundedWork / 1000));
    }
    if (schedule) {
      const last = parseIso(lastCollected[id]);
      if (last !== undefined) {
        const bounded = clamp(last);
        retentionBounds.push(bounded);
        if (opts.afterHours && bounded < opts.from)
          windows[id] = String(Math.floor(bounded / 1000));
      }
      if (opts.isDue && !opts.isDue(schedule, last, opts.now)) skipped.add(id);
    }
  }

  return { windows, skipped, retentionBounds };
}

/** Updates per-source collection timestamps for sources that succeeded this run. */
export function nextCollected(opts: {
  sources: readonly SourceWindowInput[];
  previous: Collected;
  ran: ReadonlySet<string>;
  afterHours: boolean;
  now: number;
  lastWorkFallback?: number;
}): Collected {
  const atNow = new Date(opts.now).toISOString();
  const fallback =
    opts.lastWorkFallback !== undefined && Number.isFinite(opts.lastWorkFallback)
      ? new Date(opts.lastWorkFallback).toISOString()
      : undefined;
  const next: Collected = {};
  for (const { id, schedule } of opts.sources) {
    if (opts.afterHours && !schedule) continue;
    const at = opts.ran.has(id)
      ? atNow
      : (opts.previous[id] ?? (!opts.afterHours && !schedule ? fallback : undefined));
    if (at) next[id] = at;
  }
  return next;
}

/** Signals not yet handled and no older than `minTs`, or their source's window. */
export function unseen(
  signals: Signal[],
  cursors: Cursors,
  minTs: string,
  windows: Windows = {},
): Signal[] {
  return signals.filter((s) => {
    const cursor = cursors[sourceId(s)]?.[s.stream ?? s.channel];
    const min = windows[sourceId(s)] ?? minTs;
    return compareTs(s.ts, min) >= 0 && (cursor === undefined || compareTs(s.ts, cursor) > 0);
  });
}

export function advance(cursors: Cursors, signals: Signal[]): Cursors {
  const next: Cursors = structuredClone(cursors);
  for (const s of signals) {
    const channels = (next[sourceId(s)] ??= {});
    const stream = s.stream ?? s.channel;
    const cursor = channels[stream];
    if (cursor === undefined || compareTs(s.ts, cursor) > 0) channels[stream] = s.ts;
  }
  return next;
}

/**
 * Drops cursors older than `minTs` or their source's window: `unseen` already skips anything
 * that old, and per-item streams (stories, traffic events) would otherwise grow the file forever.
 */
export function prune(cursors: Cursors, minTs: string, windows: Windows = {}): Cursors {
  const next: Cursors = {};
  for (const [source, streams] of Object.entries(cursors)) {
    const min = windows[source] ?? minTs;
    const kept = Object.entries(streams).filter(([, ts]) => compareTs(ts, min) >= 0);
    if (kept.length) next[source] = Object.fromEntries(kept);
  }
  return next;
}

/** Per stream, the later of two cursors. */
export function latest(a: Cursors, b: Cursors): Cursors {
  const next: Cursors = structuredClone(a);
  for (const [source, streams] of Object.entries(b)) {
    const channels = (next[source] ??= {});
    for (const [stream, ts] of Object.entries(streams)) {
      const cursor = channels[stream];
      if (cursor === undefined || compareTs(ts, cursor) > 0) channels[stream] = ts;
    }
  }
  return next;
}

export function readState<T extends object>(path: string): T {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : ({} as T);
}

export function writeState(path: string, state: object): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** kind/name source → consecutive collection failures. */
export type SourceFailures = Record<string, number>;

/** Public/ambient source kinds where a single isolated run failure warns instead of paging. */
export const NON_CRITICAL_KINDS: ReadonlySet<string> = new Set([
  "usps",
  "weather",
  "traffic",
  "earthquake",
  "airquality",
  "dependabot",
  "kev",
  "hackernews",
  "feed",
]);

/**
 * Updates consecutive per-source failure streaks and partitions this run's source failures into
 * `hard` (exit 1 → page `on_failure`) and `transient` (log warning only).
 *
 * Policy: an isolated first failure (`streak === 1`) on a single non-critical source is tolerated
 * so transient upstream blips do not page. Critical sources (slack, github, linear, jira, mail),
 * simultaneous failures across multiple sources, and consecutive failures (`streak >= 2`) always
 * escalate as hard failures.
 */
export function updateSourceFailures(opts: {
  previous: SourceFailures;
  ran: ReadonlySet<string>;
  failed: ReadonlyMap<string, string>;
  skipped: ReadonlySet<string>;
}): { next: SourceFailures; hard: string[]; transient: string[] } {
  const next: SourceFailures = {};
  for (const [id, count] of Object.entries(opts.previous)) {
    if (opts.skipped.has(id) && count > 0) next[id] = count;
  }
  const hard: string[] = [];
  const transient: string[] = [];
  const singleFailure = opts.failed.size === 1;
  for (const [id, detail] of opts.failed) {
    const count = (opts.previous[id] ?? 0) + 1;
    next[id] = count;
    const kind = id.split("/")[0] ?? "";
    const msg = `source ${id}: ${detail}`;
    if (singleFailure && NON_CRITICAL_KINDS.has(kind) && count < 2) {
      transient.push(`${msg} (transient 1/2)`);
    } else {
      hard.push(msg);
    }
  }
  return { next, hard, transient };
}
