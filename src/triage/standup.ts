/**
 * Morning standup: one quiet notification listing the previous work day's PRs opened, merged, and
 * reviewed in the configured GitHub repos and status changes on Linear and Jira issues assigned to
 * me, then what's open now: my PRs with their status and my in-progress issues. Exit codes match main.ts: 0 notified, 78 (Noon noop) nothing to report or not a work day,
 * 1 failure, including a source that couldn't be read after notifying the rest.
 */
import { resolve } from "node:path";
import {
  type Config,
  effectiveEgress,
  type EgressMode,
  loadConfig,
  type RelayEgress,
  STANDUP_KINDS,
  type StandaloneTriageConfig,
  workDay,
} from "../core/config";
import "../collectors/registry";
import { hasActiveEgress, resolveEgressMode, scrubText } from "../core/egress";
import { readLease } from "../core/lease";
import {
  buildBriefingInboxEvent,
  isSpoolPushActive,
  relayInboxUrl,
  safeRelayUrl,
} from "../core/relay";
import { spoolAndDrainEvent } from "../core/spool";
import { formatLocalDate } from "./agenda";
import { clip } from "./llm";
import { notify, tellArgv } from "./notify";
import { gh, repoBatches } from "../collectors/sources/github";
import { jiraAuth, jiraGet } from "../collectors/sources/jira";
import { linearKey, linearQuery } from "../collectors/sources/linear";

const NOOP = 78;
type Env = Record<string, string | undefined>;
type Activity = StandaloneTriageConfig["standup"]["include"][number];

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const within = (at: string | null | undefined, from: Date, to: Date) => {
  const ms = at ? Date.parse(at) : NaN;
  return ms >= from.getTime() && ms < to.getTime();
};
const line = (prefix: string, title: string) => `${prefix} ${clip(title, 60)}`;
const NOW_MAX = 5;

/** A PR line carries the ticket keys its branch or title names; a ticket line its key and the
 * state to show when it joins a PR's line. */
export type Line = { text: string; keys?: string[]; id?: string; tag?: string };
/** What one source reports: the previous work day's lines, and what's open now. */
export type Report = { done: Line[]; now: Line[] };

/** At most NOW_MAX lines, then how many more. */
const capped = (lines: string[]) =>
  lines.length > NOW_MAX ? [...lines.slice(0, NOW_MAX), `+${lines.length - NOW_MAX} more`] : lines;

/** Ticket keys like PLT-4729 in a PR's branch name or title, upper-cased. */
export const ticketKeys = (...texts: string[]) => [
  ...new Set(
    texts.flatMap((t) =>
      [...t.matchAll(/\b[A-Za-z][A-Za-z0-9]*-\d+\b/g)].map((m) => m[0].toUpperCase()),
    ),
  ),
];

/** Each ticket a PR names joins that PR's line, in either section, instead of its own; the rest
 * stay. Now lists at most NOW_MAX PRs and NOW_MAX tickets. */
export function consolidate(done: Line[], now: Line[]): { done: string[]; now: string[] } {
  const tickets = new Map([...done, ...now].flatMap((l) => (l.id ? [[l.id, l] as const] : [])));
  const linked = new Set<string>();
  const render = (l: Line) => {
    const keys = (l.keys ?? []).filter((k) => tickets.has(k));
    for (const k of keys) linked.add(k);
    return [l.text, ...keys.map((k) => `${k} ${tickets.get(k)!.tag}`)].join(" · ");
  };
  const prs = (ls: Line[]) => ls.filter((l) => !l.id).map(render);
  const [donePrs, nowPrs] = [prs(done), prs(now)];
  const rest = (ls: Line[]) => ls.filter((l) => l.id && !linked.has(l.id)).map((l) => l.text);
  return {
    done: [...donePrs, ...rest(done)],
    now: [...capped(nowPrs), ...capped(rest(now))],
  };
}

