import { expect, test } from "bun:test";
import type { Config } from "./config";
import { prLines, type StandupPr, standupWindow } from "./standup";

test("standupWindow reaches back past weekends and days off to the previous work day", () => {
  const work: NonNullable<Config["work_hours"]> = {
    days: ["mon", "tue", "wed", "thu", "fri"],
    start: 8,
    end: 18,
  };
  const monday = new Date(2026, 10, 30, 7, 30);
  expect(standupWindow(work, monday)).toEqual({
    from: new Date(2026, 10, 27),
    to: new Date(2026, 10, 30),
  });
  const fridayOff = { ...work, off: [["2026-11-27", "2026-11-27"] as const] };
  expect(standupWindow(fridayOff, monday).from).toEqual(new Date(2026, 10, 26));
});

test("prLines reports my merged and opened PRs, only others' PRs as reviewed, and my open PRs once", () => {
  const from = new Date("2026-11-30T07:00:00Z");
  const to = new Date("2026-12-01T07:00:00Z");
  const pr = (n: number, author: string, p: Partial<StandupPr>): StandupPr => ({
    number: n,
    title: `PR ${n}`,
    url: `https://github.com/acme/api/pull/${n}`,
    createdAt: "2026-11-20T00:00:00Z",
    updatedAt: "2026-11-30T12:00:00Z",
    mergedAt: null,
    state: p.mergedAt ? "MERGED" : "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    mergeStateStatus: "BLOCKED",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    repository: { name: "api" },
    author: { login: author },
    reviews: { nodes: [] },
    ...p,
  });
  const review = (state: string, submittedAt: string) => ({
    author: { login: "me" },
    state,
    submittedAt,
  });
  const prs = [
    pr(1, "me", { createdAt: "2026-11-30T16:00:00Z", mergedAt: "2026-11-30T20:00:00Z" }),
    pr(2, "me", {
      createdAt: "2026-11-30T18:00:00Z",
      reviews: { nodes: [review("COMMENTED", "2026-11-30T19:00:00Z")] },
    }),
    pr(3, "me", { mergedAt: "2026-12-01T08:00:00Z" }), // today
    pr(4, "sam", {
      reviews: {
        nodes: [
          review("COMMENTED", "2026-11-30T15:00:00Z"),
          review("APPROVED", "2026-11-30T17:00:00Z"),
        ],
      },
    }),
    pr(5, "pat", { reviews: { nodes: [review("APPROVED", "2026-11-29T17:00:00Z")] } }),
    pr(6, "me", { reviewDecision: "CHANGES_REQUESTED", updatedAt: "2026-11-30T13:00:00Z" }),
    pr(7, "me", { reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" }),
  ];
  expect(
    prLines("me", prs, from, to, ["opened", "merged", "reviewed", "issues", "open", "in_progress"]),
  ).toEqual({
    done: [
      "Merged api#1 PR 1",
      "Opened api#2 PR 2 (awaiting review)",
      "Reviewed api#4 PR 4 (approved)",
    ],
    now: ["api#6 PR 6 (changes requested)", "api#7 PR 7 (ready to merge)"],
  });
});
