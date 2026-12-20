import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { Item } from "./actions";
import {
  afterWork,
  Duration,
  type Priority,
  rank,
  type StandaloneTriageConfig,
} from "../core/config";
import { clip } from "./llm";
import { compareTs, readState, type Signal, sourceId, writeState } from "../collectors/signal";
import type { PrOutcome } from "../collectors/sources/github";
import type { JiraOutcome } from "../collectors/sources/jira";
import { LINEAR_LOOKBACK_MS } from "../collectors/sources/linear";
import { type Mine, type SavedItem, THREAD_STREAM } from "../collectors/sources/slack";

/**
 * Asks of me that were notified, or that came straight to me and the LLM rated below the
 * threshold, tracked until the source shows them handled. Reminders ride along on the next
 * notification, or go out quietly on their own, at most `followups.reminders` times, or once when
 * I've seen the ask and chose not to answer yet. A `followups.digest` lists them all on a schedule.
 */
export type Loop = {
  ask: string;
  priority: Priority;
  /** Opened as a safety net under the threshold: reminds only while still unread or requested. */
  silent?: true;
  anchors: Anchor[];
  /** PRs in configured repos its messages mention, as github:owner/repo#N; handled once all are. */
  prs?: string[];
  url?: string;
  opened: string;
  next: string;
  reminded: string[];
  /** Latest thread message ts inspected by recheck, so unchanged threads skip repeat LLM calls. */
  recheckedTs?: string;
  /** Set only by the CLI or an action's agent. */
  snoozed?: string;
  /** Opened explicitly from Slack's "Later" (saved items): closes only when removed there. */
  saved?: true;
  /** Slack Later due date last applied, so a newer date_due in Slack pushes `next` out. */
  savedDue?: string;
  /** Its todo in the app `followups.todo` syncs with, which then does the reminding. */
  todo?: { id: string; done?: true };
  closed?: { at: string; reason: string };
};
export type Anchor = Pick<
  Signal,
  "key" | "kind" | "source" | "channel" | "ts" | "thread" | "stream" | "to"
>;
export type Followups = Record<string, Loop>;

/** What this run observed, to tell whether each anchor is handled. */
export type Evidence = {
  /** Sources collected this run, as kind/name. */
  ran: Set<string>;
  /** Everything collected, before handled signals are dropped. */
  signals: Signal[];
  now: number;
  /** Slack source name → my recent messages and reactions, and the caps on its unread scan. */
  slack: Map<
    string,
    {
      mine: Mine[];
      /** `channel:ts` of messages I reacted to → my emoji there. */
      reacted: Map<string, string[]>;
      /** Active Slack "Later" saved items by `${channel}:${ts}`, when `saved: true` was fetched. */
      saved?: Map<string, SavedItem>;
      maxChannels: number;
      maxMessages: number;
    }
  >;
  /** The PRs `watchedPrs` named, as github:owner/repo#N; a failed look-up is missing. */
  prs: Map<string, PrOutcome>;
  /** Open Jira issues `watchedJira` named, as jira/<source>:<ISSUE-KEY>; a failed look-up is missing. */
  jira?: Map<string, JiraOutcome>;
  /** Unread-only mail sources read this run → their `max_messages` cap. */
  mail?: Map<string, { maxMessages: number }>;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TTL = 7 * DAY; // open loops expire, and closed ones are forgotten, this long after
const MAX_SAVED_BACKOFF = 40 * HOUR; // 1 work week (5 × 8h) cap for lengthening saved-item pings
const ASKS = new Set(["request", "review"]);

type Settings = StandaloneTriageConfig["followups"];

/** Work hours before the first reminder. */
const firstDelay = (p: Priority, silent: boolean, first: number) =>
  !silent && rank(p) >= rank("high") ? Math.min(HOUR, first) : first;

const isReview = (s: Anchor) => s.kind === "github" && !!s.stream?.endsWith(":review");
const isCiFailed = (s: Anchor) => s.kind === "github" && !!s.stream?.endsWith(":ci_failed");
const isFeedback = (s: Anchor) => s.kind === "github" && !!s.stream?.endsWith(":feedback");
const isJiraAssignment = (s: Anchor) => s.kind === "jira" && /:a[^:]+$/.test(s.key);
/** Kinds with a way to see an ask handled. */
const trackable = (s: Anchor, unreadMail?: Set<string>) =>
  s.kind === "slack" ||
  s.kind === "linear" ||
  s.kind === "jira" ||
  (s.kind === "github" && !!s.stream) ||
  (s.kind === "mail" && !!unreadMail?.has(s.source));
/**
 * Came straight to me, so the safety net applies even when the LLM rated it low. Thread replies
 * come from search, which carries no unread state to tell a missed one by.
 */
const direct = (s: Signal) =>
  (s.kind === "slack" &&
    (s.to === "dm" || s.to === "me") &&
    s.stream !== THREAD_STREAM &&
    !s.bot) ||
  isReview(s);

/** One conversation: a Slack message and its thread, a PR's stream, a tracker issue, or an email. */
export const conv = (s: Anchor) =>
  s.kind === "slack"
    ? `slack/${s.source}:${s.channel}:${s.thread ?? s.ts}`
    : s.kind === "mail"
      ? `mail/${s.source}:${s.stream ?? (s.key.startsWith(`${s.source}:`) ? s.key.slice(s.source.length + 1) : s.key)}`
      : `${s.kind}/${s.source}:${s.stream ?? s.channel}`;

const ISSUE = /^[A-Z][A-Z0-9]*-\d+$/;

/**
 * The PR or Linear issue an anchor stands for, when its source reports that thing's own state:
 * a PR awaiting my review or ready to merge, or a Linear issue in my inbox.
 */
export const entity = (a: Anchor): string | undefined =>
  a.kind === "github" && a.stream
    ? `github:${a.stream.replace(/:[a-z_]+$/, "").toLowerCase()}`
    : a.kind === "linear" && ISSUE.test(a.channel)
      ? `linear:${a.channel}`
      : undefined;

/**
 * PRs and Linear issues a message mentions, by URL, owner/repo#N, or ABC-123. Bare `#N` is left
 * out since it doesn't say which repo. Only entities a source reported get linked, so a pattern
 * that merely looks like one, e.g. UTF-8, links to nothing.
 */
export function refs(text: string): string[] {
  const prs = text.matchAll(
    /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w/.-])([\w.-]+\/[\w.-]+)#(\d+)\b/g,
  );
  return [
    ...[...prs].map((m) => `github:${(m[1] ?? m[3])!.toLowerCase()}#${m[2] ?? m[4]}`),
    ...[...text.matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/g)].map((m) => `linear:${m[0]}`),
  ];
}

