import type { Item } from "./actions";
import { type Config, type Priority, rank } from "./config";
import { clip, joinSummary, type Triage } from "./llm";
import type { Signal } from "./signal";

const higher = (a: Priority, b: Priority | undefined) => (b && rank(b) > rank(a) ? b : a);

/**
 * The minimum priority `vips` and `priority_channels` set for a signal, if any. A VIP's floor
 * skips Slack messages addressed to no one or to others, e.g. thanking someone else in a channel.
 */
export function floorOf(cfg: Config, s: Signal): Priority | undefined {
  const forOthers = s.kind === "slack" && (!s.to || s.to === "others");
  const vip = s.email && !forOthers ? cfg.vips[s.email.toLowerCase()] : undefined;
  const channel =
    s.kind === "slack"
      ? cfg.sources.slack[s.source]?.priority_channels[s.channel.replace(/^#/, "")]
      : undefined;
  return vip ? higher(vip, channel) : channel;
}

/** A priority raised to the highest floor among `signals`. */
export const raised = (p: Priority, signals: Signal[]) =>
  signals.reduce((q, s) => higher(q, s.floor), p);

/** Signal key → the highest priority a notification carried it at, and when. */
export type Notified = Record<string, { priority: Priority; at: string }>;

/**
 * Whether every signal in an item already went out at its priority or higher. A status page
 * entry keeps its key as updates bump its time, so each update would otherwise notify again.
 */
export const repeat = (notified: Notified, i: Item) =>
  i.signals.every((s) => {
    const n = notified[s.key];
    return !!n && rank(n.priority) >= rank(i.priority);
  });

/**
 * Earliest timestamp `notified.json` must retain so neither the next work-hours catch-up nor any
 * scheduled source window can re-collect an already-notified item after its dedupe entry was
 * pruned.
 */
export function retentionFrom(
  from: number,
  lastWork?: number,
  windows: readonly (number | undefined)[] = [],
): number {
  let min = from;
  for (const t of [lastWork, ...windows]) {
    if (t !== undefined && Number.isFinite(t) && t < min) min = t;
  }
  return min;
}

/** Records the items a notification carried, dropping entries from before `from`. */
export function record(notified: Notified, items: Item[], now: number, from: number): Notified {
  const at = new Date(now).toISOString();
  const next = Object.fromEntries(
    Object.entries(notified).filter(([, n]) => Date.parse(n.at) >= from),
  );
  for (const i of items)
    for (const s of i.signals)
      next[s.key] = { priority: higher(i.priority, next[s.key]?.priority), at };
  return next;
}

export type Triaged = { title: string; summary: string; items: Item[] };

/** A summary line for an item, as "Name · #channel: reason". */
export const itemLine = (i: Item) =>
  `${i.signals.at(-1)!.author} · ${i.signals[0]!.channel}: ${i.reason}`;

const DIRECT_TO = new Set(["dm", "me", "my_thread", "after_me"]);

/** Category for a floored signal the LLM skipped: `request` when addressed to me, else `fyi`. */
function fallbackCategory(group: Signal[], categories?: readonly string[]): string {
  const direct = group.some((s) => s.to !== undefined && DIRECT_TO.has(s.to));
  const preferred = direct ? ["request", "fyi"] : ["fyi", "request"];
  if (!categories?.length) return preferred[0]!;
  return preferred.find((c) => categories.includes(c)) ?? categories[0]!;
}

/**
 * Items from the LLM's triage with priorities raised to their signals' floors. Floored signals
 * the LLM skipped become items, and those and raised items the summary leaves out by its rules
 * (none, or low beside normal and up) get a summary line, so a VIP or priority channel always
 * shows up.
 */
export function toItems(t: Triage, signals: Signal[], categories?: readonly string[]): Triaged {
  const claimed = new Set<Signal>();
  const llm = t.items.flatMap((i) => {
    const matched = i.ids.flatMap((id) => signals[Number(id.slice(1)) - 1] ?? []);
    for (const s of matched) claimed.add(s);
    return matched.length
      ? [{ priority: i.priority, category: i.category, reason: i.reason, signals: matched }]
      : [];
  });
  const top = llm.reduce<Priority>((p, i) => higher(p, i.priority), "none");
  const summarized = (p: Priority) => p !== "none" && (p !== "low" || rank(top) < rank("normal"));

  const forced: Item[] = [];
  const items = llm.map((i) => {
    const item = { ...i, priority: raised(i.priority, i.signals) };
    if (item.priority !== i.priority && !summarized(i.priority)) forced.push(item);
    return item;
  });
  const skipped = new Map<string, Signal[]>();
  for (const s of signals) {
    if (!s.floor || claimed.has(s)) continue;
    const where = `${s.kind}/${s.source} ${s.channel}`;
    skipped.set(where, [...(skipped.get(where) ?? []), s]);
  }
  for (const group of skipped.values()) {
    const last = group.at(-1)!;
    const item = {
      priority: raised("none", group),
      category: fallbackCategory(group, categories),
      reason: clip(last.text.replace(/\s+/g, " "), 120),
      signals: group,
    };
    items.push(item);
    forced.push(item);
  }
  if (!forced.length) return { title: t.title, summary: t.summary, items };

  forced.sort((a, b) => rank(b.priority) - rank(a.priority));
  const lines = forced.map(itemLine);
  const rest = items.filter((i) => !forced.includes(i));
  const restTop = rest.reduce<Priority>((p, i) => higher(p, i.priority), "none");
  const llmLines =
    restTop === "none" ? [] : t.summary.split("\n").flatMap((l) => l.replace(/^• /, "") || []);
  return {
    // A forced item that outranks everything the LLM summarized takes over the headline.
    title: rank(forced[0]!.priority) > rank(restTop) ? clip(lines[0]!, 100) : t.title,
    summary: joinSummary([...lines, ...llmLines]),
    items,
  };
}
