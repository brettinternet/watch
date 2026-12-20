import { expect, test } from "bun:test";
import { advance, unseen } from "../signal";
import {
  ciFailedPrsToSignals,
  collectGithub,
  feedbackPrsToSignals,
  type OpenPr,
  prStateToSignals,
  prsToSignals,
  readyPrsToSignals,
  repoBatches,
  type ReviewPr,
  reviewPrsToSignals,
} from "./github";

test("a merged PR keeps a stable key and an exact merge timestamp", () => {
  const [s] = prsToSignals("work", "acme/api", [
    {
      number: 812,
      title: "Fix checkout retry",
      url: "https://github.com/acme/api/pull/812",
      mergedAt: "2026-11-19T16:57:30.500Z",
      author: { login: "sam" },
    },
  ]);
  expect(s).toEqual({
    key: "work:acme/api:#812",
    source: "work",
    kind: "github",
    channel: "acme/api",
    ts: "1795107450.500",
    time: "2026-11-19T16:57:30.500Z",
    author: "sam",
    text: "Merged: Fix checkout retry — https://github.com/acme/api/pull/812",
    url: "https://github.com/acme/api/pull/812",
  });
});

test("open PRs returned by a wide search are dropped", () => {
  const prs = [{ number: 1, title: "wip", url: "u", mergedAt: "", author: null }];
  expect(prsToSignals("work", "acme/api", prs)).toEqual([]);
});

test("a ready PR keys on its latest approval or check, ignoring comments and unready PRs", () => {
  const pr = (number: number, mergeStateStatus: string): OpenPr => ({
    number,
    title: "Add retries",
    url: `https://github.com/acme/api/pull/${number}`,
    createdAt: "2026-11-18T09:00:00Z",
    author: { login: "sam" },
    mergeStateStatus,
    latestReviews: [
      { state: "APPROVED", submittedAt: "2026-11-19T10:00:00Z" },
      { state: "COMMENTED", submittedAt: "2026-11-19T12:00:00Z" },
    ],
    statusCheckRollup: [
      { completedAt: "2026-11-19T11:00:00Z" },
      { startedAt: "2026-11-19T09:30:00Z" },
    ],
  });
  const signals = readyPrsToSignals("work", "acme/api", [
    pr(1, "CLEAN"),
    pr(2, "BLOCKED"),
    pr(3, "BEHIND"),
    pr(4, "UNSTABLE"),
    pr(5, "DRAFT"),
    pr(6, "UNKNOWN"),
  ]);
  expect(signals.map((s) => [s.stream, s.time])).toEqual([
    ["acme/api#1:ready", "2026-11-19T11:00:00.000Z"],
  ]);
});

test("a review request keys on the latest request of me, however old the PR", () => {
  const event = (login: string, createdAt: string) => ({ createdAt, requestedReviewer: { login } });
  const pr = (events: ReturnType<typeof event>[], isDraft = false): ReviewPr => ({
    number: 9,
    title: "Add cache",
    url: "https://github.com/acme/api/pull/9",
    createdAt: "2026-11-01T09:00:00Z",
    isDraft,
    author: { login: "pat" },
    timelineItems: { nodes: events },
  });
  const signals = reviewPrsToSignals("work", "acme/api", "me", [
    pr([
      event("me", "2026-11-18T09:00:00Z"),
      event("me", "2026-11-23T15:00:00Z"),
      event("sam", "2026-11-23T16:00:00Z"),
    ]),
    pr([event("me", "2026-11-23T15:00:00Z")], true),
  ]);
  expect(signals.map((s) => [s.stream, s.time])).toEqual([
    ["acme/api#9:review", "2026-11-23T15:00:00.000Z"],
  ]);
});

