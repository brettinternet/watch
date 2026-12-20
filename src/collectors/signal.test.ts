import { expect, test } from "bun:test";
import {
  advance,
  compareTs,
  MAX_CATCHUP_MS,
  nextCollected,
  prune,
  type Signal,
  sourceWindows,
  unseen,
  updateSourceFailures,
} from "./signal";

const sig = (channel: string, ts: string): Signal => ({
  key: `acme:${channel}:${ts}`,
  source: "acme",
  kind: "slack",
  channel,
  ts,
  time: "",
  author: "",
  text: "",
});

test("compareTs orders decimal timestamps exactly", () => {
  expect(compareTs("999999999.9", "1000000000.0")).toBeLessThan(0);
  expect(compareTs("1700000000.5", "1700000000.40")).toBeGreaterThan(0);
  expect(compareTs("1700000000.000100", "1700000000.0001")).toBe(0);
});

test("each message is handed to exactly one run", () => {
  const first = [
    sig("#a", "1700000000.000100"),
    sig("#a", "1700000000.000200"),
    sig("#b", "1700000000.000050"),
  ];
  const cursors = advance({}, unseen(first, {}, "0"));

  // Slack still reports the old unreads next time, plus one new message.
  const next = [...first, sig("#a", "1700000000.000300")];
  expect(unseen(next, cursors, "0").map((s) => s.key)).toEqual(["acme:#a:1700000000.000300"]);
  expect(unseen([sig("#c", "1600000000.000000")], cursors, "1700000000")).toEqual([]);
});

test("a thread mention found late by search is not hidden by its channel's cursor", () => {
  const cursors = advance({}, [sig("#a", "1700000000.000300")]);
  const reply = { ...sig("#a", "1700000000.000200"), stream: "thread-mentions" };
  expect(unseen([reply], cursors, "0")).toEqual([reply]);
  expect(unseen([reply], advance(cursors, [reply]), "0")).toEqual([]);
});

test("pruning cursors older than the age limit never resurfaces a handled signal", () => {
  const minTs = "1700000000";
  const handled = [sig("#old", "1699999999.000000"), sig("#new", "1700000001.000000")];
  const pruned = prune(advance({}, handled), minTs);
  expect(pruned).toEqual({ "slack/acme": { "#new": "1700000001.000000" } });
  expect(unseen(handled, pruned, minTs)).toEqual([]);
});

test("a scheduled source's window keeps its backlog and cursors past the age limit", () => {
  const minTs = "1700000000";
  const windows = { "slack/acme": "1690000000" }; // last collected a week earlier
  const handled = sig("#a", "1695000000.000000");
  const backlog = sig("#a", "1696000000.000000");
  const cursors = prune(advance({}, [handled]), minTs, windows);
  expect(cursors).toEqual({ "slack/acme": { "#a": "1695000000.000000" } });
  expect(unseen([handled, backlog], cursors, minTs, windows)).toEqual([backlog]);
});

test("sources sharing a name across kinds keep separate cursors", () => {
  const linear = { ...sig("ENG-7", "1700000000.000200"), kind: "linear" };
  const jira = { ...sig("ENG-7", "1700000000.000100"), kind: "jira" };
  expect(unseen([jira], advance({}, [linear]), "0")).toEqual([jira]);
});

test("per-source work-hours windows isolate a failing source from healthy sources", () => {
  const day = 86_400_000;
  const now = Date.parse("2026-05-10T10:00:00Z");
  const from = now - day; // 24h max_age
  const minTs = String(Math.floor(from / 1000));
  const sources = [{ id: "slack/acme" }, { id: "feed/broken" }];

  // feed/broken has been failing for 5 days; slack/acme succeeded 15m ago.
  const workCollected = {
    "slack/acme": new Date(now - 15 * 60_000).toISOString(),
    "feed/broken": new Date(now - 5 * day).toISOString(),
  };
  const { windows } = sourceWindows({
    sources,
    workCollected,
    afterHours: false,
    from,
    now,
  });

  expect(windows["slack/acme"]).toBeUndefined();
  expect(windows["feed/broken"]).toBe(String(Math.floor((now - 5 * day) / 1000)));

  // Healthy slack/acme cursors older than 24h prune normally; failing feed/broken cursors stay.
  const oldTs = String(Math.floor((now - 3 * day) / 1000));
  const freshTs = String(Math.floor((now - 3_600_000) / 1000));
  const cursors = {
    "slack/acme": { "#old": oldTs, "#new": freshTs },
    "feed/broken": { status: oldTs },
  };
  expect(prune(cursors, minTs, windows)).toEqual({
    "slack/acme": { "#new": freshTs },
    "feed/broken": { status: oldTs },
  });
});