/** A loop's conversations and entities; loops sharing one are the same ask. */
const ids = (a: Anchor) => [conv(a), entity(a)].filter((x) => x !== undefined);

/**
 * The anchors that decide a loop: once linked to a PR or Linear issue, its state, so replying
 * "on it" doesn't close a review still requested.
 */
const deciding = (l: Loop) => {
  const linked = l.anchors.filter((a) => entity(a));
  return linked.length ? linked : l.anchors;
};

const anchor = ({ key, kind, source, channel, ts, thread, stream, to }: Anchor): Anchor => ({
  key,
  kind,
  source,
  channel,
  ts,
  ...(thread ? { thread } : {}),
  ...(stream ? { stream } : {}),
  ...(to ? { to } : {}),
});

const loopId = (signals: Signal[]) =>
  createHash("sha256")
    .update(
      signals
        .map((s) => s.key)
        .sort()
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 12);

/** Deterministic loop id for an explicit Slack "Later" saved item. */
export const savedLoopId = (key: string) =>
  createHash("sha256").update(`saved:${key}`).digest("hex").slice(0, 12);

/**
 * One PR's line comes from its number and title, since the LLM's reason can read the same for
 * every PR; several PRs' line names each number. The author is left out of ready PRs, which are
 * always mine.
 */
const line = (signals: Signal[], reason: string) => {
  const last = signals.at(-1)!;
  const prs = [
    ...new Set(signals.flatMap((s) => (s.kind === "github" && s.stream ? [prRef(s.stream)] : []))),
  ];
  const who = signals.some(
    (s) => !(s.kind === "github" && s.stream) || isReview(s) || isFeedback(s),
  )
    ? `${last.author} · `
    : "";
  if (prs.length === 1 && signals.every((s) => s.stream === last.stream)) {
    const text = last.url ? last.text.replace(` — ${last.url}`, "") : last.text;
    return `${who}${prs[0]}: ${text}`;
  }
  return `${who}${prs.length ? prs.join(", ") : signals[0]!.channel}: ${reason}`;
};

const prRef = (stream: string) => stream.replace(/:[a-z_]+$/, "");

type State = "resolved" | "pending" | "open" | "unsure" | "unknown";

