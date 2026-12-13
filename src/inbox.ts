/**
 * Local triage inbox digest and skipped-signal audit persisted to `.state/inbox.json`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Item, itemKey, type Run } from "./actions";
import { PRIORITIES, type Priority, rank } from "./config";
import { clip } from "./llm";
import type { ResearchBrief } from "./research";
import { type Signal, writeState } from "./signal";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export const INBOX_RETENTION_DAYS = 7;
export const INBOX_MAX_ITEMS = 200;
export const INBOX_MAX_SKIPPED = 300;
export const INBOX_TEXT_MAX_CHARS = 500;
export const DEFAULT_INBOX_DAYS = 2;

export type InboxSignal = {
  key: string;
  kind: string;
  source: string;
  channel: string;
  ts: string;
  thread?: string;
  author: string;
  time: string;
  to?: string;
  url?: string;
  text?: string;
};

export type InboxItem = {
  key: string;
  at: string;
  priority: Priority;
  category: string;
  reason: string;
  notified: boolean;
  repeat?: true;
  actions: string[];
  research?: ResearchBrief;
  signals: InboxSignal[];
};

export type SkippedReason = "backlog_capped" | "dropped_by_llm" | "below_threshold";

export type SkippedSignal = {
  at: string;
  key: string;
  kind: string;
  source: string;
  channel: string;
  ts: string;
  thread?: string;
  author: string;
  time: string;
  to?: string;
  url?: string;
  priority?: Priority;
  category?: string;
  reason: SkippedReason;
};

export type Inbox = {
  items: InboxItem[];
  skipped: SkippedSignal[];
};

export type RecordInboxInput = {
  now: number;
  items: readonly Item[];
  fresh: readonly Signal[];
  dropped?: readonly Signal[];
  notifiedItems?: ReadonlySet<Item>;
  repeatItems?: ReadonlySet<Item>;
  runs?: readonly Pick<Run, "name" | "item">[];
  minPriority: Priority;
  researchBriefs?: ReadonlyMap<string, ResearchBrief>;
  retentionDays?: number;
  maxItems?: number;
  maxSkipped?: number;
};

export type InboxQuery = {
  days?: number;
  now?: number;
  minPriority?: Priority;
  source?: string;
  category?: string;
  query?: string;
  notifiedOnly?: boolean;
  includeSkipped?: boolean;
  skippedOnly?: boolean;
  limit?: number;
};

export type InboxQueryResult = {
  items: InboxItem[];
  skipped: SkippedSignal[];
};

export const inboxPath = (root: string): string => join(root, ".state", "inbox.json");

export function readInbox(path: string): Inbox {
  if (!existsSync(path)) return { items: [], skipped: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Inbox>;
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      skipped: Array.isArray(raw.skipped) ? raw.skipped : [],
    };
  } catch {
    return { items: [], skipped: [] };
  }
}

export function writeInbox(path: string, inbox: Inbox): void {
  writeState(path, inbox);
}

function normalizePreview(text: string, maxChars = INBOX_TEXT_MAX_CHARS): string | undefined {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned ? clip(cleaned, maxChars) : undefined;
}

export function toInboxSignal(s: Signal): InboxSignal {
  const text = normalizePreview(s.text);
  return {
    key: s.key,
    kind: s.kind,
    source: s.source,
    channel: s.channel,
    ts: s.ts,
    ...(s.thread ? { thread: s.thread } : {}),
    author: s.author,
    time: s.time,
    ...(s.to ? { to: s.to } : {}),
    ...(s.url ? { url: s.url } : {}),
    ...(text ? { text } : {}),
  };
}

function toSkippedSignal(
  s: Signal,
  at: string,
  reason: SkippedReason,
  priority?: Priority,
  category?: string,
): SkippedSignal {
  return {
    at,
    key: s.key,
    kind: s.kind,
    source: s.source,
    channel: s.channel,
    ts: s.ts,
    ...(s.thread ? { thread: s.thread } : {}),
    author: s.author,
    time: s.time,
    ...(s.to ? { to: s.to } : {}),
    ...(s.url ? { url: s.url } : {}),
    ...(priority ? { priority } : {}),
    ...(category ? { category } : {}),
    reason,
  };
}

function mergeSignals(
  existing: readonly InboxSignal[],
  incoming: readonly InboxSignal[],
): InboxSignal[] {
  const merged = new Map<string, InboxSignal>();
  for (const s of existing) merged.set(s.key, s);
  for (const s of incoming) merged.set(s.key, s);
  return [...merged.values()];
}

function sortNewestFirst<T extends { at: string; key: string }>(entries: T[]): T[] {
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key));
}

/**
 * Records triaged items and skipped-signal audit entries into the rolling inbox state,
 * deduplicating/updating repeated keys and enforcing age and max-entry retention caps.
 */
