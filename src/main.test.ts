import { expect, test } from "bun:test";
import { Config } from "./config";
import type { Loop } from "./followups";
import type { Triage } from "./llm";
import { collectPhase, decideDelivery, exitCode, NOOP, planRun } from "./main";
import type { CollectCtx, Signal } from "./signal";

const baseConfig = (overrides: Record<string, unknown> = {}) =>
  Config.parse({
    version: 1,
    llm: {},
    categories: { request: "req", fyi: "fyi", incident: "inc" },
    notify: { min_priority: "normal", after_hours_min_priority: "high" },
    work_hours: { days: ["mon", "tue", "wed", "thu", "fri"], start: 9, end: 17 },
    sources: {
      slack: { acme: {} },
      weather: { home: { lat: 37.7, lon: -122.4, schedule: "0 7 * * *" } },
    },
    ...overrides,
  });

const sig = (overrides: Partial<Signal> = {}): Signal => ({
  key: "slack/acme:#eng:1700000100.000100",
  source: "acme",
  kind: "slack",
  channel: "#eng",
  ts: "1700000100.000100",
  time: "2026-06-08T15:00:00Z",
  author: "Sam",
  text: "can you review this?",
  ...overrides,
});

test("planRun separates after-hours and work-hours cursors, retention, and due sources", () => {
  const cfg = baseConfig();
  // Saturday 14:00 local -> after hours; last work run was Friday 17:00
  const friday = new Date(2026, 5, 5, 17, 0, 0).getTime();
  const saturday = new Date(2026, 5, 6, 14, 0, 0).getTime();
  const monday = new Date(2026, 5, 8, 10, 0, 0).getTime();

  const handled = { "slack/acme": { "#eng": "1700000100" } };
  const held = { "slack/acme": { "#eng": "1700000200" } };
  const workCollected = {
    "slack/acme": new Date(friday).toISOString(),
    "weather/home": new Date(friday).toISOString(),
  };

  const ah = planRun({
    cfg,
    now: saturday,
    handled,
    held,
    workCollected,
    afterHoursCollected: { "weather/home": new Date(saturday - 60_000).toISOString() },
  });
  expect(ah.afterHours).toBe("high");
  expect(ah.minPriority).toBe("high");
  expect(ah.cursorsFile).toBe("after-hours-cursors.json");
  expect(ah.collectedFile).toBe("after-hours-collected.json");
  // After hours merges held cursors so held messages aren't re-triaged every 15m
  expect(ah.cursors["slack/acme"]?.["#eng"]).toBe("1700000200");
  // Retention reaches back to Friday's work collection so notified.json isn't pruned over the weekend
  expect(ah.notifiedFrom).toBeLessThanOrEqual(friday);
  // weather/home already ran at 13:59 Saturday (past 07:00 cron) -> skipped
  expect(ah.skipped.has("weather/home")).toBe(true);

  const work = planRun({
    cfg,
    now: monday,
    handled,
    held,
    workCollected,
    afterHoursCollected: {},
  });
  expect(work.afterHours).toBeUndefined();
  expect(work.minPriority).toBe("normal");
  expect(work.cursorsFile).toBe("cursors.json");
  expect(work.collectedFile).toBe("collected.json");
  // Work hours ignores held cursors so after-hours messages resurface for the morning summary
  expect(work.cursors["slack/acme"]?.["#eng"]).toBe("1700000100");
  expect(work.windows["slack/acme"]).toBe(String(Math.floor(friday / 1000)));
  expect(work.skipped.has("weather/home")).toBe(false);
});