/**
 * Whether the source shows an anchor handled (`resolved`), still waiting on me (`pending`:
 * unread, still requested, still in the inbox), seen but unanswered (`open`), unanswered with
 * unread state unknown (`unsure`), or can't tell at all this run (`unknown`).
 */
export function status(a: Anchor, ev: Evidence): { state: State; reason?: string } {
  const id = `${a.kind}/${a.source}`;
  if (!ev.ran.has(id)) return { state: "unknown" };
  const same = (s: Signal) => sourceId(s) === id;
  switch (a.kind) {
    case "github": {
      if (ev.signals.some((s) => same(s) && s.stream === a.stream)) return { state: "pending" };
      if (isReview(a)) return { state: "resolved", reason: "reviewed or no longer requested" };
      // A push or failing check also unreadies a PR; it notifies again once ready.
      const pr = ev.prs.get(entity(a)!);
      if (!pr) return { state: "unknown" };
      if (isFeedback(a)) {
        return pr.state === "OPEN"
          ? { state: "unknown" }
          : { state: "resolved", reason: pr.state.toLowerCase() };
      }
      if (isCiFailed(a)) {
        return {
          state: "resolved",
          reason: pr.state === "OPEN" ? "checks passing" : pr.state.toLowerCase(),
        };
      }
      return {
        state: "resolved",
        reason: pr.state === "OPEN" ? "no longer ready" : pr.state.toLowerCase(),
      };
    }
    case "linear":
      if (ev.signals.some((s) => same(s) && s.key === a.key)) return { state: "pending" };
      // The inbox is read back LINEAR_LOOKBACK_MS; older asks just aren't listed.
      if (Number(a.ts) * 1000 < ev.now - LINEAR_LOOKBACK_MS) return { state: "unknown" };
      return { state: "resolved", reason: "read in Linear" };
    case "jira": {
      const outcome = ev.jira?.get(conv(a));
      if (!outcome) return { state: "unknown" };
      if (outcome.myLatestCommentAt && Date.parse(outcome.myLatestCommentAt) > Number(a.ts) * 1000)
        return { state: "resolved", reason: "commented in Jira" };
      if (outcome.statusCategory?.toLowerCase() === "done")
        return { state: "resolved", reason: "done in Jira" };
      if (isJiraAssignment(a) && !outcome.assignedToMe)
        return { state: "resolved", reason: "reassigned in Jira" };
      return { state: "pending" };
    }
    case "mail": {
      const mail = ev.mail?.get(a.source);
      if (!mail) return { state: "unknown" };
      const unreads = ev.signals.filter(same);
      if (unreads.some((s) => s.key === a.key)) return { state: "pending" };
      // A scan that hit max_messages may have cut older unread messages rather than seen them read.
      if (unreads.length >= mail.maxMessages) return { state: "unknown" };
      return { state: "resolved", reason: "read in Mail" };
    }
    case "slack": {
      const slack = ev.slack.get(a.source);
      if (!slack) return { state: "unknown" };
      if (slackReplied(a, slack.mine)) return { state: "resolved", reason: "replied in Slack" };
      // Any reaction on the ask answers it; on its thread's root, only a ✅ does, e.g. a deploy
      // checked off on its commit message.
      if (slack.reacted.has(`${a.channel}:${a.ts}`))
        return { state: "resolved", reason: "reacted in Slack" };
      if (a.thread && slack.reacted.get(`${a.channel}:${a.thread}`)?.includes("white_check_mark"))
        return { state: "resolved", reason: "checked off in Slack" };
      const unreads = ev.signals.filter((s) => same(s) && s.stream !== THREAD_STREAM);
      if (unreads.some((s) => s.key === a.key)) return { state: "pending" };
      // The scan keeps only so many channels and messages, so a missing message is read only
      // when its channel couldn't have been cut.
      const inChannel = unreads.filter((s) => s.channel === a.channel).length;
      const cut =
        a.thread !== undefined ||
        (inChannel
          ? inChannel >= slack.maxMessages
          : new Set(unreads.map((s) => s.channel)).size >= slack.maxChannels);
      return { state: cut ? "unsure" : "open" };
    }
  }
  return { state: "unknown" };
}

/**
 * Why a loop whose messages mention PRs is handled: every one merged, closed, or reviewed by me
 * after its latest message. A PR already merged when asked, e.g. "#7 merged, can you deploy?",
 * doesn't count.
 */
