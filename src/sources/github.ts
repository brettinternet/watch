import type { GithubSource } from "../config";
import type { CollectCtx, Signal } from "../signal";
import type { Resolver } from "../verify";

type Pr = {
  number: number;
  title: string;
  url: string;
  mergedAt: string | null;
  author: { login?: string } | null;
};

type BatchNode<T> = Partial<T> & { repository?: { nameWithOwner?: string } };

type GraphqlReadyPr = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  author: { login?: string } | null;
  mergeStateStatus: string;
  latestReviews: { nodes: { state: string; submittedAt: string | null }[] };
  commits: {
    nodes: {
      commit: {
        statusCheckRollup: {
          contexts: { nodes: { completedAt?: string | null; startedAt?: string | null }[] };
        } | null;
      };
    }[];
  };
};

type CollectResponse = {
  data: {
    viewer?: { login: string };
    merged?: { nodes: BatchNode<Pr>[] };
    ready?: { nodes: BatchNode<GraphqlReadyPr>[] };
    review?: { nodes: BatchNode<ReviewPr>[] };
  };
};

export type OpenPr = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  author: { login?: string } | null;
  mergeStateStatus: string;
  latestReviews: { state: string; submittedAt: string }[];
  statusCheckRollup: { completedAt?: string; startedAt?: string }[];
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

const READY_FIELD = `ready: search(query: $readyQ, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url createdAt mergeStateStatus
        author { login }
        repository { nameWithOwner }
        latestReviews(first: 100) { nodes { state submittedAt } }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(last: 100) {
                  nodes {
                    ... on CheckRun { completedAt startedAt }
                    ... on StatusContext { startedAt: createdAt }
                  }
                }
              }
            }
          }
        }
      }
    }
  }`;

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

const toOpenPr = (p: GraphqlReadyPr): OpenPr => ({
  number: p.number,
  title: p.title,
  url: p.url,
  createdAt: p.createdAt,
  author: p.author,
  mergeStateStatus: p.mergeStateStatus,
  latestReviews: p.latestReviews.nodes.map((r) => ({
    state: r.state,
    submittedAt: r.submittedAt ?? "",
  })),
  statusCheckRollup: (p.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []).map(
    (c) => ({
      ...(c.completedAt ? { completedAt: c.completedAt } : {}),
      ...(c.startedAt ? { startedAt: c.startedAt } : {}),
    }),
  ),
});

/**
 * Merged and/or ready-to-merge PRs matching `author`, and open PRs requesting my review, across
 * the configured repos, via batched aliased GraphQL queries.
 */
export async function collectGithub(
  name: string,
  source: GithubSource,
  ctx: CollectCtx,
  run: typeof gh = gh,
): Promise<Signal[]> {
  const hasMerged = source.events.includes("merged");
  const hasReady = source.events.includes("ready");
  const hasReview = source.events.includes("review");
  if (!source.repos.length || (!hasMerged && !hasReady && !hasReview)) return [];

  const since = ctx.since.slice(0, 10); // gh search takes a date: merged:>=YYYY-MM-DD
  const suffixes = [
    ...(hasMerged ? [` is:pr is:merged author:${source.author} merged:>=${since}`] : []),
    ...(hasReady ? [` is:pr is:open author:${source.author}`] : []),
    ...(hasReview ? [" is:pr is:open user-review-requested:@me"] : []),
  ];
  const maxClause = Math.max(40, 240 - Math.max(...suffixes.map((s) => s.length)));
  const vars = [
    ...(hasMerged ? ["$mergedQ: String!"] : []),
    ...(hasReady ? ["$readyQ: String!"] : []),
    ...(hasReview ? ["$reviewQ: String!"] : []),
  ];
  const query = `query (${vars.join(", ")}) {\n${[
    ...(hasReview ? ["  viewer { login }"] : []),
    ...(hasMerged ? [`  ${MERGED_FIELD}`] : []),
    ...(hasReady ? [`  ${READY_FIELD}`] : []),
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
        ...(hasReady ? ["-f", `readyQ=${clause} is:pr is:open author:${source.author}`] : []),
        ...(hasReview ? ["-f", `reviewQ=${clause} is:pr is:open user-review-requested:@me`] : []),
      ];
      const { data } = JSON.parse(await run(args, ctx.env)) as CollectResponse;
      const signals: Signal[] = [];
      for (const p of data.merged?.nodes ?? []) {
        const repo = repoOf(p);
        if (p.number && repo) signals.push(...prsToSignals(name, repo, [p as Pr]));
      }
      for (const p of data.ready?.nodes ?? []) {
        const repo = repoOf(p);
        if (p.number && repo)
          signals.push(...readyPrsToSignals(name, repo, [toOpenPr(p as GraphqlReadyPr)]));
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
  const scope = Object.entries(cfg.sources.github)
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
