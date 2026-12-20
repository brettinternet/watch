import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import {
  type CollectorModule,
  type DoctorCheck,
  collectorRegistry,
  signalToNormalized,
} from "../contract";
import type { CollectCtx, Signal } from "../signal";
import type { Resolver } from "../resolver";

export const githubConfigSchema = z
  .object({
    repos: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, "use owner/repo")).min(1),
    author: z.string().min(1).default("@me"),
    events: z
      .array(z.enum(["merged", "ready", "review", "ci_failed", "feedback"]))
      .min(1)
      .default(["merged"]),
    ...CommonSourceFields,
  })
  .strict();
export type GithubSource = z.infer<typeof githubConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    github: GithubSource;
  }
}

/** Maps scoped `GITHUB_<INSTANCE>_TOKEN` / `_HOST` onto `GH_TOKEN` / `GH_HOST` for `gh`. */
export function githubInstanceEnv(
  instance: string,
  env: Record<string, string>,
): Record<string, string> {
  const prefix = `GITHUB_${instance.toUpperCase()}_`;
  const out = { ...env };
  if (env[`${prefix}TOKEN`] && !out.GH_TOKEN) out.GH_TOKEN = env[`${prefix}TOKEN`]!;
  if (env[`${prefix}HOST`] && !out.GH_HOST) out.GH_HOST = env[`${prefix}HOST`]!;
  return out;
}

/** Runs `gh auth status` using the scoped env for a GitHub/Dependabot collector instance. */
export function ghAuthDoctorCheck(
  name: string,
  env: Record<string, string>,
  cwd: string,
): DoctorCheck {
  const p = Bun.spawnSync(["gh", "auth", "status"], { cwd, env, stdin: "ignore" });
  if (p.exitCode === 0) return { status: "ok", name, detail: "authenticated" };
  const out = `${p.stdout}${p.stderr}`.trim();
  return { status: "fail", name, detail: out.split("\n")[0] ?? `exit ${p.exitCode}` };
}

type Pr = {
  number: number;
  title: string;
  url: string;
  mergedAt: string | null;
  author: { login?: string } | null;
};

type BatchNode<T> = Partial<T> & { repository?: { nameWithOwner?: string } };

type StatusCheckContext = {
  name?: string | null;
  context?: string | null;
  conclusion?: string | null;
  state?: string | null;
  completedAt?: string | null;
  startedAt?: string | null;
  detailsUrl?: string | null;
  targetUrl?: string | null;
};

export type PrReview = {
  id?: string;
  author: { __typename?: string; login?: string } | null;
  state: string;
  body: string;
  submittedAt: string | null;
  url?: string;
  comments?: { totalCount?: number; nodes?: { body: string; url?: string }[] };
};

export type PrComment = {
  id?: string;
  author: { __typename?: string; login?: string } | null;
  body: string;
  createdAt: string;
  url?: string;
  isMinimized?: boolean;
};

type GraphqlMinePr = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  isDraft?: boolean;
  author: { login?: string } | null;
  mergeStateStatus?: string;
  latestReviews?: { nodes: { state: string; submittedAt: string | null }[] };
  commits?: {
    nodes: {
      commit: {
        statusCheckRollup: {
          contexts: { nodes: StatusCheckContext[] };
        } | null;
      };
    }[];
  };
  reviews?: { nodes: PrReview[] };
  comments?: { nodes: PrComment[] };
};

type CollectResponse = {
  data: {
    viewer?: { login: string };
    merged?: { nodes: BatchNode<Pr>[] };
    mine?: { nodes: BatchNode<GraphqlMinePr>[] };
    review?: { nodes: BatchNode<ReviewPr>[] };
  };
};

export type OpenPr = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  isDraft?: boolean;
  author: { login?: string } | null;
  mergeStateStatus: string;
  latestReviews: { state: string; submittedAt: string }[];
  statusCheckRollup: {
    name?: string;
    context?: string;
    conclusion?: string;
    state?: string;
    completedAt?: string;
    startedAt?: string;
    detailsUrl?: string;
    targetUrl?: string;
  }[];
  reviews?: PrReview[];
  comments?: PrComment[];
};