function prsHandled(l: Loop, ev: Evidence): string | undefined {
  if (!l.prs?.length) return undefined;
  const since = Math.max(...l.anchors.map((a) => Number(a.ts) * 1000));
  const after = (t: string | null | undefined) => !!t && Date.parse(t) > since;
  const reasons = l.prs.map((k) => {
    const pr = ev.prs.get(k);
    if (pr && pr.state !== "OPEN" && after(pr.closedAt)) return `PR ${pr.state.toLowerCase()}`;
    if (after(pr?.viewerLatestReview?.submittedAt)) return "reviewed PR";
    return undefined;
  });
  return reasons.every(Boolean) ? reasons[0] : undefined;
}

/** Whether my own Slack messages already reply to this anchor. */
function slackReplied(a: Anchor, mine: Mine[]): boolean {
  const root = a.thread ?? a.ts;
  // In a channel, only a reply in the thread answers; in a DM, any later message does.
  const dm = a.to === "dm" || a.to === "group_dm";
  return mine.some(
    (m) =>
      m.channel === a.channel &&
      compareTs(m.ts, a.ts) > 0 &&
      (m.thread === root || (dm && !a.thread && !m.thread)),
  );
}

/**
 * Slack messages (and thread roots) to check for my reactions, grouped by source. Skips loops
 * decided by a linked PR/issue and anchors already answered by my own reply.
 */
export function watchedSlackReactions(
  ledger: Followups,
  mineBySource: Map<string, Mine[]>,
): Map<string, Anchor[]> {
  return Map.groupBy(
    [
      ...new Map(
        Object.values(ledger)
          .filter((l) => !l.closed && !l.saved)
          .flatMap((l) => deciding(l).filter((a) => a.kind === "slack"))
          .filter((a) => !slackReplied(a, mineBySource.get(a.source) ?? []))
          .flatMap((a) => [a, ...(a.thread ? [{ ...a, ts: a.thread }] : [])])
          .map((a) => [`${a.source}:${a.channel}:${a.ts}`, a]),
      ).values(),
    ],
    (a) => a.source,
  );
}

/**
 * PRs to look up before updating loops: those open loops mention, and ready-to-merge PRs no
 * longer reported ready, to tell merged from unreadied.
 */
export function watchedPrs(ledger: Followups, signals: Signal[]): string[] {
  const streams = new Set(signals.map((s) => s.stream));
  return [
    ...new Set(
      Object.values(ledger)
        .filter((l) => !l.closed)
        .flatMap((l) => [
          ...(l.prs ?? []),
          ...l.anchors
            .filter((a) => a.kind === "github" && !isReview(a) && !streams.has(a.stream))
            .flatMap((a) => entity(a) ?? []),
        ]),
    ),
  ];
}

/** Open Jira issues to look up before updating loops, as `{ key, source, issue }`. */
export function watchedJira(ledger: Followups): { key: string; source: string; issue: string }[] {
  return [
    ...new Map(
      Object.values(ledger)
        .filter((l) => !l.closed)
        .flatMap((l) => deciding(l).filter((a) => a.kind === "jira"))
        .map((a) => {
          const issue = a.stream ?? a.channel;
          const key = `jira/${a.source}:${issue}`;
          return [key, { key, source: a.source, issue }] as const;
        }),
    ).values(),
  ];
}

/** Seen without a reply, and nothing suggests it is still unread or requested. */
const seen = (states: State[]) =>
  states.includes("open") && !states.includes("pending") && !states.includes("unsure");
/** Reminders a loop gets: one once I've seen it without acting, since I may have chosen to wait. */
const limit = (states: State[], max: number) => (seen(states) ? Math.min(1, max) : max);
/** Still waiting on me; a silent loop only while unread or requested. */
const waiting = (l: Loop, states: State[]) =>
  states.includes("pending") || (!l.silent && states.length > 0);

/** Whether an explicit Slack Later loop is still saved, completed/removed, or unchecked. */
function savedState(
  l: Loop,
  ev: Evidence,
): { state: "unknown" | "pending" | "resolved"; reason?: string; item?: SavedItem } {
  const a = l.anchors[0];
  if (!a || !ev.ran.has(`slack/${a.source}`)) return { state: "unknown" };
  const map = ev.slack.get(a.source)?.saved;
  if (!map) return { state: "unknown" };
  const item = map.get(`${a.channel}:${a.ts}`);
  return item
    ? { state: "pending", item }
    : { state: "resolved", reason: "completed in Slack Later" };
}

/**
 * Closes loops the evidence shows handled, silent loops read without a reply, and loops past
 * TTL or, unless a digest or todo app keeps listing them, their last reminder. Forgets loops closed
 * more than TTL ago. Explicit Slack Later loops close only when removed from Slack Later (or
 * dismissed) and never expire on TTL or reminder count.
 */
