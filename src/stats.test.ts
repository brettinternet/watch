import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendRunLog,
  cli,
  formatStats,
  parseArgs,
  parseRunLogs,
  pruneRunLog,
  type RunLog,
  summarizeRuns,
} from "./stats";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

test("summarizeRuns aggregates runs, sources, research, follow-ups, and failures within window", () => {
  const logs: RunLog[] = [
    // Outside 7-day window: must be ignored
    {
      at: daysAgo(10),
      exit: 0,
      sources: { "slack/acme": 99 },
      new: 50,
      research: [{ item: "old", profile: "q", ms: 9000, usd: 1.5 }],
      failures: ["source slack/acme: old failure"],
    },
    {
      at: daysAgo(2),
      exit: 0,
      sources: { "slack/acme": 12, "github/acme": 4 },
      new: 5,
      notified: true,
      research: [
        { item: "i1", profile: "question", ms: 1000, usd: 0.15 },
        { item: "i2", profile: "incident", ms: 3000, usd: 0.35, error: "timeout" },
      ],
      followups: [
        "opened f1: approve deploy?",
        "opened f2 (silent): quick question",
        "closed f1 (replied in Slack): approve deploy?",
        "reminded f3: review PR",
        "snoozed f4 until 2026-12-06T09:00:00Z: check logs",
      ],
    },
    {
      at: daysAgo(1),
      exit: 78,
      sources: { "slack/acme": 3, "github/acme": 1 },
      new: 0,
      followups: ["closed f2 (dismissed): quick question"],
    },
    {
      at: daysAgo(0.5),
      exit: 1,
      sources: { "github/acme": 2 },
      new: 1,
      research: [{ item: "i3", profile: "question", ms: 2000, usd: 0.1 }],
      failures: ["source slack/acme: token expired", "llm: CLI exited 1"],
    },
    {
      at: daysAgo(0.25),
      exit: 1,
      failures: ["source slack/acme: rate limited"],
    },
  ];

  const stats = summarizeRuns(logs, { days: 7, now: NOW });
  expect(stats.runs).toEqual({ total: 4, notified: 1, noop: 1, failed: 2, newSignals: 6 });
  expect(stats.sources).toEqual([
    { source: "slack/acme", signals: 15, runs: 2 },
    { source: "github/acme", signals: 7, runs: 3 },
  ]);
  expect(stats.research.calls).toBe(3);
  expect(stats.research.errors).toBe(1);
  expect(stats.research.usd).toBeCloseTo(0.6, 5);
  expect(stats.research.avgMs).toBe(2000);
  expect(stats.research.p95Ms).toBe(3000);
  expect(stats.followups).toEqual({
    opened: 2,
    closed: 2,
    closedByReason: { "replied in Slack": 1, dismissed: 1 },
    reminded: 1,
    snoozed: 1,
  });
  expect(stats.failures).toEqual([
    { target: "source slack/acme", count: 2 },
    { target: "llm", count: 1 },
  ]);

  const out = formatStats(stats);
  expect(out).toContain("Runs (last 7d): 4 total · 1 notified · 1 noop · 2 failed · 6 new signals");
  expect(out).toContain("slack/acme   15 signals (2 runs)");
  expect(out).toContain("Research: 3 calls · 1 error · $0.60 · avg 2000ms · p95 3000ms");
  expect(out).toContain(
    "Follow-ups: 2 opened · 2 closed (dismissed: 1, replied in Slack: 1) · 1 reminded · 1 snoozed",
  );
  expect(out).toContain("source slack/acme  2");
});

test("parseRunLogs skips malformed lines without losing valid entries", () => {
  const raw = [
    JSON.stringify({ at: daysAgo(1), exit: 78 }),
    "{not-json",
    JSON.stringify({ exit: 0 }),
    JSON.stringify({ at: daysAgo(0), exit: 0 }),
  ].join("\n");
  const { logs, malformed } = parseRunLogs(raw);
  expect(logs).toHaveLength(2);
  expect(malformed).toBe(2);
});

test("appendRunLog prunes entries older than retentionDays when exceeding maxBytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-stats-"));
  try {
    const path = join(dir, "runs.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ at: daysAgo(45), exit: 78 }),
        "corrupt-line",
        JSON.stringify({ at: daysAgo(5), exit: 0 }),
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const prunedBelow = appendRunLog(
      path,
      { at: daysAgo(1), exit: 78 },
      { now: NOW, maxBytes: 100_000, retentionDays: 30 },
    );
    expect(prunedBelow).toBe(false);

    const prunedAbove = appendRunLog(
      path,
      { at: daysAgo(0), exit: 0 },
      { now: NOW, maxBytes: 10, retentionDays: 30 },
    );
    expect(prunedAbove).toBe(true);

    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.every((l) => Date.parse(JSON.parse(l).at) >= NOW - 30 * 86_400_000)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // Explicit prune on missing file is a safe no-op
    expect(pruneRunLog(join(dir, "missing.jsonl"), NOW, 30)).toEqual({ kept: 0, dropped: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cli handles missing/empty run logs, --json, and validates --days", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-stats-cli-"));
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (m: string) => logs.push(m);
  try {
    expect(cli([], dir, NOW)).toBe(0);
    expect(parseArgs(["--days", "14"])).toEqual({ days: 14, json: false });
    expect(parseArgs(["--days=30", "--json"])).toEqual({ days: 30, json: true });
    expect("error" in parseArgs(["--days", "0"])).toBe(true);
    expect("error" in parseArgs(["--days", "1.5"])).toBe(true);
    expect("error" in parseArgs(["--days", "1e3"])).toBe(true);
    expect("error" in parseArgs(["--days", "9007199254740992"])).toBe(true);
    expect("error" in parseArgs(["--unknown"])).toBe(true);
    expect(cli(["--days", "abc"], dir, NOW)).toBe(2);

    logs.length = 0;
    expect(cli(["--days", "7", "--json"], dir, NOW)).toBe(0);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ days: 7, runs: { total: 0 } });

    const stateDir = join(dir, ".state");
    mkdirSync(stateDir, { recursive: true });
    appendRunLog(
      join(stateDir, "runs.jsonl"),
      { at: daysAgo(1), exit: 0, new: 3, sources: { "slack/acme": 3 } },
      { now: NOW },
    );
    logs.length = 0;
    expect(cli(["--days", "7", "--json"], dir, NOW)).toBe(0);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      days: 7,
      runs: { total: 1, notified: 1, newSignals: 3 },
      sources: [{ source: "slack/acme", signals: 3, runs: 1 }],
    });
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});