/** The previous work day's start through today's, so Monday also covers the weekend. */
export function standupWindow(
  work: StandaloneTriageConfig["work_hours"],
  now: Date,
): { from: Date; to: Date } {
  const to = new Date(now);
  to.setHours(0, 0, 0, 0);
  const from = new Date(to);
  do from.setDate(from.getDate() - 1);
  while (work && !workDay(work, from));
  return { from, to };
}

export type StandupPr = {
  number: number;
  title: string;
  url: string;
  headRefName: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  reviewDecision: string | null;
  mergeStateStatus: string;
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
  repository: { name: string };
  author: { login?: string } | null;
  reviews: {
    nodes: { author: { login?: string } | null; state: string; submittedAt: string | null }[];
  };
};

const STANDUP_PR_FRAGMENT = `fragment StandupPrFields on PullRequest {
  number title url headRefName createdAt updatedAt mergedAt state isDraft reviewDecision
  mergeStateStatus
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  repository { name }
  author { login }
  reviews(last: 50) { nodes { author { login } state submittedAt } }
}`;

/** PRs in `repos` that `include` needs: mine and those I reviewed updated since `from`, and my
 * open ones, fetched via batched aliased GraphQL queries. */
export async function githubPrs(
  repos: string[],
  from: Date,
  include: Activity[],
  env: Env,
  run: typeof gh = gh,
) {
  const since = `updated:>=${from.toISOString().slice(0, 19)}+00:00`;
  const searches: [string, string][] = [
    ...(include.includes("opened") || include.includes("merged")
      ? ([["authored", `author:@me ${since}`]] as [string, string][])
      : []),
    ...(include.includes("reviewed")
      ? ([["reviewed", `reviewed-by:@me ${since}`]] as [string, string][])
      : []),
    ...(include.includes("open") || include.includes("opened")
      ? ([["open", "author:@me is:open"]] as [string, string][])
      : []),
  ];
  if (!repos.length || !searches.length) return { me: "", prs: [] };

  const maxSuffix = Math.max(...searches.map(([, s]) => ` is:pr ${s}`.length));
  const maxClause = Math.max(40, 240 - maxSuffix);
  const vars = searches.map(([k]) => `$${k}: String!`).join(", ");
  const fields = searches
    .map(
      ([k]) =>
        `  ${k}: search(query: $${k}, type: ISSUE, first: 100) { nodes { ...StandupPrFields } }`,
    )
    .join("\n");
  const query = `query (${vars}) {\n  viewer { login }\n${fields}\n}\n${STANDUP_PR_FRAGMENT}`;

  const batches = await Promise.all(
    repoBatches(repos, maxClause).map(async (batch) => {
      const clause = batch.map((r) => `repo:${r}`).join(" ");
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        ...searches.flatMap(([k, s]) => ["-f", `${k}=${clause} is:pr ${s}`]),
      ];
      return JSON.parse(await run(args, env)) as {
        data: { viewer: { login: string } } & Record<string, { nodes: StandupPr[] }>;
      };
    }),
  );

  const prs = new Map<string, StandupPr>();
  let me = "";
  for (const { data } of batches) {
    me = data.viewer.login;
    for (const [k] of searches) {
      for (const pr of data[k]?.nodes ?? []) if (pr.url) prs.set(pr.url, pr);
    }
  }
  return { me, prs: [...prs.values()] };
}

const VERDICT: Record<string, string> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
};

/** An open PR's state, blockers first. */
export function prStatus(p: StandupPr): string {
  const checks = p.commits.nodes[0]?.commit.statusCheckRollup?.state;
  if (p.isDraft) return "draft";
  if (p.reviewDecision === "CHANGES_REQUESTED") return "changes requested";
  if (checks === "FAILURE" || checks === "ERROR") return "checks failing";
  if (p.mergeStateStatus === "DIRTY") return "conflicts";
  if (p.mergeStateStatus === "CLEAN" || p.mergeStateStatus === "HAS_HOOKS") return "ready to merge";
  if (p.reviewDecision === "APPROVED") return "approved";
  return "awaiting review";
}