export function update(ledger: Followups, ev: Evidence, cfg: Settings): Followups {
  const { now } = ev;
  const at = new Date(now).toISOString();
  const next: Followups = {};
  for (const [id, loop] of Object.entries(ledger)) {
    if (loop.closed) {
      const keepDismissedSaved =
        loop.saved &&
        loop.closed.reason === "dismissed" &&
        savedState(loop, ev).state === "pending";
      if (keepDismissedSaved || now - Date.parse(loop.closed.at) < TTL) next[id] = loop;
      continue;
    }
    if (loop.saved) {
      const s = savedState(loop, ev);
      if (s.state === "resolved") {
        next[id] = { ...loop, closed: { at, reason: s.reason! } };
      } else if (s.state === "pending" && s.item?.due !== loop.savedDue) {
        const due = s.item?.due;
        const pushOut = due !== undefined && Date.parse(due) > Date.parse(loop.next);
        const updated: Loop = {
          ...loop,
          ...(pushOut ? { next: due } : {}),
        };
        if (due) updated.savedDue = due;
        else delete updated.savedDue;
        next[id] = updated;
      } else {
        next[id] = loop;
      }
      continue;
    }
    const checked = deciding(loop).map((a) => status(a, ev));
    const states = checked.map((s) => s.state);
    // A loop about two PRs stays open while either is still waiting on me.
    const handled = prsHandled(loop, ev);
    const done = handled
      ? { reason: handled }
      : !states.includes("pending") && checked.find((s) => s.state === "resolved");
    const reason = done
      ? done.reason!
      : loop.silent && seen(states)
        ? "read without reply"
        : now - Date.parse(loop.opened) >= TTL ||
            (!cfg.digest &&
              cfg.reminders > 0 &&
              loop.reminded.length >= limit(states, cfg.reminders) &&
              Date.parse(loop.next) <= now)
          ? "expired"
          : undefined;
    next[id] = reason ? { ...loop, closed: { at, reason } } : loop;
  }
  return next;
}

/**
 * Open loops due a reminder now, most important first. A loop reminds only when this run could
 * check every anchor and, if silent, it is still unread or requested. Loops in a conversation with
 * new signals this run are skipped, since the summary already covers them, and so are loops with
 * a todo, whose app reminds instead.
 */
export function due(
  ledger: Followups,
  ev: Evidence,
  fresh: Signal[],
  max: number,
): [string, Loop][] {
  const { now } = ev;
  const active = new Set(fresh.map(conv));
  return Object.entries(ledger)
    .filter(
      ([, l]) =>
        !l.closed &&
        Date.parse(l.next) <= now &&
        !l.todo &&
        (!l.snoozed || Date.parse(l.snoozed) <= now) &&
        !l.anchors.some((a) => active.has(conv(a))),
    )
    .filter(([, l]) => {
      if (l.saved) return savedState(l, ev).state === "pending";
      const states = deciding(l).map((a) => status(a, ev).state);
      if (states.includes("unknown")) return false;
      return waiting(l, states) && l.reminded.length < limit(states, max);
    })
    .sort(byImportance);
}

const byImportance = ([, a]: [string, Loop], [, b]: [string, Loop]) =>
  rank(b.priority) - rank(a.priority) || a.opened.localeCompare(b.opened);

/**
 * Open loops for the digest: every one past its first reminder time that still waits on me,
 * including those reminded out or in a todo app, but not snoozed ones. A loud loop counts even
 * when this run couldn't check it.
 */
export function digest(ledger: Followups, ev: Evidence): [string, Loop][] {
  const { now } = ev;
  return Object.entries(ledger)
    .filter(
      ([, l]) =>
        !l.closed &&
        (Date.parse(l.next) <= now || l.reminded.length > 0) &&
        (!l.snoozed || Date.parse(l.snoozed) <= now) &&
        (l.saved
          ? savedState(l, ev).state !== "resolved"
          : waiting(
              l,
              deciding(l).map((a) => status(a, ev).state),
            )),
    )
    .sort(byImportance);
}