export type ReviewPr = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  isDraft: boolean;
  author: { login?: string } | null;
  timelineItems: {
    nodes: { createdAt: string; requestedReviewer: { login?: string } | null }[];
  };
};

const MERGED_FIELD = `merged: search(query: $mergedQ, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url mergedAt
        author { login }
        repository { nameWithOwner }
      }
    }
  }`;

function mineField(opts: { ready: boolean; ciFailed: boolean; feedback: boolean }): string {
  const parts = [
    "number title url createdAt isDraft",
    "author { login }",
    "repository { nameWithOwner }",
    ...(opts.ready
      ? ["mergeStateStatus", "latestReviews(first: 100) { nodes { state submittedAt } }"]
      : []),
    ...(opts.ready || opts.ciFailed
      ? [
          `commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(last: 100) {
                  nodes {
                    ... on CheckRun { name conclusion completedAt startedAt detailsUrl }
                    ... on StatusContext { context state startedAt: createdAt targetUrl }
                  }
                }
              }
            }
          }
        }`,
        ]
      : []),
    ...(opts.feedback
      ? [
          `reviews(last: 20) {
          nodes {
            id state body submittedAt url
            author { __typename login }
            comments(first: 5) { totalCount nodes { body url } }
          }
        }`,
          `comments(last: 20) {
          nodes {
            id body createdAt url isMinimized
            author { __typename login }
          }
        }`,
        ]
      : []),
  ];
  return `mine: search(query: $mineQ, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        ${parts.join("\n        ")}
      }
    }
  }`;
}

const REVIEW_FIELD = `review: search(query: $reviewQ, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url createdAt isDraft
        author { login }
        repository { nameWithOwner }
        timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT]) {
          nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
        }
      }
    }
  }`;

/** Splits `repos` into batches whose `repo:` search clause stays within `maxChars`. */
export function repoBatches(repos: string[], maxChars = 160): string[][] {
  const batches: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const repo of repos) {
    const tokenLen = `repo:${repo}`.length;
    const add = tokenLen + (cur.length ? 1 : 0);
    if (cur.length && len + add > maxChars) {
      batches.push(cur);
      cur = [repo];
      len = tokenLen;
    } else {
      cur.push(repo);
      len += add;
    }
  }
  if (cur.length) batches.push(cur);
  return batches;
}

const toOpenPr = (p: GraphqlMinePr): OpenPr => ({
  number: p.number,
  title: p.title,
  url: p.url,
  createdAt: p.createdAt,
  ...(p.isDraft !== undefined ? { isDraft: p.isDraft } : {}),
  author: p.author,
  mergeStateStatus: p.mergeStateStatus ?? "",
  latestReviews: (p.latestReviews?.nodes ?? []).map((r) => ({
    state: r.state,
    submittedAt: r.submittedAt ?? "",
  })),
  statusCheckRollup: (p.commits?.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []).map(
    (c) => ({
      ...(c.name ? { name: c.name } : {}),
      ...(c.context ? { context: c.context } : {}),
      ...(c.conclusion ? { conclusion: c.conclusion } : {}),
      ...(c.state ? { state: c.state } : {}),
      ...(c.completedAt ? { completedAt: c.completedAt } : {}),
      ...(c.startedAt ? { startedAt: c.startedAt } : {}),
      ...(c.detailsUrl ? { detailsUrl: c.detailsUrl } : {}),
      ...(c.targetUrl ? { targetUrl: c.targetUrl } : {}),
    }),
  ),
  ...(p.reviews ? { reviews: p.reviews.nodes } : {}),
  ...(p.comments ? { comments: p.comments.nodes } : {}),
});

/**
 * Merged, ready-to-merge, CI-failing, and feedback-bearing PRs matching `author`, plus open PRs
 * requesting my review, across the configured repos, via batched aliased GraphQL queries.
 */
