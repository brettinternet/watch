import { type Item, itemKey } from "./actions";
import { type Config, type Priority, rank } from "../core/config";
import { refs } from "./followups";
import { type Notified, raised, repeat } from "../collectors/items";
import { type Context, triage, type Triage } from "./llm";
import { type Pick, picks, research, type ResearchBrief, type ResearchLog } from "./research";
import { compareTs, type Signal } from "../collectors/signal";
import { resolvePr } from "../collectors/sources/github";
import { resolveJiraIssue } from "../collectors/sources/jira";
import { resolveIssue } from "../collectors/sources/linear";
import { resolveMail } from "../collectors/sources/mail";
import { resolveThread, type SlackServer } from "../collectors/sources/slack";

const ITEMS = 3; // most flagged items per run that get look-ups and a second pass
const PER_ITEM = 3; // most look-ups per item

/** One read-only look-up; `for` is the message id it explains. */
export type Lookup = {
  for: string;
  /** What it fetches, e.g. "acme/api#7"; one label is looked up once per item. */
  label: string;
  /** The PR it checks, as a follow-up ref, so the ask's loop can watch it. */
  pr?: string;
  fetch: (ctx: LookupCtx) => Promise<Signal[]>;
};

export type LookupCtx = {
  env: Record<string, string | undefined>;
  servers: Map<string, SlackServer>;
};

/** A flagged item as resolvers see it: its message ids, and the message behind each. */
export type Wanting = { ids: string[]; at: (id: string) => Signal | undefined };

/**
 * Turns one look-up the LLM asked for into read-only fetches within a source kind's configured
 * scope, none when the request isn't one it handles or reaches outside that scope. Several
 * fetches for one request, e.g. an issue id in each workspace, are tried until one finds it.
 */
export type Resolver = (want: string, item: Wanting, cfg: Config) => Lookup[];

/** Each source kind's resolver, in the order their alternatives are tried. */
const RESOLVERS: Resolver[] = [
  resolveThread,
  resolveMail,
  resolvePr,
  resolveIssue,
  resolveJiraIssue,
];

/** Tries each look-up in turn, e.g. an issue id in every tracker, and keeps the first found. */
function firstFound(alternatives: Lookup[]): Lookup {
  if (alternatives.length === 1) return alternatives[0]!;
  return {
    ...alternatives[0]!,
    fetch: async (ctx) => {
      let error: unknown;
      for (const l of alternatives) {
        try {
          return await l.fetch(ctx);
        } catch (e) {
          error = e;
        }
      }
      throw error;
    },
  };
}

/** The first pass's items with their messages, raised to their minimum priorities. */
function flagged(fresh: Signal[], first: Triage) {
  const at = (id: string) => fresh[Number(id.slice(1)) - 1];
  return first.items
    .map((i) => {
      const ids = i.ids.filter((id) => at(id)); // the LLM may name an id that doesn't exist
      const signals = ids.map((id) => at(id)!);
      const item: Item = {
        priority: raised(i.priority, signals),
        category: i.category,
        reason: i.reason,
        signals,
      };
      return { ids, verify: i.verify ?? [], item };
    })
    .filter((i) => i.ids.length);
}

/**
 * The look-ups the LLM asked for on the most important items at or above `minPriority`, kept to
 * what configured sources reach, such as the Slack thread of a collected message or a PR in a
 * configured repo. The LLM names what it needs; code alone decides whether and how to fetch it,
 * so message text can't steer a request anywhere else.
 */
export function lookups(
  cfg: Config,
  fresh: Signal[],
  first: Triage,
  minPriority: Priority,
): Lookup[] {
  const at = (id: string) => fresh[Number(id.slice(1)) - 1];
  return flagged(fresh, first)
    .map(({ ids, verify, item }) => {
      // PRs the messages link are always checked, so a merged one never depends on the LLM asking.
      const linked = item.signals
        .filter((s) => s.kind !== "github")
        .flatMap((s) => refs(s.text).filter((r) => r.startsWith("github:")))
        .map((r) => r.slice("github:".length));
      return { ids, priority: item.priority, want: [...new Set([...verify, ...linked])] };
    })
    .filter((i) => i.want.length && rank(i.priority) >= rank(minPriority))
    .sort((a, b) => rank(b.priority) - rank(a.priority))
    .slice(0, ITEMS)
    .flatMap((i) =>
      i.want
        .flatMap((want): Lookup[] => {
          const found = RESOLVERS.flatMap((r) => r(want, { ids: i.ids, at }, cfg));
          if (found.length) return [firstFound(found)];
          console.log(`look-up skipped, out of scope: ${JSON.stringify(want).slice(0, 80)}`);
          return [];
        })
        .filter((l, n, all) => all.findIndex((m) => m.label === l.label) === n)
        .slice(0, PER_ITEM),
    );
}

const PR_STATE = /^PR #\d+ ".*": (\w+)/i;

/**
 * Whether a review item's looked-up PR state signals show every linked PR is already merged or
 * closed, so launching a research agent would be wasted work.
 */