test("a looked-up PR names failing checks and marks my latest discussion", () => {
  const at = (m: number) => `2026-11-19T16:${String(m).padStart(2, "0")}:00Z`;
  const comment = (id: string, login: string, body: string, m: number, isMinimized = false) => ({
    id,
    author: { login },
    body,
    createdAt: at(m),
    url: `https://github.com/acme/api/pull/7#${id}`,
    isMinimized,
  });
  const [state, ...discussion] = prStateToSignals(
    "work",
    "acme/api",
    {
      number: 7,
      title: "Retry checkout",
      url: "https://github.com/acme/api/pull/7",
      state: "OPEN",
      isDraft: false,
      author: { login: "me" },
      updatedAt: at(9),
      reviewDecision: "CHANGES_REQUESTED",
      reviewRequests: [],
      latestReviews: [{ author: { login: "sam" }, state: "CHANGES_REQUESTED" }],
      statusCheckRollup: [
        { name: "lint", conclusion: "SUCCESS", status: "COMPLETED" },
        { name: "test", conclusion: "FAILURE", status: "COMPLETED" },
        { context: "ci/deploy", state: "ERROR" },
      ],
      additions: 40,
      deletions: 2,
      changedFiles: 3,
      comments: [
        comment("c1", "pat", "old", 1),
        comment("c2", "sam", "spam", 5, true),
        comment("c3", "me", "fixed in <b>abc</b>", 8),
      ],
      reviews: [
        { id: "r1", author: { login: "sam" }, body: "", state: "COMMENTED", submittedAt: at(2) },
        {
          id: "r2",
          author: { login: "sam" },
          body: "<!-- bot -->needs a test",
          state: "CHANGES_REQUESTED",
          submittedAt: at(6),
        },
      ],
    },
    "me",
  );
  expect(state!.text).toBe(
    'PR #7 "Retry checkout": open · changes requested · changes requested by @sam · checks failing: test, ci/deploy · +40 −2 in 3 files — https://github.com/acme/api/pull/7',
  );
  expect(state!.fromMe).toBeUndefined();
  expect(discussion.map((s) => [s.author, s.text, s.fromMe])).toEqual([
    ["pat", "comment on PR #7: old", undefined],
    ["sam", "review (changes requested) on PR #7: needs a test", undefined],
    ["me", "comment on PR #7: fixed in abc", true],
  ]);
});