export async function collectGithub(
  name: string,
  source: GithubSource,
  ctx: CollectCtx,
  run: typeof gh = gh,
): Promise<Signal[]> {
  const hasMerged = source.events.includes("merged");
  const hasReady = source.events.includes("ready");
  const hasCiFailed = source.events.includes("ci_failed");
  const hasFeedback = source.events.includes("feedback");
  const hasReview = source.events.includes("review");
  const hasMine = hasReady || hasCiFailed || hasFeedback;
  const needsViewer = hasReview || hasFeedback;
  if (!source.repos.length || (!hasMerged && !hasMine && !hasReview)) return [];

  const since = ctx.since.slice(0, 10); // gh search takes a date: merged:>=YYYY-MM-DD
  const suffixes = [
    ...(hasMerged ? [` is:pr is:merged author:${source.author} merged:>=${since}`] : []),
    ...(hasMine ? [` is:pr is:open author:${source.author}`] : []),
    ...(hasReview ? [" is:pr is:open user-review-requested:@me"] : []),
  ];
  const maxClause = Math.max(40, 240 - Math.max(...suffixes.map((s) => s.length)));
  const vars = [
    ...(hasMerged ? ["$mergedQ: String!"] : []),
    ...(hasMine ? ["$mineQ: String!"] : []),
    ...(hasReview ? ["$reviewQ: String!"] : []),
  ];
  const query = `query (${vars.join(", ")}) {\n${[
    ...(needsViewer ? ["  viewer { login }"] : []),
    ...(hasMerged ? [`  ${MERGED_FIELD}`] : []),
    ...(hasMine
      ? [`  ${mineField({ ready: hasReady, ciFailed: hasCiFailed, feedback: hasFeedback })}`]
      : []),
    ...(hasReview ? [`  ${REVIEW_FIELD}`] : []),
  ].join("\n")}\n}`;

  const canonicalRepo = new Map(source.repos.map((r) => [r.toLowerCase(), r]));
  const repoOf = (p: { repository?: { nameWithOwner?: string } }) => {
    const n = p.repository?.nameWithOwner;
    return n ? (canonicalRepo.get(n.toLowerCase()) ?? n) : undefined;
  };

  const perBatch = await Promise.all(
    repoBatches(source.repos, maxClause).map(async (batch) => {
      const clause = batch.map((r) => `repo:${r}`).join(" ");
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        ...(hasMerged
          ? ["-f", `mergedQ=${clause} is:pr is:merged author:${source.author} merged:>=${since}`]
          : []),
        ...(hasMine ? ["-f", `mineQ=${clause} is:pr is:open author:${source.author}`] : []),
        ...(hasReview ? ["-f", `reviewQ=${clause} is:pr is:open user-review-requested:@me`] : []),
      ];
      const { data } = JSON.parse(await run(args, ctx.env)) as CollectResponse;
      const signals: Signal[] = [];
      for (const p of data.merged?.nodes ?? []) {
        const repo = repoOf(p);
        if (p.number && repo) signals.push(...prsToSignals(name, repo, [p as Pr]));
      }
      for (const p of data.mine?.nodes ?? []) {
        const repo = repoOf(p);
        if (!p.number || !repo) continue;
        const open = toOpenPr(p as GraphqlMinePr);
        if (hasReady) signals.push(...readyPrsToSignals(name, repo, [open]));
        if (hasCiFailed) signals.push(...ciFailedPrsToSignals(name, repo, [open]));
        if (hasFeedback)
          signals.push(
            ...feedbackPrsToSignals(name, repo, data.viewer?.login ?? "", ctx.since, [open]),
          );
      }
      if (hasReview && data.viewer?.login) {
        for (const p of data.review?.nodes ?? []) {
          const repo = repoOf(p);
          if (p.number && repo)
            signals.push(...reviewPrsToSignals(name, repo, data.viewer.login, [p as ReviewPr]));
        }
      }
      return signals;
    }),
  );
  return perBatch.flat();
}