test("per-source windows migrate from last-work-run, clamp catch-up, and preserve retention after hours", () => {
  const day = 86_400_000;
  const now = Date.parse("2026-05-30T10:00:00Z");
  const from = now - day;
  const sources = [{ id: "slack/acme" }, { id: "feed/broken" }];

  // Legacy fallback migrates unscheduled sources missing from collected.json and clamps at MAX_CATCHUP_MS.
  const ancient = now - 30 * day;
  const migrated = sourceWindows({
    sources,
    workCollected: {},
    afterHours: false,
    from,
    now,
    lastWorkFallback: ancient,
  });
  const clampedTs = String(Math.floor((now - MAX_CATCHUP_MS) / 1000));
  expect(migrated.windows).toEqual({ "slack/acme": clampedTs, "feed/broken": clampedTs });

  // After a partial work-hours run, only the healthy source advances; the failed one preserves its timestamp.
  const fri = Date.parse("2026-05-22T17:50:00Z");
  const updated = nextCollected({
    sources,
    previous: {},
    ran: new Set(["slack/acme"]),
    afterHours: false,
    now,
    lastWorkFallback: fri,
  });
  expect(updated).toEqual({
    "slack/acme": new Date(now).toISOString(),
    "feed/broken": new Date(fri).toISOString(),
  });

  // After hours, unscheduled sources do not extend windows, but retentionBounds keeps their work-hours time.
  const afterHours = sourceWindows({
    sources,
    workCollected: { "slack/acme": new Date(fri).toISOString() },
    afterHours: true,
    from,
    now,
  });
  expect(afterHours.windows).toEqual({});
  expect(afterHours.retentionBounds).toEqual([fri]);
});

test("updateSourceFailures tolerates one isolated non-critical blip and escalates streaks or critical sources", () => {
  // Single non-critical source failure (streak 1): transient warning, not hard failure.
  const first = updateSourceFailures({
    previous: {},
    ran: new Set(["slack/acme"]),
    failed: new Map([["feed/status", "HTTP 503"]]),
    skipped: new Set(["kev/mine"]),
  });
  expect(first.hard).toEqual([]);
  expect(first.transient).toHaveLength(1);
  expect(first.next).toEqual({ "feed/status": 1 });

  // Consecutive failure on the same non-critical source (streak 2): escalates to hard failure.
  const second = updateSourceFailures({
    previous: first.next,
    ran: new Set(["slack/acme"]),
    failed: new Map([["feed/status", "HTTP 503"]]),
    skipped: new Set(["kev/mine"]),
  });
  expect(second.hard).toEqual(["source feed/status: HTTP 503"]);
  expect(second.transient).toEqual([]);
  expect(second.next).toEqual({ "feed/status": 2 });

  // Recovery clears the streak, while a skipped source keeps its prior count.
  const recovered = updateSourceFailures({
    previous: { "feed/status": 2, "kev/mine": 1 },
    ran: new Set(["feed/status"]),
    failed: new Map(),
    skipped: new Set(["kev/mine"]),
  });
  expect(recovered.hard).toEqual([]);
  expect(recovered.next).toEqual({ "kev/mine": 1 });

  // Critical source or simultaneous multi-source failures escalate immediately on streak 1.
  const critical = updateSourceFailures({
    previous: {},
    ran: new Set(),
    failed: new Map([["slack/acme", "token expired"]]),
    skipped: new Set(),
  });
  expect(critical.hard).toEqual(["source slack/acme: token expired"]);

  const multi = updateSourceFailures({
    previous: {},
    ran: new Set(),
    failed: new Map([
      ["feed/a", "timeout"],
      ["kev/mine", "timeout"],
    ]),
    skipped: new Set(),
  });
  expect(multi.hard).toHaveLength(2);
  expect(multi.transient).toEqual([]);
});