/** One line per PR: merged beats opened when both happened in the window, and a PR opened then
 * shows its status there instead of under now. Replies on my own PRs are reviews to GitHub, so
 * only others' PRs count as reviewed. */
export function prLines(
  me: string,
  prs: StandupPr[],
  from: Date,
  to: Date,
  include: Activity[],
): Report {
  const ref = (p: StandupPr) => `${p.repository.name}#${p.number} ${p.title}`;
  const pr = (text: string, p: StandupPr): Line => ({
    text: p.state === "OPEN" ? `${text} (${prStatus(p)})` : text,
    keys: ticketKeys(p.headRefName, p.title),
  });
  const mine = prs.filter((p) => p.author?.login === me);
  const merged = mine.filter((p) => within(p.mergedAt, from, to));
  const opened = mine.filter((p) => within(p.createdAt, from, to) && !merged.includes(p));
  const open = mine
    .filter((p) => p.state === "OPEN" && !(include.includes("opened") && opened.includes(p)))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const reviewed = prs.flatMap((p) => {
    if (p.author?.login === me) return [];
    const last = p.reviews.nodes
      .filter((r) => r.author?.login === me && within(r.submittedAt, from, to))
      .at(-1);
    const verdict = last && VERDICT[last.state] ? ` (${VERDICT[last.state]})` : "";
    return last ? [{ text: line("Reviewed", ref(p)) + verdict }] : [];
  });
  return {
    done: [
      ...(include.includes("merged") ? merged.map((p) => pr(line("Merged", ref(p)), p)) : []),
      ...(include.includes("opened") ? opened.map((p) => pr(line("Opened", ref(p)), p)) : []),
      ...(include.includes("reviewed") ? reviewed : []),
    ],
    now: include.includes("open") ? open.map((p) => pr(clip(ref(p), 60), p)) : [],
  };
}

type Started = { id: string; title: string; state: string };

/** Status changes, then in-progress issues not already among them. */
function issueReport(moved: Line[], started: Started[], include: Activity[]): Report {
  const ids = new Set(include.includes("issues") ? moved.map((l) => l.id) : []);
  return {
    done: include.includes("issues") ? moved : [],
    now: include.includes("in_progress")
      ? started
          .filter((i) => !ids.has(i.id))
          .map((i) => ({ text: `${line(i.id, i.title)} (${i.state})`, id: i.id, tag: i.state }))
      : [],
  };
}

/** A ticket whose status changed in the window, with where it ended up. */
const moveLine = (id: string, title: string, to: string): Line => ({
  text: `${line(id, title)} → ${to}`,
  id,
  tag: `→ ${to}`,
});

export type LinearIssue = {
  identifier: string;
  title: string;
  history: {
    nodes: { createdAt: string; toState: { name: string } | null }[];
  };
};

const LINEAR = `query ($since: DateTimeOrDuration!) {
  moved: issues(first: 100, filter: { assignee: { isMe: { eq: true } }, updatedAt: { gte: $since } }) {
    nodes { identifier title history(first: 50) { nodes { createdAt toState { name } } } }
  }
  started: issues(first: 50, orderBy: updatedAt, filter: { assignee: { isMe: { eq: true } }, state: { type: { eq: "started" } } }) {
    nodes { identifier title state { name } }
  }
}`;

/** Each issue whose status changed in the window, with where it ended up, keyed by identifier. */
export function linearMoves(issues: LinearIssue[], from: Date, to: Date): Line[] {
  return issues.flatMap((i) => {
    const moves = i.history.nodes
      .filter((h) => h.toState && within(h.createdAt, from, to))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const last = moves.at(-1)?.toState?.name;
    return last ? [moveLine(i.identifier, i.title, last)] : [];
  });
}

export type JiraIssue = {
  key: string;
  fields: { summary: string; status?: { name: string } };
  changelog?: {
    histories: { created: string; items: { field: string; toString: string | null }[] }[];
  };
};

