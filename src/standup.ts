/**
 * Morning standup: one quiet notification listing the previous work day's PRs opened, merged, and
 * reviewed in the configured GitHub repos, and status changes on Linear and Jira issues assigned to
 * me. Exit codes match main.ts: 0 notified, 78 (Noon noop) nothing to report or not a work day,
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
  mergedAt: string | null;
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
        number title url createdAt mergedAt
        repository { name }
        author { login }
        reviews(last: 50) { nodes { author { login } state submittedAt } }
      }
    }
  }
}`;

/** My PRs and PRs I reviewed in `repos`, updated since `from`. */
async function githubPrs(repos: string[], from: Date, env: Env) {
  const since = `${from.toISOString().slice(0, 19)}+00:00`;
  const prs = new Map<string, StandupPr>();
  let me = "";
  for (const repo of repos)
    for (const who of ["author:@me", "reviewed-by:@me"]) {
      const q = `repo:${repo} is:pr ${who} updated:>=${since}`;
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

/** One line per PR: merged beats opened when both happened in the window. Replies on my own PRs
 * are reviews to GitHub, so only others' PRs count as reviewed. */
export function prLines(
  me: string,
  prs: StandupPr[],
  from: Date,
  to: Date,
  include: Activity[],
): string[] {
  const ref = (p: StandupPr) => `${p.repository.name}#${p.number} ${p.title}`;
  const mine = prs.filter((p) => p.author?.login === me);
  const merged = mine.filter((p) => within(p.mergedAt, from, to));
  const opened = mine.filter((p) => within(p.createdAt, from, to) && !merged.includes(p));
  const reviewed = prs.flatMap((p) => {
    if (p.author?.login === me) return [];
    const last = p.reviews.nodes
      .filter((r) => r.author?.login === me && within(r.submittedAt, from, to))
      .at(-1);
    return last
      ? [line("Reviewed", ref(p)) + (VERDICT[last.state] ? ` (${VERDICT[last.state]})` : "")]
      : [];
  });
  return [
    ...(include.includes("merged") ? merged.map((p) => line("Merged", ref(p))) : []),
    ...(include.includes("opened") ? opened.map((p) => line("Opened", ref(p))) : []),
    ...(include.includes("reviewed") ? reviewed : []),
  ];
}

export type LinearIssue = {
  identifier: string;
  title: string;
  history: {
    nodes: { createdAt: string; toState: { name: string } | null }[];
  };
};

const LINEAR = `query ($since: DateTimeOrDuration!) {
  issues(first: 100, filter: { assignee: { isMe: { eq: true } }, updatedAt: { gte: $since } }) {
    nodes { identifier title history(first: 50) { nodes { createdAt toState { name } } } }
  }
}`;

/** Each issue whose status changed in the window, with where it ended up. */
export function linearLines(issues: LinearIssue[], from: Date, to: Date): string[] {
  return issues.flatMap((i) => {
    const moves = i.history.nodes
      .filter((h) => h.toState && within(h.createdAt, from, to))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const last = moves.at(-1)?.toState?.name;
    return last ? [`${line(i.identifier, i.title)} → ${last}`] : [];
  });
}

export type JiraIssue = {
  key: string;
  fields: { summary: string };
  changelog?: {
    histories: { created: string; items: { field: string; toString: string | null }[] }[];
  };
};

/** Each issue whose status changed in the window, with where it ended up. */
export function jiraLines(issues: JiraIssue[], from: Date, to: Date): string[] {
  return issues.flatMap((i) => {
    const moves = (i.changelog?.histories ?? [])
      .filter((h) => within(h.created, from, to))
      .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
      .flatMap((h) => h.items.filter((it) => it.field === "status" && it.toString));
    const last = moves.at(-1)?.toString;
    return last ? [`${line(i.key, i.fields.summary)} → ${last}`] : [];
  });
}

async function jiraIssues(name: string, cfg: Config, from: Date, env: Env): Promise<JiraIssue[]> {
  const source = cfg.sources.jira[name]!;
  const auth = jiraAuth(name, env);
  // Relative JQL dates avoid the profile time zone that absolute ones are read in.
  const minutes = Math.ceil((Date.now() - from.getTime()) / 60_000) + 1;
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
          jql: `assignee = currentUser() AND updated >= -${minutes}m`,
          fields: ["summary"],
          expand: "changelog",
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

/** Report lines per source, and the sources that couldn't be read. */
async function collect(cfg: Config, from: Date, to: Date, env: Env) {
  const picked = (cfg.standup.sources ?? STANDUP_KINDS.flatMap((k) => Object.keys(cfg.sources[k]).map((n) => `${k}/${n}`)))
    .map((id) => id.split("/") as [(typeof STANDUP_KINDS)[number], string]); // prettier-ignore
  const { include } = cfg.standup;
  const tasks: [string, () => Promise<string[]>][] = [];
  const repos = [
    ...new Set(picked.flatMap(([k, n]) => (k === "github" ? cfg.sources.github[n]!.repos : []))),
  ];
  if (repos.length && include.some((a) => a !== "issues"))
    tasks.push([
      "github",
      async () => {
        const { me, prs } = await githubPrs(repos, from, env);
        return prLines(me, prs, from, to, include);
      },
    ]);
  if (include.includes("issues"))
    for (const [kind, name] of picked) {
      if (kind === "linear")
        tasks.push([
          `linear/${name}`,
          async () => {
            const { issues } = await linearQuery<{ issues: { nodes: LinearIssue[] } }>(
              linearKey(name, env),
              LINEAR,
              { since: from.toISOString() },
            );
            return linearLines(issues.nodes, from, to);
          },
        ]);
      if (kind === "jira")
        tasks.push([
          `jira/${name}`,
          async () => jiraLines(await jiraIssues(name, cfg, from, env), from, to),
        ]);
    }
  const results = await Promise.allSettled(tasks.map(([, run]) => run()));
  const failed: string[] = [];
  const lines = results.flatMap((r, i) => {
    if (r.status === "fulfilled") return r.value;
    console.error(`${tasks[i]![0]}: ${message(r.reason)}`);
    failed.push(tasks[i]![0]);
    return [];
  });
  return { tasks: tasks.length, lines, failed };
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
  const { tasks, lines, failed } = await collect(cfg, from, to, process.env);
  if (tasks === 0) {
    console.log("no github, linear, or jira source; skipping");
    return NOOP;
  }
  if (lines.length === 0) {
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
    [...lines, ...(failed.length ? [`Couldn't read ${failed.join(", ")}`] : [])].join("\n"),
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