/** Runs `gh` and returns its stdout; a nonzero exit throws with the end of stderr. */
export async function gh(
  args: string[],
  env: CollectCtx["env"],
  opts?: { allowPartial?: boolean; stdin?: string },
): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], {
    env,
    ...(opts?.stdin !== undefined ? { stdin: new Blob([opts.stdin]) } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    if (opts?.allowPartial && out.trim().startsWith("{")) return out;
    throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${err.trim().slice(-300)}`);
  }
  return out;
}

export function prsToSignals(name: string, repo: string, prs: Pr[]): Signal[] {
  return prs
    .filter((p): p is Pr & { mergedAt: string } => Boolean(p.mergedAt))
    .map((p) => ({
      key: `${name}:${repo}:#${p.number}`,
      source: name,
      kind: "github",
      channel: repo,
      ts: (Date.parse(p.mergedAt) / 1000).toFixed(3),
      time: p.mergedAt,
      author: p.author?.login ?? "unknown",
      text: `Merged: ${p.title} — ${p.url}`,
      url: p.url,
    }));
}

/**
 * Open PRs GitHub reports mergeable with every required check and review passing. GitHub has no
 * "became ready" time, so `ts` is the latest approval or check result, which stays put while the
 * PR stays ready and moves when a new push or review readies it again. Each PR is its own cursor
 * stream, since one can become ready after a newer one.
 */
export function readyPrsToSignals(name: string, repo: string, prs: OpenPr[]): Signal[] {
  return prs
    .filter((p) => p.mergeStateStatus === "CLEAN" || p.mergeStateStatus === "HAS_HOOKS")
    .map((p) => {
      const times = [
        p.createdAt,
        ...p.latestReviews.filter((r) => r.state === "APPROVED").map((r) => r.submittedAt),
        ...p.statusCheckRollup.map((c) => c.completedAt || c.startedAt || ""),
      ].map(Date.parse);
      const ms = Math.max(...times.filter((t) => !Number.isNaN(t)));
      return {
        key: `${name}:${repo}:#${p.number}:ready:${ms}`,
        source: name,
        kind: "github",
        channel: repo,
        stream: `${repo}#${p.number}:ready`,
        ts: (ms / 1000).toFixed(3),
        time: new Date(ms).toISOString(),
        author: p.author?.login ?? "unknown",
        text: `Ready to merge: ${p.title} — ${p.url}`,
        url: p.url,
      };
    });
}

const CI_FAILED = new Set(["FAILURE", "TIMED_OUT", "ERROR", "STARTUP_FAILURE", "ACTION_REQUIRED"]);

const FEEDBACK_EXCERPT = 240;

