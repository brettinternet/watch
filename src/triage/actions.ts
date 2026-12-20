import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Action, type Config, type Priority, rank, type When } from "../core/config";
import { refs } from "./followups";
import { compareTs, readState, type Signal, sourceId, writeState } from "../collectors/signal";
import { readChannels } from "../collectors/sources/slack";

export type Item = { priority: Priority; category: string; reason: string; signals: Signal[] };

/**
 * Whether an action or research profile applies to an item. Matching runs in code before the
 * notify decision, so a command action that forces a notification applies to the item, not just
 * its priority.
 */
export function whenMatches(when: When, item: Item, now: number): boolean {
  const { categories, min_priority, max_priority, after } = when;
  return (
    rank(item.priority) >= rank(min_priority) &&
    (!max_priority || rank(item.priority) <= rank(max_priority)) &&
    (after === undefined || new Date(now).getHours() >= after) &&
    (!categories || categories.includes(item.category)) &&
    item.signals.some((s) => signalMatches(when, s))
  );
}

export type Run = { name: string; action: Action; item: Item };

/**
 * Every action that applies to each item. Command actions (`run`) skip repeated items so an
 * already-notified item never re-fires side effects; idempotent built-in actions (`do`) still run.
 */
export function actionRuns(
  actions: Record<string, Action>,
  items: Item[],
  now: number,
  isRepeat?: (item: Item) => boolean,
): Run[] {
  return items.flatMap((item) => {
    const repeated = isRepeat?.(item) ?? false;
    return Object.entries(actions)
      .filter(([, action]) => !(action.run && repeated) && whenMatches(action.when, item, now))
      .map(([name, action]) => ({ name, action, item }));
  });
}

/** Command runs that force a notification, so a loud action never runs unannounced. */
export const loudRuns = (runs: Run[]) => runs.filter((r) => r.action.run && !r.action.quiet);

/** Notification priority for loud command runs below `min_priority`: at least `low`, never `none`. */
export const loudPriority = (runs: Run[]): Priority =>
  runs.reduce<Priority>((p, r) => (rank(r.item.priority) > rank(p) ? r.item.priority : p), "low");