test("decideDelivery suppresses repeats, re-notifies on escalation, and gates actions by repeat and after-hours", () => {
  const cfg = baseConfig({
    actions: {
      page: {
        when: { min_priority: "normal", categories: ["incident"] },
        run: ["echo", "page"],
      },
      mark: {
        when: { min_priority: "low" },
        do: ["mark_read"],
      },
    },
  });
  const now = new Date(2026, 5, 8, 10, 0, 0).getTime();
  const s1 = sig({ key: "k1", url: "https://slack.test/1" });
  const result: Triage = {
    title: "DB slow",
    summary: "• DB slow",
    items: [{ ids: ["m1"], priority: "normal", category: "incident", reason: "DB latency up" }],
  };

  // Already notified at normal -> repeat suppresses notification and command action, keeps built-in
  const repeated = decideDelivery({
    cfg,
    result,
    fresh: [s1],
    sent: { k1: { priority: "normal", at: new Date(now - 60_000).toISOString() } },
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [],
    listed: [],
    still: [],
  });
  expect(repeated.news).toHaveLength(0);
  expect(repeated.priority).toBe("none");
  expect(repeated.carrier).toBe(false);
  expect(repeated.plans).toHaveLength(0);
  expect(repeated.commands).toHaveLength(0);
  expect(repeated.builtins.map((r) => r.name)).toEqual(["mark"]);
  expect(repeated.logItems?.[0]?.repeat).toBe(true);

  // Escalated to high -> re-notifies and fires command action
  const escalated = decideDelivery({
    cfg,
    result: { ...result, items: [{ ...result.items[0]!, priority: "high" }] },
    fresh: [s1],
    sent: { k1: { priority: "normal", at: new Date(now - 60_000).toISOString() } },
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [],
    listed: [],
    still: [],
  });
  expect(escalated.priority).toBe("high");
  expect(escalated.carrier).toBe(true);
  expect(escalated.commands.map((r) => r.name)).toEqual(["page"]);
  expect(escalated.plans).toHaveLength(1);
  expect(escalated.plans[0]!.url).toBe("https://slack.test/1");
  expect(escalated.plans[0]!.carriesTriage).toBe(true);
  expect(escalated.carried).toHaveLength(1);

  // After hours (threshold high): normal item is held, so neither command nor built-in runs
  const heldAfterHours = decideDelivery({
    cfg,
    result,
    fresh: [s1],
    sent: {},
    afterHours: "high",
    minPriority: "high",
    now,
    reminders: [],
    listed: [],
    still: [],
  });
  expect(heldAfterHours.carrier).toBe(false);
  expect(heldAfterHours.runs).toHaveLength(0);
  expect(heldAfterHours.plans).toHaveLength(0);
});

test("decideDelivery builds loud-action carriers below min_priority, standalone reminders, and exit codes", () => {
  const cfg = baseConfig({
    actions: {
      loud_cmd: {
        when: { min_priority: "none", categories: ["fyi"] },
        run: ["echo", "loud"],
      },
      quiet_cmd: {
        when: { min_priority: "none", categories: ["request"] },
        run: ["echo", "quiet"],
        quiet: true,
      },
    },
  });
  const now = new Date(2026, 5, 8, 10, 0, 0).getTime();
  const s1 = sig({ key: "k1", url: "https://slack.test/loud" });

  // Below min_priority (normal) with a loud command action -> forces a low-priority carrier
  const loudDecision = decideDelivery({
    cfg,
    result: {
      title: "Nothing urgent",
      summary: "All quiet",
      items: [{ ids: ["m1"], priority: "none", category: "fyi", reason: "deploy started" }],
    },
    fresh: [s1],
    sent: {},
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [],
    listed: [],
    still: [],
  });
  expect(loudDecision.above).toBe(false);
  expect(loudDecision.carrier).toBe(true);
  expect(loudDecision.plans).toHaveLength(1);
  expect(loudDecision.plans[0]!.priority).toBe("low");
  expect(loudDecision.plans[0]!.title).toContain("deploy started");
  expect(loudDecision.plans[0]!.url).toBe("https://slack.test/loud");
  expect(loudDecision.plans[0]!.body).toContain("Actions: loud_cmd");

  // Below min_priority with only a quiet command action -> no carrier, no notification
  const quietDecision = decideDelivery({
    cfg,
    result: {
      title: "Nothing urgent",
      summary: "All quiet",
      items: [{ ids: ["m1"], priority: "low", category: "request", reason: "minor tweak" }],
    },
    fresh: [s1],
    sent: {},
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [],
    listed: [],
    still: [],
  });
  expect(quietDecision.carrier).toBe(false);
  expect(quietDecision.commands.map((r) => r.name)).toEqual(["quiet_cmd"]);
  expect(quietDecision.plans).toHaveLength(0);

  // Standalone reminder without triage carrier -> Still open plan without carriesTriage
  const loop: Loop = {
    ask: "Sam · #eng: approve PR",
    priority: "normal",
    anchors: [],
    url: "https://slack.test/ask",
    opened: new Date(now - 3_600_000).toISOString(),
    next: new Date(now).toISOString(),
    reminded: [],
  };
  const stillOnly = decideDelivery({
    cfg,
    result: undefined,
    fresh: [],
    sent: {},
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [["loop-1", loop]],
    listed: [["loop-1", loop]],
    still: ["Sam · #eng: approve PR (1h)"],
  });
  expect(stillOnly.carrier).toBe(false);
  expect(stillOnly.plans).toHaveLength(1);
  expect(stillOnly.plans[0]!.carriesTriage).toBeUndefined();
  expect(stillOnly.plans[0]!.includedStillIds).toEqual(["loop-1"]);

  expect(exitCode([], false)).toBe(NOOP);
  expect(exitCode([], true)).toBe(0);
  expect(exitCode(["slack/acme: timeout"], true)).toBe(1);
});