/** Each issue whose status changed in the window, with where it ended up, keyed by issue key. */
export function jiraMoves(issues: JiraIssue[], from: Date, to: Date): Line[] {
  return issues.flatMap((i) => {
    const moves = (i.changelog?.histories ?? [])
      .filter((h) => within(h.created, from, to))
      .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
      .flatMap((h) => h.items.filter((it) => it.field === "status" && it.toString));
    const last = moves.at(-1)?.toString;
    return last ? [moveLine(i.key, i.fields.summary, last)] : [];
  });
}

async function jiraIssues(
  name: string,
  cfg: Config,
  env: Env,
  jql: string,
  expand?: string,
): Promise<JiraIssue[]> {
  const source = cfg.collectors.jira[name]!;
  const auth = jiraAuth(name, env);
  const issues: JiraIssue[] = [];
  let nextPageToken: string | undefined;
  do {
    const page = await jiraGet<{ issues: JiraIssue[]; nextPageToken?: string }>(
      source,
      auth,
      "/rest/api/2/search/jql",
      {
        method: "POST",
        body: JSON.stringify({
          jql,
          fields: ["summary", "status"],
          expand,
          maxResults: 50,
          nextPageToken,
        }),
      },
    );
    issues.push(...page.issues);
    nextPageToken = page.nextPageToken;
  } while (nextPageToken);
  return issues;
}

/** Applies an egress mode to a source's report: metadata_only keeps only counts, scrub_local
 * redacts each line. */
export function applyReportEgress(
  report: Report,
  mode: EgressMode,
  label: string,
  egress?: RelayEgress,
): Report {
  if (mode === "metadata_only") {
    const count = (n: number, what: string) => (n ? [{ text: `${label}: ${n} ${what}` }] : []);
    return { done: count(report.done.length, "done"), now: count(report.now.length, "open") };
  }
  if (mode !== "scrub_local") return report;
  const scrub = (l: Line): Line => ({
    ...l,
    text: scrubText(l.text, egress).text,
    ...(l.tag ? { tag: scrubText(l.tag, egress).text } : {}),
  });
  return { done: report.done.map(scrub), now: report.now.map(scrub) };
}