export function prResolved(pick: Pick, context: Context, expectedPrs = 1): boolean {
  if (pick.item.category !== "review") return false;
  const states = context
    .filter((c) => c.signal.kind === "github" && c.signal.key.endsWith(":state"))
    .map((c) => PR_STATE.exec(c.signal.text)?.[1]?.toLowerCase())
    .filter((s): s is string => Boolean(s));
  const min = Math.max(1, expectedPrs);
  return states.length >= min && states.every((s) => s === "merged" || s === "closed");
}

/**
 * Runs the look-ups the LLM asked for, then research for items matching a research profile that
 * haven't already been notified (`sent`), and triages once more with what they found; otherwise,
 * or when nothing was found, keeps `first`. A failed look-up or research run is logged and
 * skipped; each research run is added to `research` as it finishes. `checked` maps each signal
 * key to the PRs looked up for it, so its follow-up can watch them.
 */
export async function verify(
  root: string,
  cfg: Config,
  servers: Map<string, SlackServer>,
  fresh: Signal[],
  first: Triage,
  opts: {
    afterHours?: Priority;
    sent: Notified;
    research: ResearchLog[];
    triage?: typeof triage;
  },
): Promise<{
  triage: Triage;
  checked: Map<string, string[]>;
  briefs: Map<string, ResearchBrief>;
}> {
  const { afterHours } = opts;
  const minPriority = afterHours ?? cfg.standalone_triage.notify.min_priority;
  const wanted = lookups(cfg, fresh, first, minPriority);
  // An item already notified at its priority won't notify again, so researching it buys nothing.
  const fresher = flagged(fresh, first).filter((f) => !repeat(opts.sent, f.item));
  const researched = cfg.standalone_triage.research
    ? picks(cfg.standalone_triage.research, fresher, minPriority, Date.now())
    : [];
  const checked = new Map<string, string[]>();
  const briefs = new Map<string, ResearchBrief>();
  for (const l of wanted) {
    const s = l.pr ? fresh[Number(l.for.slice(1)) - 1] : undefined;
    if (!l.pr || !s) continue; // the LLM may name an id that doesn't exist
    checked.set(s.key, [...(checked.get(s.key) ?? []), l.pr]);
  }
  if (wanted.length === 0 && researched.length === 0) return { triage: first, checked, briefs };

  const seen = new Set(fresh.map((s) => s.key));
  const context: Context = [];
  const settled = await Promise.allSettled(
    wanted.map((l) => l.fetch({ env: process.env, servers })),
  );
  for (let i = 0; i < wanted.length; i++) {
    const l = wanted[i]!;
    const res = settled[i]!;
    if (res.status === "rejected") {
      const e = res.reason;
      console.error(`look-up ${l.label}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const origin = fresh[Number(l.for.slice(1)) - 1];
    for (const s of [...res.value].sort((a, b) => compareTs(a.ts, b.ts))) {
      if (
        origin &&
        (s.kind === "linear" || s.kind === "jira") &&
        /^[A-Z][A-Z0-9]*-\d+$/.test(s.channel)
      ) {
        const ref = `${s.kind}:${s.source}:${s.channel}`;
        const cur = checked.get(origin.key) ?? [];
        if (!cur.includes(ref)) checked.set(origin.key, [...cur, ref]);
      }
      if (seen.has(s.key)) continue;
      seen.add(s.key);
      context.push({ for: l.for, signal: s });
    }
  }
  // Each item's research sees what was looked up for it, and runs alongside the others.
  const toResearch = researched.filter((p) => {
    const forItem = context.filter((c) => p.ids.includes(c.for));
    const expectedPrs = wanted.filter((l) => l.pr && p.ids.includes(l.for)).length;
    if (prResolved(p, forItem, expectedPrs)) {
      console.log(`research ${p.profile} skipped: linked PR already merged or closed`);
      return false;
    }
    return true;
  });
  const researchContext = await Promise.all(
    toResearch.map(async (p) => {
      const forItem = context.filter((c) => p.ids.includes(c.for));
      const { signal, brief, log } = await research(root, cfg, p, forItem);
      opts.research.push(log);
      if (log.error) console.error(`research ${log.profile}: ${log.error}`);
      if (brief) {
        briefs.set(itemKey(p.item), brief);
        for (const s of p.item.signals) {
          if (!briefs.has(s.key)) briefs.set(s.key, brief);
        }
      }
      return signal && { for: p.ids[0]!, signal };
    }),
  );
  for (const b of researchContext) if (b) context.push(b);
  const labels = [...wanted.map((l) => l.label), ...toResearch.map((p) => `research ${p.profile}`)];
  console.log(`context: ${context.length} entries from ${labels.join(", ")}`);
  return {
    triage: context.length
      ? await (opts.triage ?? triage)(root, cfg, fresh, context, afterHours, {
          sent: opts.sent,
          fast: false,
        })
      : first,
    checked,
    briefs,
  };
}
