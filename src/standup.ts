/**
 * Morning standup: one quiet notification listing the previous work day's PRs opened, merged, and
 * reviewed in the configured GitHub repos and status changes on Linear and Jira issues assigned to
 * me, then what's open now: my PRs with their status and my in-progress issues. Exit codes match main.ts: 0 notified, 78 (Noon noop) nothing to report or not a work day,
 * 1 failure, including a source that couldn't be read after notifying the rest.
 */
import { resolve } from "node:path";
import { type Config, loadConfig, STANDUP_KINDS, workDay } from "./config";
import { clip } from "./llm";
import { notify, tellArgv } from "./notify";
import { gh } from "./sources/github";
import { jiraAuth, jiraGet } from "./sources/jira";
import { linearKey, linearQuery } from "./sources/linear";

const NOOP = 78;
type Env = Record<string, string | undefined>;
type Activity = Config["standup"]["include"][number];

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const within = (at: string | null | undefined, from: Date, to: Date) => {
  const ms = at ? Date.parse(at) : NaN;
  return ms >= from.getTime() && ms < to.getTime();
};
const line = (prefix: string, title: string) => `${prefix} ${clip(title, 60)}`;
const NOW_MAX = 5;

/** What one source reports: the previous work day's lines, and what's open now. */
export type Report = { done: string[]; now: string[] };

/** At most NOW_MAX lines, then how many more. */
const capped = (lines: string[]) =>
  lines.length > NOW_MAX ? [...lines.slice(0, NOW_MAX), `+${lines.length - NOW_MAX} more`] : lines;

/** The previous work day's start through today's, so Monday also covers the weekend. */
export function standupWindow(work: Config["work_hours"], now: Date): { from: Date; to: Date } {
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

const PRS = `query ($q: String!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url createdAt updatedAt mergedAt state isDraft reviewDecision mergeStateStatus
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        repository { name }
        author { login }
        reviews(last: 50) { nodes { author { login } state submittedAt } }
      }
    }
  }
}`;

/** PRs in `repos` that `include` needs: mine and those I reviewed updated since `from`, and my
 * open ones. */
async function githubPrs(repos: string[], from: Date, include: Activity[], env: Env) {
  const since = `updated:>=${from.toISOString().slice(0, 19)}+00:00`;
  const searches = [
    ...(include.includes("opened") || include.includes("merged") ? [`author:@me ${since}`] : []),
    ...(include.includes("reviewed") ? [`reviewed-by:@me ${since}`] : []),
    ...(include.includes("open") || include.includes("opened") ? ["author:@me is:open"] : []),
  ];
  const prs = new Map<string, StandupPr>();
  let me = "";
  for (const repo of repos)
    for (const search of searches) {
      const q = `repo:${repo} is:pr ${search}`;
      const out = await gh(["api", "graphql", "-f", `query=${PRS}`, "-f", `q=${q}`], env);
      const { data } = JSON.parse(out) as {
        data: { viewer: { login: string }; search: { nodes: StandupPr[] } };
      };
      me = data.viewer.login;
      for (const pr of data.search.nodes) if (pr.url) prs.set(pr.url, pr);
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
  const withStatus = (l: string, p: StandupPr) =>
    p.state === "OPEN" ? `${l} (${prStatus(p)})` : l;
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
    return last
      ? [line("Reviewed", ref(p)) + (VERDICT[last.state] ? ` (${VERDICT[last.state]})` : "")]
      : [];
  });
  return {
    done: [
      ...(include.includes("merged") ? merged.map((p) => line("Merged", ref(p))) : []),
      ...(include.includes("opened")
        ? opened.map((p) => withStatus(line("Opened", ref(p)), p))
        : []),
      ...(include.includes("reviewed") ? reviewed : []),
    ],
    now: include.includes("open") ? capped(open.map((p) => withStatus(clip(ref(p), 60), p))) : [],
  };
}

type Started = { id: string; title: string; state: string };