/** Reports per source, and the sources that couldn't be read. */
async function collect(cfg: Config, from: Date, to: Date, env: Env) {
  const egress = effectiveEgress(cfg.node);
  const active = hasActiveEgress(egress);
  const modeOf = (kind: string, source: string): EgressMode =>
    active ? resolveEgressMode(egress, { kind, source }) : "allow";
  const st = cfg.standalone_triage;
  const picked = (
    st.standup.sources ??
    STANDUP_KINDS.flatMap((k) => Object.keys(cfg.collectors[k]).map((n) => `${k}/${n}`))
  )
    .map((id) => id.split("/") as [(typeof STANDUP_KINDS)[number], string])
    .filter(([k, n]) => modeOf(k, n) !== "block");
  const { include } = st.standup;
  const tasks: [string, () => Promise<Report>][] = [];
  const prActivity: Activity[] = ["opened", "merged", "reviewed", "open"];
  const scoped = (kind: string, name: string, task: () => Promise<Report>) => async () =>
    applyReportEgress(await task(), modeOf(kind, name), `${kind}/${name}`, egress);
  // GitHub sources are fetched together per egress mode so repos shared by sources stay deduped.
  const githubModes = new Map<EgressMode, string[]>();
  for (const [k, n] of picked) {
    if (k !== "github") continue;
    const mode = modeOf(k, n);
    githubModes.set(mode, [...(githubModes.get(mode) ?? []), n]);
  }
  if (include.some((a) => prActivity.includes(a)))
    for (const [mode, names] of githubModes) {
      const repos = [...new Set(names.flatMap((n) => cfg.collectors.github[n]!.repos))];
      if (!repos.length) continue;
      tasks.push([
        "github",
        async () => {
          const { me, prs } = await githubPrs(repos, from, include, env);
          return applyReportEgress(prLines(me, prs, from, to, include), mode, "github", egress);
        },
      ]);
    }
  if (include.includes("issues") || include.includes("in_progress"))
    for (const [kind, name] of picked) {
      if (kind === "linear")
        tasks.push([
          `linear/${name}`,
          scoped("linear", name, async () => {
            const { moved, started } = await linearQuery<{
              moved: { nodes: LinearIssue[] };
              started: { nodes: { identifier: string; title: string; state: { name: string } }[] };
            }>(linearKey(name, env), LINEAR, { since: from.toISOString() });
            return issueReport(
              linearMoves(moved.nodes, from, to),
              started.nodes.map((i) => ({ id: i.identifier, title: i.title, state: i.state.name })),
              include,
            );
          }),
        ]);
      if (kind === "jira")
        tasks.push([
          `jira/${name}`,
          scoped("jira", name, async () => {
            // Relative JQL dates avoid the profile time zone that absolute ones are read in.
            const minutes = Math.ceil((Date.now() - from.getTime()) / 60_000) + 1;
            const [moved, started] = await Promise.all([
              jiraIssues(name, cfg, env, `assignee = currentUser() AND updated >= -${minutes}m`, "changelog"),
              include.includes("in_progress")
                ? jiraIssues(name, cfg, env, `assignee = currentUser() AND statusCategory = "In Progress" ORDER BY updated DESC`)
                : [],
            ]); // prettier-ignore
            return issueReport(
              jiraMoves(moved, from, to),
              started.map((i) => ({
                id: i.key,
                title: i.fields.summary,
                state: i.fields.status?.name ?? "In Progress",
              })),
              include,
            );
          }),
        ]);
    }
  const results = await Promise.allSettled(tasks.map(([, run]) => run()));
  const failed: string[] = [];
  const reports = results.flatMap((r, i) => {
    if (r.status === "fulfilled") return [r.value];
    console.error(`${tasks[i]![0]}: ${message(r.reason)}`);
    failed.push(tasks[i]![0]);
    return [];
  });
  return {
    tasks: tasks.length,
    ...consolidate(
      reports.flatMap((r) => r.done),
      reports.flatMap((r) => r.now),
    ),
    failed,
  };
}

export type StandupJson = {
  status: "ok" | "noop";
  reason?: string;
  title?: string;
  window?: { from: string; to: string };
  done: string[];
  now: string[];
  failed: string[];
};

export function parseStandupArgs(
  args: string[],
): { dryRun: boolean; json: boolean } | { error: string } {
  if (args.some((a) => a !== "--dry-run" && a !== "--json")) {
    return { error: "usage: bun src/standup.ts [--dry-run] [--json]" };
  }
  return { dryRun: args.includes("--dry-run"), json: args.includes("--json") };
}

export type FetchStandupOptions = {
  root?: string;
  now?: Date;
  env?: Env;
  /** Skip the work-day check so on-demand queries work any day. */
  ignoreWorkHours?: boolean;
  collectFn?: typeof collect;
};

/** Builds the standup for the previous work day without printing or notifying. Used by the CLI
 * (`runStandup`) and `watch-mcp.ts`. */
export async function fetchStandup(opts: FetchStandupOptions = {}): Promise<StandupJson> {
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const cfg = loadConfig(root);
  const now = opts.now ?? new Date();
  const noop = (reason: string, rest: Partial<StandupJson> = {}): StandupJson => ({
    status: "noop",
    reason,
    done: [],
    now: [],
    failed: [],
    ...rest,
  });

  if (
    !opts.ignoreWorkHours &&
    cfg.standalone_triage.work_hours &&
    !workDay(cfg.standalone_triage.work_hours, now)
  ) {
    return noop("not a work day");
  }
  const { from, to } = standupWindow(cfg.standalone_triage.work_hours, now);
  const window = { from: from.toISOString(), to: to.toISOString() };
  const {
    tasks,
    done,
    now: open,
    failed,
  } = await (opts.collectFn ?? collect)(cfg, from, to, opts.env ?? process.env);
  if (tasks === 0) return noop("no github, linear, or jira source", { window });
  if (done.length === 0 && open.length === 0) {
    if (failed.length) throw new Error(`couldn't read ${failed.join(", ")}`);
    return noop("nothing to report", { window, failed });
  }
  const day = from.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return { status: "ok", title: `Standup: ${day}`, window, done, now: open, failed };
}