export function recordInbox(prev: Inbox, input: RecordInboxInput): Inbox {
  const at = new Date(input.now).toISOString();
  const retentionDays = input.retentionDays ?? INBOX_RETENTION_DAYS;
  const maxItems = input.maxItems ?? INBOX_MAX_ITEMS;
  const maxSkipped = input.maxSkipped ?? INBOX_MAX_SKIPPED;
  const cutoff = input.now - retentionDays * DAY_MS;

  const itemMap = new Map<string, InboxItem>();
  for (const item of prev.items) itemMap.set(item.key, item);

  const skippedMap = new Map<string, SkippedSignal>();
  for (const entry of prev.skipped) skippedMap.set(entry.key, entry);

  const claimedSignalKeys = new Set<string>();
  const promotedSignalKeys = new Set<string>();
  const belowThreshold: SkippedSignal[] = [];

  for (const item of input.items) {
    const key = itemKey(item);
    const notified = Boolean(input.notifiedItems?.has(item));
    const isRepeat = Boolean(input.repeatItems?.has(item));
    const actions = [
      ...new Set((input.runs ?? []).filter((r) => r.item === item).map((r) => r.name)),
    ];
    const research =
      input.researchBriefs?.get(key) ??
      item.signals.map((s) => input.researchBriefs?.get(s.key)).find((b) => b !== undefined);
    const signals = item.signals.map(toInboxSignal);

    for (const s of item.signals) claimedSignalKeys.add(s.key);

    const isBelowThreshold = !notified && rank(item.priority) < rank(input.minPriority);
    if (isBelowThreshold) {
      for (const s of item.signals) {
        belowThreshold.push(
          toSkippedSignal(s, at, "below_threshold", item.priority, item.category),
        );
      }
    } else {
      for (const s of item.signals) promotedSignalKeys.add(s.key);
    }

    const existing = itemMap.get(key);
    if (existing) {
      const priority =
        existing.notified && rank(existing.priority) > rank(item.priority)
          ? existing.priority
          : item.priority;
      const mergedResearch = research ?? existing.research;
      const next: InboxItem = {
        key,
        at,
        priority,
        category: item.category,
        reason: item.reason,
        notified: existing.notified || notified,
        ...(isRepeat && !notified ? { repeat: true as const } : {}),
        actions: [...new Set([...existing.actions, ...actions])],
        ...(mergedResearch ? { research: mergedResearch } : {}),
        signals: mergeSignals(existing.signals, signals),
      };
      itemMap.set(key, next);
    } else {
      const next: InboxItem = {
        key,
        at,
        priority: item.priority,
        category: item.category,
        reason: item.reason,
        notified,
        ...(isRepeat && !notified ? { repeat: true as const } : {}),
        actions,
        ...(research ? { research } : {}),
        signals,
      };
      itemMap.set(key, next);
    }
  }

  for (const key of promotedSignalKeys) skippedMap.delete(key);

  for (const s of input.dropped ?? []) {
    skippedMap.set(s.key, toSkippedSignal(s, at, "backlog_capped"));
  }
  for (const s of input.fresh) {
    if (!claimedSignalKeys.has(s.key)) {
      skippedMap.set(s.key, toSkippedSignal(s, at, "dropped_by_llm"));
    }
  }
  for (const entry of belowThreshold) {
    skippedMap.set(entry.key, entry);
  }

  const items = sortNewestFirst(
    [...itemMap.values()].filter((item) => {
      const ts = Date.parse(item.at);
      return Number.isFinite(ts) && ts >= cutoff;
    }),
  ).slice(0, maxItems);

  const skipped = sortNewestFirst(
    [...skippedMap.values()].filter((entry) => {
      const ts = Date.parse(entry.at);
      return Number.isFinite(ts) && ts >= cutoff;
    }),
  ).slice(0, maxSkipped);

  return { items, skipped };
}

function sourceMatches(s: { kind: string; source: string }, filter: string): boolean {
  const target = filter.toLowerCase();
  if (target.includes("/")) return `${s.kind}/${s.source}`.toLowerCase() === target;
  return s.kind.toLowerCase() === target || s.source.toLowerCase() === target;
}

function itemMatchesQuery(item: InboxItem, needle: string): boolean {
  if (item.reason.toLowerCase().includes(needle)) return true;
  if (item.research?.findings.toLowerCase().includes(needle)) return true;
  if (item.research?.next_action.toLowerCase().includes(needle)) return true;
  return item.signals.some(
    (s) =>
      s.channel.toLowerCase().includes(needle) ||
      s.author.toLowerCase().includes(needle) ||
      (s.text?.toLowerCase().includes(needle) ?? false),
  );
}