test("collectGithub batches repos and events into one GraphQL call and chunks long repo lists", async () => {
  expect(repoBatches(["acme/a", "acme/b", "acme/c"], 25)).toEqual([
    ["acme/a", "acme/b"],
    ["acme/c"],
  ]);

  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return JSON.stringify({
      data: {
        viewer: { login: "me" },
        merged: {
          nodes: [
            {
              number: 10,
              title: "Ship fix",
              url: "https://github.com/acme/api/pull/10",
              mergedAt: "2026-11-19T12:00:00Z",
              author: { login: "me" },
              repository: { nameWithOwner: "acme/api" },
            },
          ],
        },
        mine: {
          nodes: [
            {
              number: 11,
              title: "Ready PR",
              url: "https://github.com/acme/web/pull/11",
              createdAt: "2026-11-18T09:00:00Z",
              isDraft: false,
              author: { login: "me" },
              mergeStateStatus: "CLEAN",
              repository: { nameWithOwner: "acme/web" },
              latestReviews: {
                nodes: [{ state: "APPROVED", submittedAt: "2026-11-19T10:00:00Z" }],
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              name: "test",
                              conclusion: "SUCCESS",
                              completedAt: "2026-11-19T11:00:00Z",
                            },
                            {
                              context: "ci/build",
                              state: "SUCCESS",
                              startedAt: "2026-11-19T11:30:00Z",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
              reviews: { nodes: [] },
              comments: { nodes: [] },
            },
            {
              number: 13,
              title: "Broken build",
              url: "https://github.com/acme/api/pull/13",
              createdAt: "2026-11-18T09:00:00Z",
              isDraft: false,
              author: { login: "me" },
              mergeStateStatus: "UNSTABLE",
              repository: { nameWithOwner: "acme/api" },
              latestReviews: { nodes: [] },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              name: "unit",
                              conclusion: "FAILURE",
                              completedAt: "2026-11-19T13:00:00Z",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
              reviews: {
                nodes: [
                  {
                    id: "rev-1",
                    author: { __typename: "User", login: "sam" },
                    state: "CHANGES_REQUESTED",
                    body: "Please handle timeouts",
                    submittedAt: "2026-11-19T13:30:00Z",
                    url: "https://github.com/acme/api/pull/13#pullrequestreview-1",
                  },
                ],
              },
              comments: { nodes: [] },
            },
          ],
        },
        review: {
          nodes: [
            {
              number: 12,
              title: "Please review",
              url: "https://github.com/acme/api/pull/12",
              createdAt: "2026-11-10T09:00:00Z",
              isDraft: false,
              author: { login: "pat" },
              repository: { nameWithOwner: "acme/api" },
              timelineItems: {
                nodes: [{ createdAt: "2026-11-19T14:00:00Z", requestedReviewer: { login: "me" } }],
              },
            },
          ],
        },
      },
    });
  };

  const signals = await collectGithub(
    "work",
    {
      repos: ["Acme/Api", "acme/web"],
      author: "@me",
      events: ["merged", "ready", "review", "ci_failed", "feedback"],
    },
    { since: "2026-11-18T00:00:00Z", env: {}, stateDir: "/tmp", vips: new Set() },
    run,
  );

  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(
    "mergedQ=repo:Acme/Api repo:acme/web is:pr is:merged author:@me merged:>=2026-11-18",
  );
  expect(calls[0]).toContain("mineQ=repo:Acme/Api repo:acme/web is:pr is:open author:@me");
  expect(calls[0]).toContain(
    "reviewQ=repo:Acme/Api repo:acme/web is:pr is:open user-review-requested:@me",
  );
  // Single batched open-PR search query (`mine`) reused for ready, ci_failed, and feedback.
  const queryArg = calls[0]!.find((a) => a.startsWith("query="))!;
  expect(queryArg.match(/mine: search\(/g)).toHaveLength(1);
  expect(queryArg).not.toContain("ready: search(");

  expect(signals.map((s) => [s.channel, s.key, s.time])).toEqual([
    ["Acme/Api", "work:Acme/Api:#10", "2026-11-19T12:00:00Z"],
    ["acme/web", "work:acme/web:#11:ready:1795087800000", "2026-11-19T11:30:00.000Z"],
    ["Acme/Api", "work:Acme/Api:#13:ci_failed:1795093200000", "2026-11-19T13:00:00.000Z"],
    ["Acme/Api", "work:Acme/Api:#13:feedback:rev-1", "2026-11-19T13:30:00.000Z"],
    ["Acme/Api", "work:Acme/Api:#12:review:1795096800000", "2026-11-19T14:00:00.000Z"],
  ]);
});

test("ci_failed skips drafts, deduplicates unchanged failures, and re-emits on a later failing push", () => {
  const makePr = (overrides: Partial<OpenPr>): OpenPr => ({
    number: 21,
    title: "Migrate queue",
    url: "https://github.com/acme/api/pull/21",
    createdAt: "2026-11-18T09:00:00Z",
    isDraft: false,
    author: { login: "me" },
    mergeStateStatus: "UNSTABLE",
    latestReviews: [],
    statusCheckRollup: [],
    ...overrides,
  });

  const firstRun = ciFailedPrsToSignals("work", "acme/api", [
    makePr({
      number: 20,
      isDraft: true,
      statusCheckRollup: [
        { name: "test", conclusion: "FAILURE", completedAt: "2026-11-19T10:00:00Z" },
      ],
    }),
    makePr({
      number: 21,
      statusCheckRollup: [
        { name: "lint", conclusion: "SUCCESS", completedAt: "2026-11-19T10:05:00Z" },
        { name: "cancel", conclusion: "CANCELLED", completedAt: "2026-11-19T10:06:00Z" },
        { name: "test", conclusion: "FAILURE", completedAt: "2026-11-19T10:01:00Z" },
        { context: "ci/deploy", state: "ERROR", startedAt: "2026-11-19T10:02:00Z" },
      ],
    }),
  ]);

  expect(firstRun).toHaveLength(1);
  expect(firstRun[0]).toMatchObject({
    stream: "acme/api#21:ci_failed",
    time: "2026-11-19T10:02:00.000Z",
    text: "CI failed: Migrate queue (test, ci/deploy) — https://github.com/acme/api/pull/21",
  });

  // Same commit still failing does not re-emit past the stream cursor.
  const cursors = advance({}, firstRun);
  const minTs = String(Date.parse("2026-11-18T00:00:00Z") / 1000);
  expect(unseen(firstRun, cursors, minTs)).toEqual([]);

  // A later push whose check fails advances the timestamp and re-emits.
  const laterPush = ciFailedPrsToSignals("work", "acme/api", [
    makePr({
      number: 21,
      statusCheckRollup: [
        { name: "test", conclusion: "TIMED_OUT", completedAt: "2026-11-19T12:00:00Z" },
      ],
    }),
  ]);
  expect(unseen(laterPush, cursors, minTs)).toHaveLength(1);
  expect(laterPush[0]!.text).toBe(
    "CI failed: Migrate queue (test) — https://github.com/acme/api/pull/21",
  );
});

test("feedback emits non-self reviews and comments newer than since and preserves bot flag", () => {
  const pr: OpenPr = {
    number: 30,
    title: "Add caching",
    url: "https://github.com/acme/api/pull/30",
    createdAt: "2026-11-18T09:00:00Z",
    isDraft: false,
    author: { login: "me" },
    mergeStateStatus: "BLOCKED",
    latestReviews: [],
    statusCheckRollup: [],
    reviews: [
      {
        id: "r-self",
        author: { __typename: "User", login: "Me" },
        state: "COMMENTED",
        body: "my own reply",
        submittedAt: "2026-11-19T11:00:00Z",
      },
      {
        id: "r-old",
        author: { __typename: "User", login: "sam" },
        state: "CHANGES_REQUESTED",
        body: "stale",
        submittedAt: "2026-11-18T23:59:00Z",
      },
      {
        id: "r-approved",
        author: { __typename: "User", login: "pat" },
        state: "APPROVED",
        body: "lgtm",
        submittedAt: "2026-11-19T10:30:00Z",
      },
      {
        id: "r-empty",
        author: { __typename: "User", login: "pat" },
        state: "COMMENTED",
        body: "   ",
        submittedAt: "2026-11-19T10:35:00Z",
      },
      {
        id: "r-changes",
        author: { __typename: "User", login: "sam" },
        state: "CHANGES_REQUESTED",
        body: "<!-- tag -->Please add a regression test",
        submittedAt: "2026-11-19T10:00:00Z",
        url: "https://github.com/acme/api/pull/30#pullrequestreview-10",
      },
      {
        id: "r-inline",
        author: { __typename: "User", login: "pat" },
        state: "COMMENTED",
        body: "",
        submittedAt: "2026-11-19T10:15:00Z",
        comments: {
          totalCount: 1,
          nodes: [
            {
              body: "Should this TTL be configurable?",
              url: "https://github.com/acme/api/pull/30#discussion_r1",
            },
          ],
        },
      },
    ],
    comments: [
      {
        id: "c-self",
        author: { __typename: "User", login: "me" },
        body: "addressed",
        createdAt: "2026-11-19T10:20:00Z",
      },
      {
        id: "c-min",
        author: { __typename: "User", login: "sam" },
        body: "hidden",
        createdAt: "2026-11-19T10:22:00Z",
        isMinimized: true,
      },
      {
        id: "c-bot",
        author: { __typename: "Bot", login: "vercel" },
        body: "Preview deployed",
        createdAt: "2026-11-19T10:25:00Z",
        url: "https://github.com/acme/api/pull/30#issuecomment-5",
      },
    ],
  };

  const signals = feedbackPrsToSignals("work", "acme/api", "me", "2026-11-19T00:00:00Z", [pr]);
  expect(signals).toEqual([
    {
      key: "work:acme/api:#30:feedback:r-changes",
      source: "work",
      kind: "github",
      channel: "acme/api",
      stream: "acme/api#30:feedback",
      ts: "1795082400.000",
      time: "2026-11-19T10:00:00.000Z",
      author: "sam",
      to: "me",
      text: 'Changes requested on PR #30 "Add caching": Please add a regression test — https://github.com/acme/api/pull/30#pullrequestreview-10',
      url: "https://github.com/acme/api/pull/30#pullrequestreview-10",
    },
    {
      key: "work:acme/api:#30:feedback:r-inline",
      source: "work",
      kind: "github",
      channel: "acme/api",
      stream: "acme/api#30:feedback",
      ts: "1795083300.000",
      time: "2026-11-19T10:15:00.000Z",
      author: "pat",
      to: "me",
      text: 'Review comment on PR #30 "Add caching": Should this TTL be configurable? — https://github.com/acme/api/pull/30#discussion_r1',
      url: "https://github.com/acme/api/pull/30#discussion_r1",
    },
    {
      key: "work:acme/api:#30:feedback:c-bot",
      source: "work",
      kind: "github",
      channel: "acme/api",
      stream: "acme/api#30:feedback",
      ts: "1795083900.000",
      time: "2026-11-19T10:25:00.000Z",
      author: "vercel",
      to: "me",
      text: 'Comment on PR #30 "Add caching": Preview deployed — https://github.com/acme/api/pull/30#issuecomment-5',
      url: "https://github.com/acme/api/pull/30#issuecomment-5",
      bot: true,
    },
  ]);
});
