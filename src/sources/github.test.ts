import { expect, test } from "bun:test";
import {
  collectGithub,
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
        ready: {
          nodes: [
            {
              number: 11,
              title: "Ready PR",
              url: "https://github.com/acme/web/pull/11",
              createdAt: "2026-11-18T09:00:00Z",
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
                            { completedAt: "2026-11-19T11:00:00Z" },
                            { startedAt: "2026-11-19T11:30:00Z" },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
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
      events: ["merged", "ready", "review"],
    },
    { since: "2026-11-18T00:00:00Z", env: {}, stateDir: "/tmp", vips: new Set() },
    run,
  );

  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(
    "mergedQ=repo:Acme/Api repo:acme/web is:pr is:merged author:@me merged:>=2026-11-18",
  );
  expect(calls[0]).toContain("readyQ=repo:Acme/Api repo:acme/web is:pr is:open author:@me");
  expect(calls[0]).toContain(
    "reviewQ=repo:Acme/Api repo:acme/web is:pr is:open user-review-requested:@me",
  );
  expect(signals.map((s) => [s.channel, s.key, s.time])).toEqual([
    ["Acme/Api", "work:Acme/Api:#10", "2026-11-19T12:00:00Z"],
    ["acme/web", "work:acme/web:#11:ready:1795087800000", "2026-11-19T11:30:00.000Z"],
    ["Acme/Api", "work:Acme/Api:#12:review:1795096800000", "2026-11-19T14:00:00.000Z"],
  ]);
});