export async function runStandup(opts: {
  dryRun: boolean;
  json?: boolean;
  root?: string;
  now?: Date;
  env?: Env;
  collectFn?: typeof collect;
  notifyFn?: typeof notify;
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<number> {
  const { dryRun, json = false } = opts;
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const env = opts.env ?? process.env;
  const cfg = loadConfig(root);
  const now = opts.now ?? new Date();
  const emitJson = (payload: StandupJson) => console.log(JSON.stringify(payload, null, 2));
  const log = (msg: string) => (json ? console.error(msg) : console.log(msg));

  const result = await fetchStandup({ root, now, env, collectFn: opts.collectFn });
  if (result.status === "noop") {
    if (json) emitJson(result);
    else
      console.log(
        result.reason === "nothing to report" ? result.reason : `${result.reason}; skipping`,
      );
    return NOOP;
  }
  const { title, done, now: open, failed } = result;
  const rawBody = [
    ...done,
    ...(open.length ? ["Now:", ...open] : []),
    ...(failed.length ? [`Couldn't read ${failed.join(", ")}`] : []),
  ].join("\n");
  const body = clip(rawBody, 900);
  if (json) emitJson(result);
  else console.log(`\n${title}\n${body}\n`);
  const lease = readLease(root, now.getTime(), { cleanup: !dryRun });
  const spoolPushActive = isSpoolPushActive(cfg.upstream, lease);
  const endpoint = spoolPushActive ? relayInboxUrl(cfg.upstream) : undefined;
  const argv = tellArgv(root, cfg.standalone_triage.notify, "low", title!, body);
  if (dryRun) {
    if (!json) {
      if (spoolPushActive && endpoint) {
        console.log(`would spool standup to ${safeRelayUrl(endpoint)}`);
      } else {
        console.log(`would run: ${argv.slice(0, -1).join(" ")} <standup>`);
      }
    }
    return failed.length ? 1 : 0;
  }
  if (spoolPushActive) {
    const event = buildBriefingInboxEvent({
      node: cfg.node,
      kind: "standup",
      dateKey: formatLocalDate(now),
      title: title!,
      body: rawBody,
      tags: ["watch", "standup"],
    });
    const res = await spoolAndDrainEvent({
      root,
      upstream: cfg.upstream,
      event,
      env,
      now: now.getTime(),
      ...(opts.fetchFn ? { fetchImpl: opts.fetchFn } : {}),
    });
    if (res.missingToken) {
      console.warn(`standup: spool push skipped: missing bearer token in env ${res.missingToken}`);
      return 1;
    }
    if (res.delivered > 0 && res.endpoint) {
      log(
        `standup: delivered ${res.delivered} event(s) to ${safeRelayUrl(res.endpoint)} (${res.pending} pending)`,
      );
    } else if (res.failed && res.error) {
      console.warn(`standup: ${res.error} (spooled for retry)`);
    } else if (!res.enqueued && res.endpoint) {
      log(`standup: already spooled for ${safeRelayUrl(res.endpoint)}`);
    }
    return failed.length ? 1 : 0;
  }
  if (!json && lease) {
    console.log("standup: suppressed by active consumer lease");
    return failed.length ? 1 : 0;
  }
  const { delivered, detail } = await (opts.notifyFn ?? notify)(argv, {
    upstream: cfg.upstream,
  });
  log(`tell: ${detail}`);
  return delivered && !failed.length ? 0 : 1;
}

if (import.meta.main) {
  const parsed = parseStandupArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  runStandup(parsed).then(
    (code) => process.exit(code),
    (e) => {
      console.error(message(e));
      process.exit(1);
    },
  );
}