function signalMatches(when: When, s: Signal): boolean {
  const { sources, channels, to, bot, text } = when;
  return (
    (!sources || sources.includes(sourceId(s))) &&
    (!channels || channels.includes(s.channel.replace(/^#/, ""))) &&
    (!to || (s.to !== undefined && to.includes(s.to))) &&
    (bot === undefined || !!s.bot === bot) &&
    (!text || text.test(s.text))
  );
}

/** Stable per item, so a downstream `noon run --key "$TRIAGE_KEY"` dedupes retries. */
export function itemKey(item: Item): string {
  const keys = item.signals.map((s) => s.key).sort();
  return `triage-${createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16)}`;
}

// Actions get a minimal environment: never the Slack/Pushover secrets or the parent Noon run's NOON_*.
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

export function actionEnv(env: Record<string, string | undefined>, name: string, item: Item) {
  return {
    ...minimalEnv(env),
    TRIAGE_ACTION: name,
    TRIAGE_KEY: itemKey(item),
    TRIAGE_PRIORITY: item.priority,
    TRIAGE_CATEGORY: item.category,
  };
}

/** A Slack message of a triaged item: its action's agent may act on it and its thread. */
export type ReplyTarget = {
  /** The signal's key, which the agent names it by. */
  message: string;
  source: string;
  /** Channel id, which slack-mcp-server's write allowlists match. */
  channel: string;
  ts: string;
  thread: string;
};
/** A GitHub PR allowlisted for an action's agent. */
export type GithubTarget = { repo: string; number: number; source: string };
/** A Linear issue allowlisted for an action's agent. */
export type LinearTarget = { id: string; source: string };
/** A Jira issue allowlisted for an action's agent. */
export type JiraTarget = { key: string; source: string };

export type ReplyRecord = {
  at: number;
  targets: ReplyTarget[];
  keys: string[];
  github?: GithubTarget[];
  linear?: LinearTarget[];
  jira?: JiraTarget[];
};

/**
 * Item key → when its action ran, where its agent may write in Slack/GitHub/Linear/Jira, and
 * its signals' keys, whose follow-ups it may dismiss or snooze.
 */
export type Replies = Record<string, ReplyRecord>;

export type RecordRepliesOpts = {
  cfg?: Config;
  checked?: Map<string, string[]>;
  ttlMs?: number;
};

export const REPLIES_TTL_MS = 7 * 864e5;
const ISSUE_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

function githubPrNumber(s: Signal): number | undefined {
  const raw =
    (s.stream ? /#(\d+)(?::|$)/.exec(s.stream)?.[1] : undefined) ??
    /:#(\d+)(?::|$)/.exec(s.key)?.[1] ??
    (s.url ? /\/pull\/(\d+)\b/.exec(s.url)?.[1] : undefined);
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Channel name → id from a workspace's triage cache; slack-mcp-server reports an uncached
 * channel by its id. Undefined when neither.
 */
export function channelIds(stateDir: string, source: string): (name: string) => string | undefined {
  const ids = new Map(readChannels(join(stateDir, "slack", source)).map((c) => [c.name, c.id]));
  return (name) => ids.get(name) ?? (/^[CDG][A-Z0-9]+$/.test(name) ? name : undefined);
}

/**
 * Records what `task slack:reply` and `task action:mcp` let an action's or trigger's agent touch
 * under `key`: its Slack messages (leaving out any whose channel id isn't in the triage cache),
 * its allowlisted GitHub PRs, Linear issues, and Jira issues, and its signals' follow-ups.
 */
export function recordReplyTargets(
  stateDir: string,
  key: string,
  signals: readonly Signal[],
  now: number,
  opts?: RecordRepliesOpts,
): void {
  const cfg = opts?.cfg;
  const checked = opts?.checked;
  const lookups = new Map<string, (name: string) => string | undefined>();
  const targets: ReplyTarget[] = [];
  const githubMap = new Map<string, GithubTarget>();
  const linearMap = new Map<string, LinearTarget>();
  const jiraMap = new Map<string, JiraTarget>();

  const repoMap = new Map<string, { repo: string; source: string }>();
  if (cfg) {
    for (const [source, s] of Object.entries(cfg.collectors.github)) {
      for (const repo of s.repos) repoMap.set(repo.toLowerCase(), { repo, source });
    }
  }
  const addGithub = (t: GithubTarget) => {
    const k = `${t.repo.toLowerCase()}#${t.number}`;
    if (!githubMap.has(k)) githubMap.set(k, t);
  };
  const addLinear = (t: LinearTarget) => {
    const k = `${t.source}:${t.id}`;
    if (!linearMap.has(k)) linearMap.set(k, t);
  };
  const addJira = (t: JiraTarget) => {
    const k = `${t.source}:${t.key}`;
    if (!jiraMap.has(k)) jiraMap.set(k, t);
  };

  for (const s of signals) {
    if (s.kind === "slack") {
      let id = lookups.get(s.source);
      if (!id) lookups.set(s.source, (id = channelIds(stateDir, s.source)));
      const channel = id(s.channel);
      if (channel)
        targets.push({
          message: s.key,
          source: s.source,
          channel,
          ts: s.ts,
          thread: s.thread ?? s.ts,
        });
    } else if (s.kind === "github" && REPO_NAME.test(s.channel)) {
      const n = githubPrNumber(s);
      if (n !== undefined) {
        if (cfg) {
          const found = repoMap.get(s.channel.toLowerCase());
          if (found)
            addGithub({
              repo: found.repo,
              number: n,
              source: cfg.collectors.github[s.source] ? s.source : found.source,
            });
        } else {
          addGithub({ repo: s.channel, number: n, source: s.source });
        }
      }
    } else if (s.kind === "linear" && ISSUE_KEY.test(s.channel)) {
      if (!cfg || cfg.collectors.linear[s.source]) addLinear({ id: s.channel, source: s.source });
    } else if (s.kind === "jira" && ISSUE_KEY.test(s.channel)) {
      if (!cfg || cfg.collectors.jira[s.source]) addJira({ key: s.channel, source: s.source });
    }
  }

  for (const s of signals) {
    const prRefs = [...refs(s.text), ...(s.url ? refs(s.url) : []), ...(checked?.get(s.key) ?? [])];
    for (const r of prRefs) {
      const gh = /^github:([\w.-]+\/[\w.-]+)#(\d+)$/.exec(r);
      if (gh && cfg) {
        const found = repoMap.get(gh[1]!.toLowerCase());
        if (found) addGithub({ repo: found.repo, number: Number(gh[2]), source: found.source });
      }
    }

    for (const r of checked?.get(s.key) ?? []) {
      const linWithSource = /^linear:([^:]+):([A-Z][A-Z0-9]*-\d+)$/.exec(r);
      if (linWithSource) {
        const [, source, id] = linWithSource;
        if (!cfg || cfg.collectors.linear[source!]) addLinear({ id: id!, source: source! });
        continue;
      }
      const linBare = /^linear:([A-Z][A-Z0-9]*-\d+)$/.exec(r);
      if (linBare && cfg) {
        const sources = Object.keys(cfg.collectors.linear);
        if (sources.length === 1) addLinear({ id: linBare[1]!, source: sources[0]! });
        continue;
      }
      const jiraWithSource = /^jira:([^:]+):([A-Z][A-Z0-9]*-\d+)$/.exec(r);
      if (jiraWithSource) {
        const [, source, key] = jiraWithSource;
        if (!cfg || cfg.collectors.jira[source!]) addJira({ key: key!, source: source! });
        continue;
      }
      const jiraBare = /^jira:([A-Z][A-Z0-9]*-\d+)$/.exec(r);
      if (jiraBare && cfg) {
        const sources = Object.keys(cfg.collectors.jira);
        if (sources.length === 1) addJira({ key: jiraBare[1]!, source: sources[0]! });
      }
    }
  }

  const github = [...githubMap.values()];
  const linear = [...linearMap.values()];
  const jira = [...jiraMap.values()];

  const path = join(stateDir, "replies.json");
  const ttlMs = opts?.ttlMs ?? cfg?.upstream.actions?.reply_ttl ?? REPLIES_TTL_MS;
  const replies = Object.fromEntries(
    Object.entries(readState<Replies>(path)).filter(([, r]) => now - r.at < ttlMs),
  );
  replies[key] = {
    at: now,
    targets: targets.sort((a, b) => compareTs(a.ts, b.ts)),
    keys: signals.map((s) => s.key),
    ...(github.length ? { github } : {}),
    ...(linear.length ? { linear } : {}),
    ...(jira.length ? { jira } : {}),
  };
  writeState(path, replies);
}

/**
 * Records what `task slack:reply` and `task action:mcp` let the item's agent touch: its Slack
 * messages (leaving out any whose channel id isn't in the triage cache), its allowlisted GitHub
 * PRs, Linear issues, and Jira issues, and its signals' follow-ups.
 */
export function recordReplies(
  stateDir: string,
  item: Item,
  now: number,
  opts?: RecordRepliesOpts,
): void {
  recordReplyTargets(stateDir, itemKey(item), item.signals, now, opts);
}

/** The target `message` names or, when omitted, the latest message of the item's only thread. */
export function replyTarget(targets: ReplyTarget[], message?: string): ReplyTarget {
  if (!targets.length) throw new Error("the item has no Slack messages");
  const keys = targets.map((t) => t.message).join(", ");
  if (message !== undefined) {
    const target = targets.find((t) => t.message === message);
    if (!target) throw new Error(`message must be one of: ${keys}`);
    return target;
  }
  const threads = new Set(targets.map((t) => `${t.source}:${t.channel}:${t.thread}`));
  if (threads.size !== 1)
    throw new Error(`the item spans several threads; pass message, one of: ${keys}`);
  return targets.at(-1)!;
}

/** The GitHub PR named by `ref`, or the item's only allowlisted PR when omitted. */
export function githubTarget(
  targets: GithubTarget[],
  ref?: { repo?: string; number?: number },
): GithubTarget {
  if (!targets.length) throw new Error("the item has no GitHub PRs");
  const list = targets.map((t) => `${t.repo}#${t.number}`).join(", ");
  const { repo, number } = ref ?? {};
  if (repo === undefined && number === undefined) {
    if (targets.length !== 1)
      throw new Error(`the item spans several GitHub PRs; pass repo and number, one of: ${list}`);
    return targets[0]!;
  }
  const matches = targets.filter(
    (t) =>
      (repo === undefined || t.repo.toLowerCase() === repo.toLowerCase()) &&
      (number === undefined || t.number === number),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1)
    throw new Error(`ambiguous GitHub PR; pass both repo and number, one of: ${list}`);
  throw new Error(`PR must be one of: ${list}`);
}

/** The Linear issue named by `id`, or the item's only allowlisted issue when omitted. */
export function linearTarget(targets: LinearTarget[], id?: string): LinearTarget {
  if (!targets.length) throw new Error("the item has no Linear issues");
  const list = targets.map((t) => t.id).join(", ");
  if (id === undefined) {
    if (targets.length !== 1)
      throw new Error(`the item spans several Linear issues; pass id, one of: ${list}`);
    return targets[0]!;
  }
  const matches = targets.filter((t) => t.id.toUpperCase() === id.toUpperCase());
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1)
    throw new Error(
      `ambiguous Linear issue ${id} across sources: ${matches.map((t) => t.source).join(", ")}`,
    );
  throw new Error(`Linear issue must be one of: ${list}`);
}

/** The Jira issue named by `key`, or the item's only allowlisted issue when omitted. */
export function jiraTarget(targets: JiraTarget[], key?: string): JiraTarget {
  if (!targets.length) throw new Error("the item has no Jira issues");
  const list = targets.map((t) => t.key).join(", ");
  if (key === undefined) {
    if (targets.length !== 1)
      throw new Error(`the item spans several Jira issues; pass key, one of: ${list}`);
    return targets[0]!;
  }
  const matches = targets.filter((t) => t.key.toUpperCase() === key.toUpperCase());
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1)
    throw new Error(
      `ambiguous Jira issue ${key} across sources: ${matches.map((t) => t.source).join(", ")}`,
    );
  throw new Error(`Jira issue must be one of: ${list}`);
}

/**
 * Loads a recorded `ReplyRecord` for `itemKey` from `.state/replies.json`, rejecting unknown
 * or expired keys (outside `ttlMs`, default `REPLIES_TTL_MS`).
 */
export function loadReplyRecord(
  stateDir: string,
  itemKey: string,
  opts?: { now?: number; ttlMs?: number },
): ReplyRecord {
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? REPLIES_TTL_MS;
  const replies = readState<Replies>(join(stateDir, "replies.json"));
  const record = replies[itemKey];
  if (!record) {
    throw new Error(`unknown item_key "${itemKey}": no recorded targets in replies.json`);
  }
  if (!Number.isFinite(record.at) || now - record.at >= ttlMs) {
    throw new Error(`item_key "${itemKey}" has expired`);
  }
  return record;
}

export type SlackTargetSelector =
  | string
  | {
      message?: string;
      source?: string;
      channel?: string;
      thread?: string;
      ts?: string;
    };

export type GithubTargetSelector =
  | string
  | {
      repo?: string;
      number?: number;
      source?: string;
    };

export type LinearTargetSelector =
  | string
  | {
      id?: string;
      source?: string;
    };

export type JiraTargetSelector =
  | string
  | {
      key?: string;
      source?: string;
    };

/**
 * Resolves a Slack target strictly against the item's recorded `targets`. Every supplied field
 * must match a recorded target; unknown channels, threads, timestamps, or sources are rejected.
 */
export function resolveSlackTarget(
  targets: ReplyTarget[],
  selector?: SlackTargetSelector,
): ReplyTarget {
  if (selector === undefined) return replyTarget(targets);
  if (typeof selector === "string") return replyTarget(targets, selector);
  if (!targets.length) throw new Error("the item has no Slack messages");
  const { message, source, channel, thread, ts } = selector;
  if (
    message === undefined &&
    source === undefined &&
    channel === undefined &&
    thread === undefined &&
    ts === undefined
  ) {
    return replyTarget(targets);
  }
  const matches = targets.filter(
    (t) =>
      (message === undefined || t.message === message) &&
      (source === undefined || t.source === source) &&
      (channel === undefined || t.channel === channel) &&
      (thread === undefined || t.thread === thread) &&
      (ts === undefined || t.ts === ts),
  );
  if (!matches.length) {
    const allowed = targets.map((t) => `${t.source}:${t.channel}:${t.thread} (${t.message})`);
    throw new Error(`Slack target is out of scope; recorded targets: ${allowed.join(", ")}`);
  }
  if (matches.length === 1) return matches[0]!;
  const threads = new Set(matches.map((t) => `${t.source}:${t.channel}:${t.thread}`));
  if (threads.size === 1) return matches.at(-1)!;
  throw new Error(
    `ambiguous Slack target; pass message, one of: ${matches.map((t) => t.message).join(", ")}`,
  );
}

/**
 * Resolves a GitHub PR target strictly against the item's recorded `github` targets.
 */
export function resolveGithubTarget(
  targets: GithubTarget[],
  selector?: GithubTargetSelector,
): GithubTarget {
  if (selector === undefined) return githubTarget(targets);
  if (typeof selector === "string") {
    const trimmed = selector.trim();
    const full = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(trimmed);
    if (full) return githubTarget(targets, { repo: full[1]!, number: Number(full[2]) });
    const numOnly = /^#?(\d+)$/.exec(trimmed);
    if (numOnly) return githubTarget(targets, { number: Number(numOnly[1]) });
    throw new Error(`invalid GitHub target "${selector}"; expected owner/repo#number or #number`);
  }
  const scoped =
    selector.source !== undefined ? targets.filter((t) => t.source === selector.source) : targets;
  if (selector.source !== undefined && !scoped.length) {
    throw new Error(`GitHub source "${selector.source}" is not in the item's recorded targets`);
  }
  return githubTarget(scoped, { repo: selector.repo, number: selector.number });
}

/**
 * Resolves a Linear issue target strictly against the item's recorded `linear` targets.
 */
export function resolveLinearTarget(
  targets: LinearTarget[],
  selector?: LinearTargetSelector,
): LinearTarget {
  if (selector === undefined) return linearTarget(targets);
  if (typeof selector === "string") return linearTarget(targets, selector);
  const scoped =
    selector.source !== undefined ? targets.filter((t) => t.source === selector.source) : targets;
  if (selector.source !== undefined && !scoped.length) {
    throw new Error(`Linear source "${selector.source}" is not in the item's recorded targets`);
  }
  return linearTarget(scoped, selector.id);
}

/**
 * Resolves a Jira issue target strictly against the item's recorded `jira` targets.
 */
export function resolveJiraTarget(
  targets: JiraTarget[],
  selector?: JiraTargetSelector,
): JiraTarget {
  if (selector === undefined) return jiraTarget(targets);
  if (typeof selector === "string") return jiraTarget(targets, selector);
  const scoped =
    selector.source !== undefined ? targets.filter((t) => t.source === selector.source) : targets;
  if (selector.source !== undefined && !scoped.length) {
    throw new Error(`Jira source "${selector.source}" is not in the item's recorded targets`);
  }
  return jiraTarget(scoped, selector.key);
}

/** Runs one action with the item as JSON on stdin. Returns an error message, or undefined on success. */
export async function runAction(
  root: string,
  name: string,
  action: Action,
  item: Item,
  opts?: RecordRepliesOpts,
): Promise<string | undefined> {
  recordReplies(join(root, ".state"), item, Date.now(), opts);
  const argv = typeof action.run === "string" ? ["/bin/sh", "-c", action.run] : action.run!;
  const proc = Bun.spawn(argv, {
    cwd: root,
    env: actionEnv(process.env, name, item),
    stdin: new Blob([JSON.stringify({ action: name, key: itemKey(item), ...item })]),
    stdout: "inherit",
    stderr: "inherit",
    timeout: action.timeout,
  });
  const code = await proc.exited;
  return code === 0 ? undefined : `action ${name} exited ${code}`;
}