const excerpt = (body: string, max = FEEDBACK_EXCERPT) => {
  const text = plain(body);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

/**
 * Non-draft open PRs whose latest commit has failing checks. Keyed by the latest failing check's
 * timestamp so an unchanged red PR does not repeat while a later failing push notifies again.
 */
export function ciFailedPrsToSignals(name: string, repo: string, prs: OpenPr[]): Signal[] {
  const out: Signal[] = [];
  for (const p of prs) {
    if (p.isDraft) continue;
    const failing = p.statusCheckRollup.filter((c) => CI_FAILED.has(c.conclusion ?? c.state ?? ""));
    if (!failing.length) continue;
    const times = failing
      .map((c) => c.completedAt || c.startedAt || "")
      .map(Date.parse)
      .filter((t) => !Number.isNaN(t));
    const ms = times.length ? Math.max(...times) : Date.parse(p.createdAt);
    if (Number.isNaN(ms)) continue;
    const names = [...new Set(failing.map((c) => c.name ?? c.context ?? "check"))];
    const listed =
      names.length > FAILED_NAMES
        ? `${names.slice(0, FAILED_NAMES).join(", ")} +${names.length - FAILED_NAMES} more`
        : names.join(", ");
    out.push({
      key: `${name}:${repo}:#${p.number}:ci_failed:${ms}`,
      source: name,
      kind: "github",
      channel: repo,
      stream: `${repo}#${p.number}:ci_failed`,
      ts: (ms / 1000).toFixed(3),
      time: new Date(ms).toISOString(),
      author: p.author?.login ?? "unknown",
      text: `CI failed: ${p.title} (${listed}) — ${p.url}`,
      url: p.url,
    });
  }
  return out;
}

/**
 * Non-self reviews (CHANGES_REQUESTED or COMMENTED with body/inline comments) and issue comments
 * on open PRs newer than `since`. Preserves `bot: true` when the author is a GitHub Bot.
 */
export function feedbackPrsToSignals(
  name: string,
  repo: string,
  me: string,
  since: string,
  prs: OpenPr[],
): Signal[] {
  const sinceMs = Date.parse(since);
  const isMe = (login?: string) => Boolean(me && login && login.toLowerCase() === me.toLowerCase());
  const out: Signal[] = [];

  for (const p of prs) {
    const items: Signal[] = [];
    for (const r of p.reviews ?? []) {
      if (!r.submittedAt || isMe(r.author?.login)) continue;
      if (r.state !== "CHANGES_REQUESTED" && r.state !== "COMMENTED") continue;
      const ms = Date.parse(r.submittedAt);
      if (Number.isNaN(ms) || (!Number.isNaN(sinceMs) && ms < sinceMs)) continue;

      const body = excerpt(r.body);
      const inlineNode = r.comments?.nodes?.find((c) => plain(c.body));
      const inline = inlineNode ? excerpt(inlineNode.body) : "";
      const inlineCount = r.comments?.totalCount ?? r.comments?.nodes?.length ?? 0;
      if (r.state === "COMMENTED" && !body && !inline && inlineCount === 0) continue;

      const summary =
        body ||
        inline ||
        (inlineCount > 0
          ? `${inlineCount} inline ${inlineCount === 1 ? "comment" : "comments"}`
          : "");
      const url = r.url || inlineNode?.url || p.url;
      const text =
        r.state === "CHANGES_REQUESTED"
          ? summary
            ? `Changes requested on PR #${p.number} "${p.title}": ${summary} — ${url}`
            : `Changes requested on PR #${p.number} "${p.title}" — ${url}`
          : `Review comment on PR #${p.number} "${p.title}": ${summary} — ${url}`;
      items.push({
        key: `${name}:${repo}:#${p.number}:feedback:${r.id ?? `review:${ms}`}`,
        source: name,
        kind: "github",
        channel: repo,
        stream: `${repo}#${p.number}:feedback`,
        ts: (ms / 1000).toFixed(3),
        time: new Date(ms).toISOString(),
        author: r.author?.login ?? "unknown",
        to: "me",
        text,
        url,
        ...(r.author?.__typename === "Bot" ? { bot: true as const } : {}),
      });
    }

    for (const c of p.comments ?? []) {
      if (c.isMinimized || isMe(c.author?.login)) continue;
      const ms = Date.parse(c.createdAt);
      if (Number.isNaN(ms) || (!Number.isNaN(sinceMs) && ms < sinceMs)) continue;
      const summary = excerpt(c.body);
      if (!summary) continue;
      const url = c.url || p.url;
      items.push({
        key: `${name}:${repo}:#${p.number}:feedback:${c.id ?? `comment:${ms}`}`,
        source: name,
        kind: "github",
        channel: repo,
        stream: `${repo}#${p.number}:feedback`,
        ts: (ms / 1000).toFixed(3),
        time: new Date(ms).toISOString(),
        author: c.author?.login ?? "unknown",
        to: "me",
        text: `Comment on PR #${p.number} "${p.title}": ${summary} — ${url}`,
        url,
        ...(c.author?.__typename === "Bot" ? { bot: true as const } : {}),
      });
    }

    items.sort((a, b) => a.time.localeCompare(b.time));
    out.push(...items);
  }
  return out;
}

/**
 * Open PRs that request my review directly; team requests are left out. `ts` is the latest
 * request of me, so a PR opened long ago, or re-requested after my review, still arrives as new.
 * Each PR is its own cursor stream, which follow-ups also use to see when the request is gone.
 */
export function reviewPrsToSignals(
  name: string,
  repo: string,
  me: string,
  prs: ReviewPr[],
): Signal[] {
  return prs
    .filter((p) => !p.isDraft)
    .map((p) => {
      const requests = p.timelineItems.nodes.filter((e) => e.requestedReviewer?.login === me);
      // A request older than the last 100 timeline events falls back to the PR's creation.
      const ms = Date.parse(requests.at(-1)?.createdAt ?? p.createdAt);
      return {
        key: `${name}:${repo}:#${p.number}:review:${ms}`,
        source: name,
        kind: "github",
        channel: repo,
        stream: `${repo}#${p.number}:review`,
        ts: (ms / 1000).toFixed(3),
        time: new Date(ms).toISOString(),
        author: p.author?.login ?? "unknown",
        text: `Review requested: ${p.title} — ${p.url}`,
        url: p.url,
      };
    });
}

/** What follow-ups need to see a PR handled: merged or closed, or reviewed by me, and when. */
export type PrOutcome = {
  state: "OPEN" | "MERGED" | "CLOSED";
  closedAt: string | null;
  viewerLatestReview: { submittedAt: string } | null;
};

const OUTCOME = `query ($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $n) { state closedAt viewerLatestReview { submittedAt } }
  }
}`;

export async function prOutcome(
  repo: string,
  n: number,
  env: CollectCtx["env"],
): Promise<PrOutcome> {
  const [owner, name] = repo.split("/");
  const out = await gh(
    ["api", "graphql", "-f", `query=${OUTCOME}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `n=${n}`],
    env,
  ); // prettier-ignore
  return (JSON.parse(out) as { data: { repository: { pullRequest: PrOutcome } } }).data.repository
    .pullRequest;
}

export type PrState = {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  author: { login?: string } | null;
  updatedAt: string;
  reviewDecision: string;
  reviewRequests: { login?: string; slug?: string }[];
  latestReviews: { author: { login?: string } | null; state: string }[];
  statusCheckRollup: {
    name?: string; // a check run's
    context?: string; // a commit status's
    conclusion?: string;
    status?: string;
    state?: string;
  }[];
  additions: number;
  deletions: number;
  changedFiles: number;
  comments: {
    id: string;
    author: { login?: string } | null;
    body: string;
    createdAt: string;
    url: string;
    isMinimized: boolean;
  }[];
  reviews: {
    id: string;
    author: { login?: string } | null;
    body: string;
    state: string;
    submittedAt: string;
  }[];
};

let viewer: Promise<string> | undefined;
/** My login, to mark my own comments; empty when it can't be read, so nothing is marked. */
const viewerLogin = (env: CollectCtx["env"]) =>
  (viewer ??= gh(["api", "user", "--jq", ".login"], env).then(
    (out) => out.trim(),
    () => "",
  ));

/** A PR's current state and latest discussion for triage context, looked up on the LLM's request. */
export async function prState(
  name: string,
  repo: string,
  n: number,
  env: CollectCtx["env"],
): Promise<Signal[]> {
  const fields =
    "number,title,url,state,isDraft,author,updatedAt,reviewDecision,reviewRequests,latestReviews,statusCheckRollup,additions,deletions,changedFiles,comments,reviews";
  const [out, me] = await Promise.all([
    gh(["pr", "view", String(n), "--repo", repo, "--json", fields], env),
    viewerLogin(env),
  ]);
  return prStateToSignals(name, repo, JSON.parse(out) as PrState, me);
}

/** A PR in a configured repo, asked for as "owner/repo#N". */
export const resolvePr: Resolver = (want, item, cfg) => {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(want);
  if (!m) return [];
  const scope = Object.entries(cfg.collectors.github)
    .flatMap(([source, s]) =>
      s.repos
        .filter((r) => r.toLowerCase() === m[1]!.toLowerCase())
        .map((repo) => ({ source, repo })),
    )
    .at(-1);
  if (!scope) return [];
  const n = Number(m[2]);
  return [
    {
      for: item.ids[0]!,
      label: `${scope.repo}#${n}`,
      pr: `github:${scope.repo.toLowerCase()}#${n}`,
      fetch: ({ env }) => prState(scope.source, scope.repo, n, env),
    },
  ];
};

const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR"]);

const DISCUSSION = 3; // latest comments and reviews looked up with a PR
const FAILED_NAMES = 3; // failing checks named

/** Markdown without HTML tags or comments, as bots post them, on one line. */
const plain = (body: string) =>
  body
    .replace(/<!--[\s\S]*?-->|<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export function prStateToSignals(name: string, repo: string, p: PrState, me: string): Signal[] {
  const by = (state: string) =>
    p.latestReviews.filter((r) => r.state === state).map((r) => `@${r.author?.login ?? "?"}`);
  const checks = p.statusCheckRollup;
  const failed = checks
    .filter((c) => FAILED.has(c.conclusion ?? c.state ?? ""))
    .map((c) => c.name ?? c.context ?? "?");
  const status = [
    p.state.toLowerCase() + (p.isDraft ? " draft" : ""),
    ...(p.state === "OPEN" && p.reviewDecision
      ? [p.reviewDecision.toLowerCase().replace("_", " ")]
      : []),
    ...(p.reviewRequests.length
      ? [
          `review requested from ${p.reviewRequests.map((r) => (r.login ? `@${r.login}` : r.slug)).join(", ")}`,
        ]
      : []),
    ...(by("APPROVED").length ? [`approved by ${by("APPROVED").join(", ")}`] : []),
    ...(by("CHANGES_REQUESTED").length
      ? [`changes requested by ${by("CHANGES_REQUESTED").join(", ")}`]
      : []),
    ...(checks.length
      ? [
          failed.length
            ? `checks failing: ${failed.slice(0, FAILED_NAMES).join(", ")}${failed.length > FAILED_NAMES ? ` and ${failed.length - FAILED_NAMES} more` : ""}`
            : checks.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING")
              ? "checks running"
              : "checks passing",
        ]
      : []),
    `+${p.additions} −${p.deletions} in ${p.changedFiles} ${p.changedFiles === 1 ? "file" : "files"}`,
  ];
  const signal = (
    id: string,
    author: string | undefined,
    at: string,
    text: string,
    url: string,
  ) => ({
    key: `${name}:${repo}:#${p.number}:${id}`,
    source: name,
    kind: "github",
    channel: repo,
    ts: (Date.parse(at) / 1000).toFixed(3),
    time: at,
    author: author ?? "unknown",
    text,
    url,
  });
  const discussion = [
    ...p.comments
      .filter((c) => !c.isMinimized && plain(c.body))
      .map((c) =>
        signal(
          c.id,
          c.author?.login,
          c.createdAt,
          `comment on PR #${p.number}: ${plain(c.body)}`,
          c.url,
        ),
      ),
    ...p.reviews
      .filter((r) => plain(r.body))
      .map((r) =>
        signal(
          r.id,
          r.author?.login,
          r.submittedAt,
          `review (${r.state.toLowerCase().replace("_", " ")}) on PR #${p.number}: ${plain(r.body)}`,
          p.url,
        ),
      ),
  ]
    .sort((a, b) => a.time.localeCompare(b.time))
    .slice(-DISCUSSION)
    .map((s): Signal => (me && s.author === me ? { ...s, fromMe: true } : s));
  return [
    signal(
      "state",
      p.author?.login,
      p.updatedAt,
      `PR #${p.number} "${p.title}": ${status.join(" · ")} — ${p.url}`,
      p.url,
    ),
    ...discussion,
  ];
}

export const githubCollector: CollectorModule<GithubSource> = {
  kind: "github",
  configSchema: githubConfigSchema,
  secretEnvPrefix: "GITHUB_",
  requiredTools: ["gh"],
  async collect(ctx) {
    const signals = await collectGithub(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: githubInstanceEnv(ctx.instance, ctx.env),
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    return [ghAuthDoctorCheck("gh", githubInstanceEnv(ctx.instance, ctx.env), ctx.root)];
  },
};

collectorRegistry.register(githubCollector);