/** Status changes, then in-progress issues not already among them. */
function issueReport(moved: [string, string][], started: Started[], include: Activity[]): Report {
  const ids = new Set(include.includes("issues") ? moved.map(([id]) => id) : []);
  return {
    done: include.includes("issues") ? moved.map(([, l]) => l) : [],
    now: include.includes("in_progress")
      ? capped(
          started.filter((i) => !ids.has(i.id)).map((i) => `${line(i.id, i.title)} (${i.state})`),
        )
      : [],
  };
}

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
export function linearMoves(issues: LinearIssue[], from: Date, to: Date): [string, string][] {
  return issues.flatMap((i) => {
    const moves = i.history.nodes
      .filter((h) => h.toState && within(h.createdAt, from, to))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const last = moves.at(-1)?.toState?.name;
    return last ? [[i.identifier, `${line(i.identifier, i.title)} → ${last}`]] : [];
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
export function jiraMoves(issues: JiraIssue[], from: Date, to: Date): [string, string][] {
  return issues.flatMap((i) => {
    const moves = (i.changelog?.histories ?? [])
      .filter((h) => within(h.created, from, to))
      .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
      .flatMap((h) => h.items.filter((it) => it.field === "status" && it.toString));
    const last = moves.at(-1)?.toString;
    return last ? [[i.key, `${line(i.key, i.fields.summary)} → ${last}`]] : [];
  });
}

async function jiraIssues(
  name: string,
  cfg: Config,
  env: Env,
  jql: string,
  expand?: string,
): Promise<JiraIssue[]> {
  const source = cfg.sources.jira[name]!;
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

/** Reports per source, and the sources that couldn't be read. */
async function collect(cfg: Config, from: Date, to: Date, env: Env) {
  const picked = (cfg.standup.sources ?? STANDUP_KINDS.flatMap((k) => Object.keys(cfg.sources[k]).map((n) => `${k}/${n}`)))
    .map((id) => id.split("/") as [(typeof STANDUP_KINDS)[number], string]); // prettier-ignore
  const { include } = cfg.standup;
  const tasks: [string, () => Promise<Report>][] = [];
  const repos = [
    ...new Set(picked.flatMap(([k, n]) => (k === "github" ? cfg.sources.github[n]!.repos : []))),
  ];
  const prActivity: Activity[] = ["opened", "merged", "reviewed", "open"];
  if (repos.length && include.some((a) => prActivity.includes(a)))
    tasks.push([
      "github",
      async () => {
        const { me, prs } = await githubPrs(repos, from, include, env);
        return prLines(me, prs, from, to, include);
      },
    ]);
  if (include.includes("issues") || include.includes("in_progress"))
    for (const [kind, name] of picked) {
      if (kind === "linear")
        tasks.push([
          `linear/${name}`,
          async () => {
            const { moved, started } = await linearQuery<{
              moved: { nodes: LinearIssue[] };
              started: { nodes: { identifier: string; title: string; state: { name: string } }[] };
            }>(linearKey(name, env), LINEAR, { since: from.toISOString() });
            return issueReport(
              linearMoves(moved.nodes, from, to),
              started.nodes.map((i) => ({ id: i.identifier, title: i.title, state: i.state.name })),
              include,
            );
          },
        ]);
      if (kind === "jira")
        tasks.push([
          `jira/${name}`,
          async () => {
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
          },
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
    done: reports.flatMap((r) => r.done),
    now: reports.flatMap((r) => r.now),
    failed,
  };
}

async function main(dryRun: boolean): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const cfg = loadConfig(root);
  const now = new Date();
  if (cfg.work_hours && !workDay(cfg.work_hours, now)) {
    console.log("not a work day; skipping");
    return NOOP;
  }
  const { from, to } = standupWindow(cfg.work_hours, now);
  const { tasks, done, now: open, failed } = await collect(cfg, from, to, process.env);
  if (tasks === 0) {
    console.log("no github, linear, or jira source; skipping");
    return NOOP;
  }
  if (done.length === 0 && open.length === 0) {
    if (failed.length) throw new Error(`couldn't read ${failed.join(", ")}`);
    console.log("nothing to report");
    return NOOP;
  }
  const day = from.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const title = `Standup: ${day}`;
  const body = clip(
    [
      ...done,
      ...(open.length ? ["Now:", ...open] : []),
      ...(failed.length ? [`Couldn't read ${failed.join(", ")}`] : []),
    ].join("\n"),
    900,
  );
  console.log(`\n${title}\n${body}\n`);
  const argv = tellArgv(root, cfg.notify, "low", title, body);
  if (dryRun) {
    console.log(`would run: ${argv.slice(0, -1).join(" ")} <standup>`);
    return failed.length ? 1 : 0;
  }
  const { delivered, detail } = await notify(argv);
  console.log(`tell: ${detail}`);
  return delivered && !failed.length ? 0 : 1;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--dry-run")) {
    console.error("usage: bun src/standup.ts [--dry-run]");
    process.exit(2);
  }
  main(args.includes("--dry-run")).then(
    (code) => process.exit(code),
    (e) => {
      console.error(message(e));
      process.exit(1);
    },
  );
}