function skippedMatchesQuery(entry: SkippedSignal, needle: string): boolean {
  return (
    entry.channel.toLowerCase().includes(needle) ||
    entry.author.toLowerCase().includes(needle) ||
    entry.reason.toLowerCase().includes(needle) ||
    entry.key.toLowerCase().includes(needle)
  );
}

/**
 * Filters inbox items and skipped-signal audit records. Shared by `task inbox` and downstream
 * tools such as the `watch` MCP server.
 */
export function queryInbox(inbox: Inbox, filters: InboxQuery = {}): InboxQueryResult {
  const now = filters.now ?? Date.now();
  const cutoff = filters.days !== undefined ? now - filters.days * DAY_MS : undefined;
  const needle = filters.query?.trim().toLowerCase() || undefined;
  const category = filters.category?.trim().toLowerCase() || undefined;
  const source = filters.source?.trim() || undefined;

  const withinWindow = (at: string): boolean => {
    if (cutoff === undefined) return true;
    const ts = Date.parse(at);
    return Number.isFinite(ts) && ts >= cutoff;
  };

  let items: InboxItem[] = [];
  if (!filters.skippedOnly) {
    items = sortNewestFirst(
      inbox.items.filter((item) => {
        if (!withinWindow(item.at)) return false;
        if (filters.minPriority && rank(item.priority) < rank(filters.minPriority)) return false;
        if (filters.notifiedOnly && !item.notified) return false;
        if (category && item.category.toLowerCase() !== category) return false;
        if (source && !item.signals.some((s) => sourceMatches(s, source))) return false;
        if (needle && !itemMatchesQuery(item, needle)) return false;
        return true;
      }),
    );
    if (filters.limit !== undefined && filters.limit >= 0) items = items.slice(0, filters.limit);
  }

  let skipped: SkippedSignal[] = [];
  if ((filters.includeSkipped || filters.skippedOnly) && !filters.notifiedOnly) {
    skipped = sortNewestFirst(
      inbox.skipped.filter((entry) => {
        if (!withinWindow(entry.at)) return false;
        if (
          filters.minPriority &&
          (!entry.priority || rank(entry.priority) < rank(filters.minPriority))
        ) {
          return false;
        }
        if (category && entry.category?.toLowerCase() !== category) return false;
        if (source && !sourceMatches(entry, source)) return false;
        if (needle && !skippedMatchesQuery(entry, needle)) return false;
        return true;
      }),
    );
    if (filters.limit !== undefined && filters.limit >= 0) {
      skipped = skipped.slice(0, filters.limit);
    }
  }

  return { items, skipped };
}