test("collectPhase isolates partial source failures, respects windows/skips, and sorts/floors fresh signals", async () => {
  const cfg = baseConfig({
    vips: { "vip@acme.com": "high" },
  });
  const friday = new Date(2026, 5, 5, 17, 0, 0).getTime();
  const monday = new Date(2026, 5, 8, 10, 0, 0).getTime();
  const plan = planRun({
    cfg,
    now: monday,
    handled: { "slack/acme": { "#eng": String(Math.floor(friday / 1000)) } },
    held: {},
    workCollected: {
      "slack/acme": new Date(friday).toISOString(),
      "weather/home": new Date(monday - 60_000).toISOString(),
    },
    afterHoursCollected: {},
  });
  const ctx: CollectCtx = {
    stateDir: "/tmp/unused",
    env: {},
    since: plan.since,
    vips: new Set(["vip@acme.com"]),
  };

  let seenSince = "";
  let skippedCalled = false;
  const sLater = sig({
    key: "k2",
    ts: String(Math.floor(monday / 1000) - 10),
    time: new Date(monday - 10_000).toISOString(),
    email: "vip@acme.com",
    to: "me",
  });
  const sEarlier = sig({
    key: "k1",
    ts: String(Math.floor(monday / 1000) - 60),
    time: new Date(monday - 60_000).toISOString(),
  });

  // Single non-critical blip (weather/alt) -> transient warning; healthy slack still succeeds
  const first = await collectPhase({
    cfg,
    plan,
    ctx,
    prevSourceFailures: {},
    collectors: [
      [
        "slack/acme",
        async (c) => {
          seenSince = c.since;
          return [sLater, sEarlier];
        },
      ],
      [
        "weather/home",
        async () => {
          skippedCalled = true;
          return [];
        },
      ],
      [
        "weather/alt",
        async () => {
          throw new Error("503");
        },
      ],
    ],
  });
  expect(skippedCalled).toBe(false);
  expect(seenSince).toBe(new Date(Math.floor(friday / 1000) * 1000).toISOString());
  expect(first.hardFailures).toEqual([]);
  expect(first.transientWarnings).toHaveLength(1);
  expect(first.nextSourceFailures["weather/alt"]).toBe(1);
  expect(first.ran.has("slack/acme")).toBe(true);
  expect(first.fresh.map((s) => s.key)).toEqual(["k1", "k2"]);
  expect(first.fresh[1]!.floor).toBe("high");

  // Second consecutive failure on weather/alt escalates to hard failure
  const second = await collectPhase({
    cfg,
    plan,
    ctx,
    prevSourceFailures: first.nextSourceFailures,
    collectors: [
      ["slack/acme", async () => []],
      [
        "weather/alt",
        async () => {
          throw new Error("503");
        },
      ],
    ],
  });
  expect(second.transientWarnings).toEqual([]);
  expect(second.hardFailures).toHaveLength(1);
  expect(second.nextSourceFailures["weather/alt"]).toBe(2);

  // Critical source failure (slack/acme) is immediately a hard failure even on streak 1
  const critical = await collectPhase({
    cfg,
    plan,
    ctx,
    prevSourceFailures: {},
    collectors: [
      [
        "slack/acme",
        async () => {
          throw new Error("auth expired");
        },
      ],
    ],
  });
  expect(critical.transientWarnings).toEqual([]);
  expect(critical.hardFailures).toEqual(["source slack/acme: auth expired"]);
});
