import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../core/config";
import { leasePath, writeLease } from "../core/lease";
import { openSpool, spoolPath } from "../core/spool";
import {
  applyReportEgress,
  consolidate,
  fetchStandup,
  githubPrs,
  type Line,
  parseStandupArgs,
  prLines,
  runStandup,
  type StandupPr,
  standupWindow,
} from "./standup";

test("standupWindow reaches back past weekends and days off to the previous work day", () => {
  const work: NonNullable<Config["standalone_triage"]["work_hours"]> = {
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

test("standup lists my PRs and reviews once and folds each ticket into the PR naming it", () => {
  const from = new Date("2026-11-30T07:00:00Z");
  const to = new Date("2026-12-01T07:00:00Z");
  const pr = (n: number, author: string, p: Partial<StandupPr>): StandupPr => ({
    number: n,
    title: `PR ${n}`,
    url: `https://github.com/acme/api/pull/${n}`,
    headRefName: `fix-${n}`,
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
    pr(1, "me", {
      headRefName: "plt-1-fix",
      createdAt: "2026-11-30T16:00:00Z",
      mergedAt: "2026-11-30T20:00:00Z",
    }),
    pr(2, "me", {
      headRefName: "brett/PLT-2-thing",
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
    pr(6, "me", {
      title: "PR 6 [PLT-6]",
      reviewDecision: "CHANGES_REQUESTED",
      updatedAt: "2026-11-30T13:00:00Z",
    }),
    pr(7, "me", { reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" }),
  ];
  const ticket = (id: string, text: string, tag: string): Line => ({ text, id, tag });
  const report = prLines("me", prs, from, to, ["opened", "merged", "reviewed", "open"]);
  expect(
    consolidate(
      [
        ...report.done,
        ticket("PLT-1", "PLT-1 One → Done", "→ Done"),
        ticket("PLT-6", "PLT-6 Six → In Review", "→ In Review"),
        ticket("PLT-9", "PLT-9 Nine → In Review", "→ In Review"),
      ],
      [
        ...report.now,
        ticket("PLT-2", "PLT-2 Two (In Progress)", "In Progress"),
        ticket("PLT-8", "PLT-8 Eight (In Progress)", "In Progress"),
      ],
    ),
  ).toEqual({
    done: [
      "Merged api#1 PR 1 · PLT-1 → Done",
      "Opened api#2 PR 2 (awaiting review) · PLT-2 In Progress",
      "Reviewed api#4 PR 4 (approved)",
      "PLT-9 Nine → In Review",
    ],
    now: [
      "api#6 PR 6 [PLT-6] (changes requested) · PLT-6 → In Review",
      "api#7 PR 7 (ready to merge)",
      "PLT-8 Eight (In Progress)",
    ],
  });
});

test("githubPrs batches repos and searches into one aliased GraphQL call and deduplicates by URL", async () => {
  const calls: string[][] = [];
  const pr = (n: number, repo: string): StandupPr => ({
    number: n,
    title: `PR ${n}`,
    url: `https://github.com/acme/${repo}/pull/${n}`,
    headRefName: `branch-${n}`,
    createdAt: "2026-11-30T10:00:00Z",
    updatedAt: "2026-11-30T12:00:00Z",
    mergedAt: null,
    state: "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    mergeStateStatus: "BLOCKED",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    repository: { name: repo },
    author: { login: "me" },
    reviews: { nodes: [] },
  });
  const shared = pr(1, "api");
  const reviewed = pr(2, "web");
  const run = async (args: string[]) => {
    calls.push(args);
    return JSON.stringify({
      data: {
        viewer: { login: "me" },
        authored: { nodes: [shared] },
        reviewed: { nodes: [reviewed] },
        open: { nodes: [shared] },
      },
    });
  };
  const result = await githubPrs(
    ["acme/api", "acme/web"],
    new Date("2026-11-30T07:00:00Z"),
    ["opened", "merged", "reviewed", "open"],
    {},
    run,
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(
    "authored=repo:acme/api repo:acme/web is:pr author:@me updated:>=2026-11-30T07:00:00+00:00",
  );
  expect(calls[0]).toContain(
    "reviewed=repo:acme/api repo:acme/web is:pr reviewed-by:@me updated:>=2026-11-30T07:00:00+00:00",
  );
  expect(calls[0]).toContain("open=repo:acme/api repo:acme/web is:pr author:@me is:open");
  expect(result.me).toBe("me");
  expect(result.prs.map((p) => p.url)).toEqual([shared.url, reviewed.url]);
});

test("runStandup --dry-run --json emits structured JSON on stdout", async () => {
  expect(parseStandupArgs(["--dry-run", "--json"])).toEqual({ dryRun: true, json: true });
  expect("error" in parseStandupArgs(["--bogus"])).toBe(true);

  const dir = mkdtempSync(join(tmpdir(), "watch-standup-json-"));
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (m: string) => logs.push(m);
  try {
    copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
    const monday = new Date(2026, 10, 30, 8, 0);
    const code = await runStandup({
      dryRun: true,
      json: true,
      root: dir,
      now: monday,
      collectFn: async () => ({
        tasks: 1,
        done: ["Merged api#1 Fix hashes"],
        now: ["api#2 Add retries (awaiting review)"],
        failed: [],
      }),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed).toMatchObject({
      status: "ok",
      done: ["Merged api#1 Fix hashes"],
      now: ["api#2 Add retries (awaiting review)"],
      failed: [],
    });
    expect(parsed.title).toContain("Standup:");

    logs.length = 0;
    const noopCode = await runStandup({
      dryRun: true,
      json: true,
      root: dir,
      now: new Date(2026, 10, 29, 8, 0),
    });
    expect(noopCode).toBe(78);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      status: "noop",
      reason: "not a work day",
      done: [],
      now: [],
    });
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

const standupRoot = (local: string) => {
  const dir = mkdtempSync(join(tmpdir(), "watch-standup-egress-"));
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(join(dir, "relay.local.yaml"), local);
  return dir;
};

test("applyReportEgress keeps only counts for metadata_only and redacts lines for scrub_local", () => {
  const report = {
    done: [{ text: "Merged api#1 Fix login for jane.doe@example.com" }],
    now: [{ text: "api#2 Add retries (awaiting review)" }, { text: "api#3 Docs (draft)" }],
  };
  expect(applyReportEgress(report, "metadata_only", "github/acme")).toEqual({
    done: [{ text: "github/acme: 1 done" }],
    now: [{ text: "github/acme: 2 open" }],
  });
  const scrubbed = applyReportEgress(report, "scrub_local", "github/acme", {
    default_mode: "scrub_local",
    rules: [],
    custom_patterns: [],
  });
  expect(scrubbed.done[0]!.text).not.toContain("jane.doe@example.com");
  expect(scrubbed.now).toEqual(report.now);
  expect(applyReportEgress(report, "allow", "github/acme")).toBe(report);
});

test("fetchStandup excludes sources blocked by egress before collecting", async () => {
  const dir = standupRoot(
    [
      "collectors:",
      "  github:",
      "    acme: { repos: [acme/api] }",
      "node:",
      "  egress:",
      "    rules:",
      "      - { sources: [github/acme], mode: block }",
    ].join("\n"),
  );
  try {
    const result = await fetchStandup({
      root: dir,
      now: new Date(2026, 10, 30, 8, 0),
      env: {},
    });
    expect(result).toMatchObject({ status: "noop", reason: "no github, linear, or jira source" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runStandup skips tell under an active consumer lease and notifies without one (fail-open)", async () => {
  const dir = standupRoot("collectors: {}");
  const origLog = console.log;
  const logs: string[] = [];
  console.log = (m: string) => logs.push(String(m));
  try {
    const monday = new Date(2026, 10, 30, 8, 0);
    const sent: string[][] = [];
    const run = (failed: string[] = []) =>
      runStandup({
        dryRun: false,
        root: dir,
        now: monday,
        collectFn: async () => ({ tasks: 1, done: ["Merged api#1 Fix"], now: [], failed }),
        notifyFn: async (argv) => {
          sent.push(argv);
          return { delivered: true, detail: "ok" };
        },
      });

    expect(await run()).toBe(0);
    expect(sent).toHaveLength(1);

    writeLease(dir, { ttlMs: 3_600_000, now: monday.getTime() });
    expect(await run()).toBe(0);
    expect(await run(["jira/acme"])).toBe(1);
    expect(sent).toHaveLength(1);
    expect(logs.join("\n")).toContain("standup: suppressed by active consumer lease");

    writeFileSync(leasePath(dir), "{not json");
    expect(await run()).toBe(0);
    expect(sent).toHaveLength(2);
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runStandup pushes to Agent Inbox via spool instead of tell when upstream.mode is push", async () => {
  const dir = standupRoot(
    [
      "node:",
      "  id: work-mac",
      "upstream:",
      "  mode: push",
      "  inbox_url: https://agent.example.test",
      "  token_env: AGENT_INBOX_TOKEN",
      "standalone_triage:",
      "  enabled: true",
      "collectors: {}",
    ].join("\n"),
  );
  const origLog = console.log;
  const origWarn = console.warn;
  const logs: string[] = [];
  const warns: string[] = [];
  console.log = (m: string) => logs.push(String(m));
  console.warn = (m: string) => warns.push(String(m));
  try {
    const monday = new Date(2026, 10, 30, 8, 0);
    const tellCalls: string[][] = [];
    const posted: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];

    // --dry-run previews spool push without posting or calling tell.
    expect(
      await runStandup({
        dryRun: true,
        root: dir,
        now: monday,
        env: { AGENT_INBOX_TOKEN: "inbox-secret" },
        collectFn: async () => ({ tasks: 1, done: ["Merged api#1 Fix"], now: [], failed: [] }),
        notifyFn: async (argv) => {
          tellCalls.push(argv);
          return { delivered: true, detail: "ok" };
        },
        fetchFn: async (url, init) => {
          posted.push({
            url,
            auth: new Headers(init?.headers).get("Authorization"),
            body: JSON.parse(String(init?.body)),
          });
          return new Response("{}", { status: 200 });
        },
      }),
    ).toBe(0);
    expect(tellCalls).toHaveLength(0);
    expect(posted).toHaveLength(0);
    expect(logs.join("\n")).toContain(
      "would spool standup to https://agent.example.test/v1/events",
    );

    // Live run delivers via Agent Inbox spool and suppresses local tell.
    expect(
      await runStandup({
        dryRun: false,
        root: dir,
        now: monday,
        env: { AGENT_INBOX_TOKEN: "inbox-secret" },
        collectFn: async () => ({
          tasks: 1,
          done: ["Merged api#1 Fix"],
          now: ["Open api#2 Next"],
          failed: [],
        }),
        notifyFn: async (argv) => {
          tellCalls.push(argv);
          return { delivered: true, detail: "ok" };
        },
        fetchFn: async (url, init) => {
          posted.push({
            url,
            auth: new Headers(init?.headers).get("Authorization"),
            body: JSON.parse(String(init?.body)),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    ).toBe(0);
    expect(tellCalls).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({
      url: "https://agent.example.test/v1/events",
      auth: "Bearer inbox-secret",
      body: {
        kind: "update",
        node_id: "work-mac",
        tags: ["watch", "standup"],
        urgency: "normal",
        summary: "Standup: Fri, Nov 27",
        details: "Merged api#1 Fix\nNow:\nOpen api#2 Next",
        project: "standup",
        idempotency_key: "standup:work-mac:2026-11-30",
      },
    });

    // Transient upstream 503 leaves a new day's event durably spooled without falling back to tell.
    const tuesday = new Date(2026, 11, 1, 8, 0);
    expect(
      await runStandup({
        dryRun: false,
        root: dir,
        now: tuesday,
        env: { AGENT_INBOX_TOKEN: "inbox-secret" },
        collectFn: async () => ({ tasks: 1, done: ["Opened api#3 Ship"], now: [], failed: [] }),
        notifyFn: async (argv) => {
          tellCalls.push(argv);
          return { delivered: true, detail: "ok" };
        },
        fetchFn: async () => new Response("unavailable", { status: 503 }),
      }),
    ).toBe(0);
    expect(tellCalls).toHaveLength(0);
    expect(warns.join("\n")).toContain("spooled for retry");
    const spool = openSpool(spoolPath(dir));
    try {
      expect(spool.stats().pending).toBe(1);
    } finally {
      spool.close();
    }
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});
