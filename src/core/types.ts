import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Priority } from "./config";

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

export function readState<T extends object>(path: string): T {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : ({} as T);
}

export function writeState(path: string, state: object): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One inbox message from scripts/mail-apple. */
export type AppleRow = {
  id: string;
  subject: string;
  sender: string;
  date: string;
  unread: boolean;
  replied?: boolean;
  flagged?: boolean;
  bulk?: boolean;
  snippet?: string;
};

/** "Display Name <addr@host>" → its name and lowercased address, so `vips` can match by email. */
export function parseSender(raw: string): { name: string; email?: string } {
  const s = raw.trim();
  const m = /^(.*?)<([^>]+)>$/.exec(s);
  if (m) {
    const email = m[2]!.trim().toLowerCase();
    return { name: m[1]!.trim().replace(/^"|"$/g, "").trim() || email, email };
  }
  return s.includes("@") ? { name: s, email: s.toLowerCase() } : { name: s };
}

export function joinSummary(lines: string[]): string {
  return clip((lines.length > 1 ? lines.map((l) => `• ${l}`) : lines).join("\n"), 900);
}

export type Item = { priority: Priority; category: string; reason: string; signals: Signal[] };

/** Stable per item, so a downstream `noon run --key "$TRIAGE_KEY"` dedupes retries. */
export function itemKey(item: Item): string {
  const keys = item.signals.map((s) => s.key).sort();
  return `triage-${createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16)}`;
}

// Actions and commands get a minimal environment: never Slack/Pushover secrets or NOON_*.
const INHERIT = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
];

/** The environment for commands that act on untrusted message text: no secrets. */
export function minimalEnv(env: Record<string, string | undefined>) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (v && (INHERIT.includes(k) || k.startsWith("XDG_"))) out[k] = v;
  return out;
}

/** Minimal env for `gh`: preserves gh/system vars while stripping Linear, Jira, Slack, and Pushover secrets. */
export function ghEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out = minimalEnv(env);
  for (const [k, v] of Object.entries(env)) {
    if (v && (k.startsWith("GH_") || k.startsWith("GITHUB_"))) out[k] = v;
  }
  return out;
}

export type TriageItem = {
  ids: string[];
  priority: Priority;
  category: string;
  reason: string;
  verify?: string[];
};

/** Summary lines are joined as bullets so wrapped lines stay distinguishable on a phone. */
export type Triage = {
  title: string;
  summary: string;
  items: TriageItem[];
};

export type ResearchBrief = {
  findings: string;
  next_action: string;
  links: string[];
};

export type Anchor = Pick<
  Signal,
  "key" | "kind" | "source" | "channel" | "ts" | "thread" | "stream" | "to"
>;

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

export type Followups = Record<string, Loop>;

export type FollowupEntry = Loop & { id: string };

export const INBOX_TEXT_MAX_CHARS = 500;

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

export function toInboxSignal(s: Signal): InboxSignal {
  const cleaned = s.text.replace(/\s+/g, " ").trim();
  const text = cleaned ? clip(cleaned, INBOX_TEXT_MAX_CHARS) : undefined;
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

export type NotificationPlan = {
  priority: Priority;
  title: string;
  body: string;
  url?: string;
  /** Which `StillOpenEntry.id`s fit in full in `body` (eligible to advance `reminded`). */
  includedStillIds: string[];
  /** True when this notification carries the triage or loud-action summary. */
  carriesTriage?: boolean;
};

export type ToolResult = {
  content: [{ type: "text"; text: string }];
  isError?: true;
};