/** Records a reminder for each loop and schedules the next. Saved loops back off exponentially. */
export function remind(
  ledger: Followups,
  ids: string[],
  now: number,
  work: StandaloneTriageConfig["work_hours"],
  again: number,
): Followups {
  const next = { ...ledger };
  const at = new Date(now).toISOString();
  const regularNext = new Date(afterWork(work, now, again)).toISOString();
  const maxBackoff = Math.max(again, MAX_SAVED_BACKOFF);
  for (const id of ids) {
    const loop = next[id]!;
    const nextAt = loop.saved
      ? new Date(
          afterWork(work, now, Math.min(again * 2 ** loop.reminded.length, maxBackoff)),
        ).toISOString()
      : regularNext;
    next[id] = {
      ...loop,
      reminded: [...loop.reminded, at],
      next: nextAt,
    };
  }
  return next;
}

/**
 * Opens loops for this run's asks. Notified items at or above the threshold that are requests
 * or reviews open loud loops, replacing open loops in the same conversation or about the same PR
 * or issue. Signals that came straight to me and aren't covered open silent loops, unless a loop
 * already covers them. A loop links to the PRs and issues its messages mention that a source
 * reported this run or an open loop tracks, and those then decide when it closes.
 */
export function track(
  ledger: Followups,
  items: Item[],
  fresh: Signal[],
  opts: {
    notified: boolean;
    minPriority: Priority;
    now: number;
    work: StandaloneTriageConfig["work_hours"];
    /** Work hours before the first reminder. */
    first: number;
    /** Everything collected this run, to link mentions to. */
    signals: Signal[];
    /** Configured GitHub repos, lowercase, whose mentioned PRs are looked up. */
    repos: Set<string>;
    /** Signal key → PRs looked up for it, e.g. one the LLM resolved from a bare #N. */
    checked?: Map<string, string[]>;
    /** Mail source names with `unread_only: true`, whose unread-inbox absence is observable. */
    unreadMail?: Set<string>;
    /** Sources (`kind/name`) allowed to open follow-ups; omit for every trackable source. */
    sources?: Set<string>;
  },
): Followups {
  const next = { ...ledger };
  const at = new Date(opts.now).toISOString();
  const allowed = (s: Signal) => !opts.sources || opts.sources.has(sourceId(s));
  const open = (signals: Signal[], ask: string, priority: Priority, silent: boolean) => {
    const id = loopId(signals);
    if (next[id]) return;
    const mentioned = new Set(
      signals.flatMap((s) => [...refs(s.text), ...(opts.checked?.get(s.key) ?? [])]),
    );
    const keys = new Set([...signals.flatMap(ids), ...mentioned]);
    const overlapping = Object.entries(next).filter(
      ([, l]) => !l.closed && l.anchors.some((a) => ids(a).some((k) => keys.has(k))),
    );
    if (overlapping.some(([, l]) => l.saved)) return;
    if (silent && overlapping.length) return;
    for (const [oid, l] of overlapping)
      next[oid] = { ...l, closed: { at, reason: `superseded by ${id}` } };
    const linked = [
      ...opts.signals.filter((s) => allowed(s) && mentioned.has(entity(s)!)),
      ...overlapping.flatMap(([, l]) => l.anchors.filter((a) => entity(a))),
    ];
    const anchors = [...signals, ...linked]
      .map(anchor)
      .filter((a, i, all) => all.findIndex((b) => b.key === a.key) === i);
    const url = signals.findLast((s) => s.url)?.url;
    const prs = [...mentioned].filter((k) => opts.repos.has(k.replace(/^github:|#\d+$/g, "")));
    next[id] = {
      ask,
      priority,
      ...(silent ? { silent: true as const } : {}),
      anchors,
      ...(prs.length ? { prs } : {}),
      ...(url ? { url } : {}),
      opened: at,
      next: new Date(
        afterWork(opts.work, opts.now, firstDelay(priority, silent, opts.first)),
      ).toISOString(),
      reminded: [],
    };
  };

  const covered = new Set<Signal>();
  if (opts.notified) {
    for (const item of items) {
      const signals = item.signals.filter((s) => trackable(s, opts.unreadMail) && allowed(s));
      if (!signals.length || rank(item.priority) < rank(opts.minPriority)) continue;
      if (!ASKS.has(item.category) && !signals.some(isReview)) continue;
      open(signals, line(item.signals, item.reason), item.priority, false);
      for (const s of item.signals) covered.add(s);
    }
  }
  const groups = new Map<string, Signal[]>();
  for (const s of fresh)
    if (direct(s) && allowed(s) && !covered.has(s))
      groups.set(conv(s), [...(groups.get(conv(s)) ?? []), s]);
  for (const group of groups.values()) {
    const item = items.find((i) => i.signals.includes(group[0]!));
    const reason = item?.reason ?? clip(group.at(-1)!.text.replace(/\s+/g, " "), 120);
    open(group, line(group, reason), "low", true);
  }
  return next;
}

/**
 * Opens explicit follow-ups for newly seen Slack "Later" saved items, superseding any open
 * auto-tracked loop in the same conversation so the thread doesn't ping twice. Items already
 * present in the ledger (including dismissed ones) are left alone.
 */
export function syncSaved(
  ledger: Followups,
  saved: { item: SavedItem; signal?: Signal }[],
  opts: {
    now: number;
    work: StandaloneTriageConfig["work_hours"];
    first: number;
    sources?: Set<string>;
  },
): Followups {
  const next = { ...ledger };
  const at = new Date(opts.now).toISOString();
  for (const { item, signal } of saved) {
    if (opts.sources && !opts.sources.has(`slack/${item.source}`)) continue;
    const id = savedLoopId(item.key);
    if (next[id]) continue;
    const a: Anchor = signal
      ? anchor(signal)
      : { key: item.key, kind: "slack", source: item.source, channel: item.channel, ts: item.ts };
    const thread = conv(a);
    for (const [oid, l] of Object.entries(next)) {
      if (!l.closed && !l.saved && l.anchors.some((x) => conv(x) === thread)) {
        next[oid] = { ...l, closed: { at, reason: `superseded by ${id}` } };
      }
    }
    const text = signal?.text.replace(/\s+/g, " ").trim();
    const ask = signal
      ? `${signal.author} · ${signal.channel}: ${clip(text || "saved message", 120)}`
      : `${item.channel}: saved message`;
    const url = signal?.url ?? item.url;
    const nextAt = item.due ?? new Date(afterWork(opts.work, opts.now, opts.first)).toISOString();
    next[id] = {
      ask,
      priority: "normal",
      saved: true,
      ...(item.due ? { savedDue: item.due } : {}),
      anchors: [a],
      ...(url ? { url } : {}),
      opened: item.created ?? at,
      next: nextAt,
      reminded: [],
    };
  }
  return next;
}

const age = (from: string, now: number) => {
  const h = Math.max(0, Math.round((now - Date.parse(from)) / HOUR));
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
};

/** One line per loop with how long it has waited. */
export const stillOpen = (loops: Loop[], now: number) =>
  loops.map((l) => `${l.ask} (${age(l.opened, now)})`);

/**
 * Writes the ledger, keeping CLI dismissals and snoozes made since it was read, so `task
 * followups` can run alongside triage.
 */
export function save(path: string, ledger: Followups): void {
  const disk = readState<Followups>(path);
  const next = { ...ledger };
  for (const [id, l] of Object.entries(next)) {
    const d = disk[id];
    if (!d) continue;
    next[id] = {
      ...l,
      ...(d.closed?.reason === "dismissed" && !l.closed ? { closed: d.closed } : {}),
      ...(d.snoozed && (!l.snoozed || d.snoozed > l.snoozed) ? { snoozed: d.snoozed } : {}),
    };
  }
  writeState(path, next);
}

/** What changed between two ledgers, for the run log. */
export function changes(before: Followups, after: Followups): string[] {
  return Object.entries(after).flatMap(([id, l]) =>
    !before[id]
      ? [`opened ${id}${l.silent ? " (silent)" : l.saved ? " (saved)" : ""}: ${l.ask}`]
      : l.closed && !before[id]!.closed
        ? [`closed ${id} (${l.closed.reason}): ${l.ask}`]
        : l.reminded.length > before[id]!.reminded.length
          ? [`reminded ${id}: ${l.ask}`]
          : l.snoozed && l.snoozed !== before[id]!.snoozed
            ? [`snoozed ${id} until ${l.snoozed}: ${l.ask}`]
            : [],
  );
}

export const ledgerPath = (root: string) => join(root, ".state", "followups.json");

/** Dismisses a loop, or snoozes it until `until`; `save` keeps either over a concurrent run. */
export const settle = (loop: Loop, now: number, until?: number): Loop =>
  until === undefined
    ? { ...loop, closed: { at: new Date(now).toISOString(), reason: "dismissed" } }
    : { ...loop, snoozed: new Date(until).toISOString() };

/** Settles the open loops anchored on any of `keys`, returning the ledger and their asks. */
export function settleKeys(
  ledger: Followups,
  keys: Set<string>,
  now: number,
  until?: number,
): { ledger: Followups; asks: string[] } {
  const next = { ...ledger };
  const asks: string[] = [];
  for (const [id, l] of Object.entries(next))
    if (!l.closed && l.anchors.some((a) => keys.has(a.key))) {
      next[id] = settle(l, now, until);
      asks.push(l.ask);
    }
  return { ledger: next, asks };
}

export type FollowupEntry = { id: string } & Loop;

function resolveOpenLoop(
  ledger: Followups,
  prefix: string,
): { id: string; loop: Loop } | { error: string } {
  const ids = Object.keys(ledger).filter((id) => id.startsWith(prefix) && !ledger[id]!.closed);
  if (ids.length !== 1) {
    return {
      error: ids.length ? `${prefix} matches ${ids.join(", ")}` : `no open follow-up ${prefix}`,
    };
  }
  const id = ids[0]!;
  return { id, loop: ledger[id]! };
}

/** Dismisses an open follow-up by ID or unique prefix and persists the updated ledger. */
export function dismissFollowup(
  path: string,
  prefix: string,
  now = Date.now(),
): { entry: FollowupEntry } | { error: string } {
  const ledger = readState<Followups>(path);
  const found = resolveOpenLoop(ledger, prefix);
  if ("error" in found) return found;
  const updated = settle(found.loop, now);
  ledger[found.id] = updated;
  writeState(path, ledger);
  return { entry: { id: found.id, ...updated } };
}

/** Snoozes an open follow-up by ID or unique prefix for a Duration string and persists the ledger. */
export function snoozeFollowup(
  path: string,
  prefix: string,
  duration: string,
  now = Date.now(),
): { entry: FollowupEntry } | { error: string; usage?: true } {
  const ledger = readState<Followups>(path);
  const found = resolveOpenLoop(ledger, prefix);
  if ("error" in found) return found;
  const ms = Duration.safeParse(duration);
  if (!ms.success) return { error: ms.error.issues[0]!.message, usage: true };
  const updated = settle(found.loop, now, now + ms.data);
  ledger[found.id] = updated;
  writeState(path, ledger);
  return { entry: { id: found.id, ...updated } };
}

export function cli(
  args: string[],
  root = resolve(import.meta.dir, "../.."),
  now = Date.now(),
): number {
  const json = args.includes("--json");
  const pos = args.filter((a) => a !== "--json");
  const path = ledgerPath(root);
  const [cmd = "list", prefix, duration, extra] = pos;
  if (cmd === "list" && !prefix) {
    const ledger = readState<Followups>(path);
    const loops = Object.entries(ledger).sort(([, a], [, b]) => a.next.localeCompare(b.next));
    const open = loops.filter(([, l]) => !l.closed);
    const closed = loops.filter(([, l]) => l.closed);
    if (json) {
      console.log(
        JSON.stringify(
          {
            open: open.map(([id, l]): FollowupEntry => ({ id, ...l })),
            closed: closed.map(([id, l]): FollowupEntry => ({ id, ...l })),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    for (const [id, l] of open) {
      const until = l.snoozed && Date.parse(l.snoozed) > now ? l.snoozed : l.next;
      const when = Date.parse(until) <= now ? "due" : `next ${new Date(until).toLocaleString()}`;
      const tags = [
        l.priority,
        l.silent && "silent",
        l.todo ? "in todo app" : `reminded ${l.reminded.length}x`,
      ];
      console.log(
        `${id}  ${stillOpen([l], now)[0]}\n      ${tags.filter(Boolean).join(" · ")} · ${when}${l.url ? ` · ${l.url}` : ""}`,
      );
    }
    if (closed.length) console.log(`\nclosed in the last ${TTL / DAY}d:`);
    for (const [id, l] of closed) console.log(`${id}  ${l.ask} — ${l.closed!.reason}`);
    if (!loops.length) console.log("no follow-ups");
    return 0;
  }
  if (
    extra ||
    (cmd !== "done" && cmd !== "snooze") ||
    !prefix ||
    (cmd === "snooze") !== !!duration
  ) {
    console.error(
      "usage: task followups [-- list | done <id> | snooze <id> <duration, e.g. 4h or 2d>] [--json]",
    );
    return 2;
  }
  const result =
    cmd === "done"
      ? dismissFollowup(path, prefix, now)
      : snoozeFollowup(path, prefix, duration!, now);
  if ("error" in result) {
    console.error(result.error);
    return "usage" in result && result.usage ? 2 : 1;
  }
  if (json) console.log(JSON.stringify(result.entry, null, 2));
  else
    console.log(
      `${cmd === "done" ? "dismissed" : `snoozed until ${result.entry.snoozed}`}: ${result.entry.ask}`,
    );
  return 0;
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