function formatAge(at: string, now: number): string {
  const diff = Math.max(0, now - Date.parse(at));
  if (!Number.isFinite(diff)) return "?";
  if (diff < MINUTE_MS) return "<1m ago";
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h ago`;
  return `${Math.floor(diff / DAY_MS)}d ago`;
}

function itemUrls(item: InboxItem): string[] {
  const urls: string[] = [];
  for (const s of item.signals) {
    if (s.url && !urls.includes(s.url)) urls.push(s.url);
  }
  for (const link of item.research?.links ?? []) {
    if (link && !urls.includes(link)) urls.push(link);
  }
  return urls;
}

function formatItem(item: InboxItem, now: number): string {
  const sources = [...new Set(item.signals.map((s) => `${s.kind}/${s.source} ${s.channel}`))];
  const authors = [...new Set(item.signals.map((s) => s.author))];
  const meta = [
    `[${item.priority}] ${item.category}`,
    formatAge(item.at, now),
    ...(item.notified ? ["notified"] : []),
    ...(item.repeat ? ["repeat"] : []),
    ...(sources.length ? [sources.join(", ")] : []),
    ...(authors.length ? [authors.join(", ")] : []),
  ];
  const lines = [meta.join(" · "), `  ${item.reason}`];
  if (item.research) {
    const brief = item.research.next_action
      ? `${item.research.findings} — next: ${item.research.next_action}`
      : item.research.findings;
    lines.push(`  research: ${brief}`);
  }
  if (item.actions.length) {
    lines.push(`  actions: ${item.actions.join(", ")}`);
  }
  for (const url of itemUrls(item)) {
    lines.push(`  ${url}`);
  }
  return lines.join("\n");
}

function formatSkipped(entry: SkippedSignal, now: number): string {
  const detail = [entry.priority, entry.category].filter(Boolean).join(" ");
  const meta = [
    `[${entry.reason}]${detail ? ` ${detail}` : ""}`,
    formatAge(entry.at, now),
    `${entry.kind}/${entry.source} ${entry.channel}`,
    entry.author,
  ];
  const lines = [meta.join(" · ")];
  if (entry.url) lines.push(`  ${entry.url}`);
  return lines.join("\n");
}

export function formatInbox(
  result: InboxQueryResult,
  opts: { days?: number; now?: number; skippedOnly?: boolean; includeSkipped?: boolean } = {},
): string {
  const now = opts.now ?? Date.now();
  const days = opts.days ?? DEFAULT_INBOX_DAYS;

  if (result.items.length === 0 && result.skipped.length === 0) {
    if (opts.skippedOnly) return `No skipped signals in the last ${days}d.`;
    return `No inbox items in the last ${days}d.`;
  }

  const sections: string[] = [];
  if (result.items.length > 0) {
    sections.push(result.items.map((item) => formatItem(item, now)).join("\n\n"));
  }
  if (result.skipped.length > 0) {
    const body = result.skipped.map((entry) => formatSkipped(entry, now)).join("\n");
    sections.push(opts.includeSkipped && !opts.skippedOnly ? `Skipped:\n${body}` : body);
  }
  return sections.join("\n\n");
}

export type ParsedInboxArgs = {
  days: number;
  minPriority?: Priority;
  source?: string;
  category?: string;
  query?: string;
  limit?: number;
  notifiedOnly: boolean;
  skippedOnly: boolean;
  includeSkipped: boolean;
  json: boolean;
};

const USAGE =
  "usage: task inbox [-- --days N] [--priority P] [--source kind/name] [--category cat] [--query text] [--limit N] [--notified] [--skipped] [--all] [--json]";

export function parseArgs(argv: string[]): ParsedInboxArgs | { error: string } {
  const parsed: ParsedInboxArgs = {
    days: DEFAULT_INBOX_DAYS,
    notifiedOnly: false,
    skippedOnly: false,
    includeSkipped: false,
    json: false,
  };

  const readValue = (arg: string, i: number): { value?: string; next: number } => {
    const eq = arg.indexOf("=");
    if (eq >= 0) return { value: arg.slice(eq + 1), next: i };
    return { value: argv[i + 1], next: i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--notified") {
      parsed.notifiedOnly = true;
    } else if (arg === "--skipped") {
      parsed.skippedOnly = true;
    } else if (arg === "--all") {
      parsed.includeSkipped = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--days" || arg.startsWith("--days=")) {
      const { value, next } = readValue(arg, i);
      i = next;
      const n = value && /^\d+$/.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        return { error: `invalid --days value: ${value ?? "(missing)"}` };
      }
      parsed.days = n;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const { value, next } = readValue(arg, i);
      i = next;
      const n = value && /^\d+$/.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        return { error: `invalid --limit value: ${value ?? "(missing)"}` };
      }
      parsed.limit = n;
    } else if (arg === "--priority" || arg.startsWith("--priority=")) {
      const { value, next } = readValue(arg, i);
      i = next;
      if (!value || !PRIORITIES.includes(value as Priority)) {
        return { error: `invalid --priority value: ${value ?? "(missing)"}` };
      }
      parsed.minPriority = value as Priority;
    } else if (arg === "--source" || arg.startsWith("--source=")) {
      const { value, next } = readValue(arg, i);
      i = next;
      if (!value?.trim()) return { error: "invalid --source value: (missing)" };
      parsed.source = value.trim();
    } else if (arg === "--category" || arg.startsWith("--category=")) {
      const { value, next } = readValue(arg, i);
      i = next;
      if (!value?.trim()) return { error: "invalid --category value: (missing)" };
      parsed.category = value.trim();
    } else if (arg === "--query" || arg.startsWith("--query=")) {
      const { value, next } = readValue(arg, i);
      i = next;
      if (!value?.trim()) return { error: "invalid --query value: (missing)" };
      parsed.query = value.trim();
    } else {
      return { error: USAGE };
    }
  }

  if (parsed.includeSkipped) parsed.skippedOnly = false;
  return parsed;
}

export function cli(
  argv: string[],
  root = resolve(import.meta.dir, ".."),
  now = Date.now(),
): number {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    console.error(parsed.error);
    return 2;
  }
  const path = inboxPath(root);
  if (!existsSync(path)) {
    if (parsed.json) console.log(JSON.stringify({ items: [], skipped: [] }, null, 2));
    else console.log("No inbox found at .state/inbox.json.");
    return 0;
  }
  const inbox = readInbox(path);
  const result = queryInbox(inbox, {
    days: parsed.days,
    now,
    ...(parsed.minPriority ? { minPriority: parsed.minPriority } : {}),
    ...(parsed.source ? { source: parsed.source } : {}),
    ...(parsed.category ? { category: parsed.category } : {}),
    ...(parsed.query ? { query: parsed.query } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    notifiedOnly: parsed.notifiedOnly,
    includeSkipped: parsed.includeSkipped,
    skippedOnly: parsed.skippedOnly,
  });
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      formatInbox(result, {
        days: parsed.days,
        now,
        skippedOnly: parsed.skippedOnly,
        includeSkipped: parsed.includeSkipped,
      }),
    );
  }
  return 0;
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
