import { expect, spyOn, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Config } from "../core/config";
import { type Followups, ledgerPath, type Loop } from "./followups";
import type { Triage } from "./llm";
import {
  buildTriageJson,
  collectPhase,
  commitPhase,
  decideDelivery,
  evaluateFollowups,
  exitCode,
  main,
  NOOP,
  parseMainArgs,
  planRun,
  runMain,
} from "./main";
import { writePause } from "../core/pause";
import {
  type CollectCtx,
  type Cursors,
  readState,
  type Signal,
  writeState,
} from "../collectors/signal";
import { executeTriggers, triggerKey } from "./triggers";

const baseConfig = (overrides: Record<string, unknown> = {}) => {
  const { collectors, sources, work_hours, ...triageOverrides } = overrides;
  return Config.parse({
    schema_version: 2,
    collectors: {
      slack: { acme: {} },
      weather: { home: { lat: 37.7, lon: -122.4, schedule: "0 7 * * *" } },
      ...((collectors ?? sources ?? {}) as Record<string, unknown>),
    },
    standalone_triage: {
      work_hours: work_hours ?? { days: ["mon", "tue", "wed", "thu", "fri"], start: 9, end: 17 },
      categories: { request: "req", fyi: "fyi", incident: "inc" },
      notify: { min_priority: "normal", after_hours_min_priority: "high" },
      ...triageOverrides,
    },
  });
};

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

test("consume: true triggers evaluate before capSignals, exclude from triage, and advance cursors in commitPhase", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-main-triggers-"));
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });
  try {
    const cfg = baseConfig({
      max_signals: 1,
      triggers: {
        deploy: {
          when: { sources: ["slack/acme"], channels: ["#deploys"], bot: true },
          run: "true",
          consume: true,
        },
      },
    });
    const monday = new Date(2026, 5, 8, 10, 0, 0).getTime();
    const ts1 = String(Math.floor(monday / 1000) - 60);
    const ts2 = String(Math.floor(monday / 1000) - 30);
    const plan = planRun({
      cfg,
      now: monday,
      handled: {},
      held: {},
      workCollected: {},
      afterHoursCollected: {},
    });
    const ctx: CollectCtx = { stateDir, env: {}, since: plan.since, vips: new Set() };
    const deploySig = sig({
      key: "slack/acme:#deploys:1",
      channel: "#deploys",
      ts: ts1,
      time: new Date(monday - 60_000).toISOString(),
      bot: true,
      text: "staging deploy done",
    });
    const otherSig = sig({
      key: "slack/acme:#eng:2",
      channel: "#eng",
      ts: ts2,
      time: new Date(monday - 30_000).toISOString(),
      text: "hello",
    });

    const collected = await collectPhase({
      cfg,
      plan,
      ctx,
      prevSourceFailures: {},
      collectors: [["slack/acme", async () => [deploySig, otherSig]]],
    });
    // max_signals: 1 capped collected.fresh to 1, but collected.unseen has both signals
    expect(collected.fresh).toHaveLength(1);
    expect(collected.unseen).toHaveLength(2);

    // Dry-run: previews consume without writing cursors.json or triggered.json
    const dryOutcome = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: collected.unseen,
      now: monday,
      workHours: cfg.standalone_triage.work_hours,
      dryRun: true,
    });
    expect(dryOutcome.consumed.map((s) => s.key)).toEqual([deploySig.key]);
    const dryDecision = decideDelivery({
      cfg,
      result: undefined,
      fresh: [],
      sent: {},
      afterHours: undefined,
      minPriority: "normal",
      now: monday,
      reminders: [],
      listed: [],
      still: [],
      loudTriggers: dryOutcome.loud,
    });
    const emptyFollowups = {
      ledgerFile: join(stateDir, "followups.json"),
      ledgerBefore: {},
      ledger: {},
      digesting: false,
      lastDigestPath: join(stateDir, "last-digest"),
      reminders: [],
      listed: [],
      still: [],
      failures: [],
    };
    await commitPhase({
      root,
      stateDir,
      dryRun: true,
      cfg,
      plan,
      collected,
      fresh: [],
      dropped: [],
      consumed: dryOutcome.consumed,
      checked: new Map(),
      briefs: new Map(),
      followups: emptyFollowups,
      decision: dryDecision,
      sent: {},
      notifiedPath: join(stateDir, "notified.json"),
      httpCache: {},
      httpCachePath: join(stateDir, "http-cache.json"),
      httpCacheBefore: "{}",
      lastWorkPath: join(stateDir, "last-work-run"),
      servers: new Map(),
      failures: [],
      log: { at: new Date(monday).toISOString() },
    });
    expect(existsSync(join(stateDir, "cursors.json"))).toBe(false);
    expect(existsSync(join(stateDir, "triggered.json"))).toBe(false);

    // Real run where all unseen signals are consumed: fresh is empty (no LLM triage), cursor advances
    const realOutcome = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: [deploySig],
      now: monday,
      workHours: cfg.standalone_triage.work_hours,
      dryRun: false,
      runner: async () => undefined,
    });
    expect(realOutcome.consumed.map((s) => s.key)).toEqual([deploySig.key]);
    const code = await commitPhase({
      root,
      stateDir,
      dryRun: false,
      cfg,
      plan,
      collected,
      fresh: [],
      dropped: [],
      consumed: realOutcome.consumed,
      checked: new Map(),
      briefs: new Map(),
      followups: emptyFollowups,
      decision: dryDecision,
      sent: {},
      notifiedPath: join(stateDir, "notified.json"),
      httpCache: {},
      httpCachePath: join(stateDir, "http-cache.json"),
      httpCacheBefore: "{}",
      lastWorkPath: join(stateDir, "last-work-run"),
      servers: new Map(),
      failures: [],
      log: { at: new Date(monday).toISOString() },
    });
    expect(code).toBe(NOOP);
    const cursors = readState<Cursors>(join(stateDir, "cursors.json"));
    expect(cursors["slack/acme"]?.["#deploys"]).toBe(ts1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("decideDelivery announces quiet: false triggers alone or alongside a triage carrier", () => {
  const cfg = baseConfig({
    triggers: {
      smoke: {
        when: { channels: ["#deploys"], bot: true },
        run: "true",
        quiet: false,
      },
    },
  });
  const now = new Date(2026, 5, 8, 10, 0, 0).getTime();
  const s1 = sig({
    key: "k1",
    channel: "#deploys",
    bot: true,
    text: "deployed v2.1 to staging",
    url: "https://slack.test/deploy",
  });
  const loudTrigger = {
    name: "smoke",
    trigger: cfg.standalone_triage.triggers.smoke!,
    stream: "slack/acme:#deploys",
    key: triggerKey("smoke", [s1]),
    signals: [s1],
  };

  // Standalone loud trigger when no triage carrier exists
  const standalone = decideDelivery({
    cfg,
    result: undefined,
    fresh: [],
    sent: {},
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [],
    listed: [],
    still: [],
    loudTriggers: [loudTrigger],
  });
  expect(standalone.carrier).toBe(true);
  expect(standalone.plans).toHaveLength(1);
  expect(standalone.plans[0]!.priority).toBe("low");
  expect(standalone.plans[0]!.title).toContain("Trigger smoke");
  expect(standalone.plans[0]!.url).toBe("https://slack.test/deploy");

  // Riding along on a triage carrier -> appends Triggers: footer
  const combined = decideDelivery({
    cfg,
    result: {
      title: "Prod issue",
      summary: "• API errors",
      items: [{ ids: ["m1"], priority: "high", category: "incident", reason: "500s" }],
    },
    fresh: [sig({ key: "k2" })],
    sent: {},
    afterHours: undefined,
    minPriority: "normal",
    now,
    reminders: [],
    listed: [],
    still: [],
    loudTriggers: [loudTrigger],
  });
  expect(combined.plans).toHaveLength(1);
  expect(combined.plans[0]!.priority).toBe("high");
  expect(combined.plans[0]!.body).toContain("Triggers: smoke");
});

test("evaluateFollowups fetches Jira outcomes only when open Jira loops exist and tolerates lookup errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-main-jira-"));
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });
  const cfg = baseConfig({
    sources: {
      jira: { work: { url: "https://acme.atlassian.net" } },
    },
  });
  const now = new Date(2026, 5, 8, 12, 0, 0).getTime();
  const asked = now - 5 * 3_600_000;

  // 1. No open Jira follow-ups -> zero Jira outcome lookups.
  let calls = 0;
  const empty = await evaluateFollowups({
    root,
    stateDir,
    cfg,
    servers: new Map(),
    ran: new Set(["jira/work"]),
    all: [],
    fresh: [],
    afterHours: undefined,
    now,
    fetchJiraOutcome: async () => {
      calls++;
      return {
        assigneeAccountId: "me",
        assignedToMe: true,
        statusCategory: "In Progress",
        myLatestCommentAt: null,
      };
    },
  });
  expect(calls).toBe(0);
  expect(empty.failures).toEqual([]);

  // 2. Open Jira loop + lookup error -> loop stays open, no reminder, run does not fail.
  const openLoop: Followups = {
    jira1: {
      ask: "Sam · OPS-1: please look",
      priority: "normal",
      anchors: [
        {
          key: "work:OPS-1:c11",
          kind: "jira",
          source: "work",
          channel: "OPS-1",
          ts: (asked / 1000).toFixed(3),
        },
      ],
      opened: new Date(asked).toISOString(),
      next: new Date(now - 60_000).toISOString(),
      reminded: [],
    },
  };
  writeState(ledgerPath(root), openLoop);
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failedLookup = await evaluateFollowups({
      root,
      stateDir,
      cfg,
      servers: new Map(),
      ran: new Set(["jira/work"]),
      all: [],
      fresh: [],
      afterHours: undefined,
      now,
      fetchJiraOutcome: async () => {
        calls++;
        throw new Error("jira 503");
      },
    });
    expect(calls).toBe(1);
    expect(failedLookup.failures).toEqual([]);
    expect(failedLookup.ledger.jira1?.closed).toBeUndefined();
    expect(failedLookup.reminders).toEqual([]);
    expect(errSpy).toHaveBeenCalledTimes(1);
  } finally {
    errSpy.mockRestore();
  }

  // 3. Open Jira loop + Done outcome -> closes the loop cleanly.
  const closed = await evaluateFollowups({
    root,
    stateDir,
    cfg,
    servers: new Map(),
    ran: new Set(["jira/work"]),
    all: [],
    fresh: [],
    afterHours: undefined,
    now,
    fetchJiraOutcome: async () => {
      calls++;
      return {
        assigneeAccountId: "me",
        assignedToMe: true,
        statusCategory: "Done",
        myLatestCommentAt: null,
      };
    },
  });
  expect(calls).toBe(2);
  expect(closed.failures).toEqual([]);
  expect(closed.ledger.jira1?.closed?.reason).toBe("done in Jira");
});

test("planRun treats after_hours pause identically to outside work_hours during work hours", () => {
  const cfg = baseConfig();
  // Monday 10:00 local -> normally inside work_hours (9..17)
  const friday = new Date(2026, 5, 5, 17, 0, 0).getTime();
  const monday = new Date(2026, 5, 8, 10, 0, 0).getTime();
  const handled = { "slack/acme": { "#eng": "1700000100" } };
  const held = { "slack/acme": { "#eng": "1700000200" } };
  const workCollected = { "slack/acme": new Date(friday).toISOString() };

  const paused = planRun({
    cfg,
    now: monday,
    handled,
    held,
    workCollected,
    afterHoursCollected: {},
    pause: {
      until: new Date(monday + 3_600_000).toISOString(),
      mode: "after_hours",
      setAt: new Date(monday - 60_000).toISOString(),
    },
  });
  expect(paused.afterHours).toBe("high");
  expect(paused.minPriority).toBe("high");
  expect(paused.cursorsFile).toBe("after-hours-cursors.json");
  expect(paused.collectedFile).toBe("after-hours-collected.json");
  expect(paused.cursors["slack/acme"]?.["#eng"]).toBe("1700000200");
  expect(paused.notifiedFrom).toBeLessThanOrEqual(friday);
});

test("main exits 78 in all pause mode, logs run in runs.jsonl, and skips cursors/actions/notifications", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-main-pause-"));
  try {
    writeFileSync(
      join(root, "relay.yaml"),
      [
        "schema_version: 2",
        "collectors:",
        "  feed:",
        "    test:",
        "      url: https://example.invalid/feed.xml",
        "standalone_triage:",
        "  categories:",
        "    fyi: fyi",
        "  notify:",
        "    min_priority: normal",
        "    after_hours_min_priority: high",
      ].join("\n"),
    );
    const now = Date.parse("2026-06-08T15:00:00.000Z");
    writePause(root, { durationMs: 3_600_000, mode: "all", reason: "focus", now });

    const code = await main(false, root, now);
    expect(code).toBe(NOOP);
    expect(existsSync(join(root, ".state", "cursors.json"))).toBe(false);
    expect(existsSync(join(root, ".state", "notified.json"))).toBe(false);
    expect(existsSync(join(root, ".state", "collected.json"))).toBe(false);

    const lines = readFileSync(join(root, ".state", "runs.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry.exit).toBe(NOOP);
    expect(entry.paused).toBe("all");
    expect(entry.notified).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runMain --dry-run --json emits structured JSON on stdout and routes human logs to stderr", async () => {
  expect(parseMainArgs(["--dry-run", "--json"])).toEqual({ dryRun: true, json: true });
  expect("error" in parseMainArgs(["--bogus"])).toBe(true);
  expect(buildTriageJson({ failures: ["llm: timeout"] })).toEqual({
    priority: "none",
    title: "",
    summary: "",
    items: [],
    actions: [],
    still: [],
    failures: ["llm: timeout"],
  });

  const dir = mkdtempSync(join(tmpdir(), "watch-main-json-"));
  const stdoutLogs: string[] = [];
  const stderrLogs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (m: string) => stdoutLogs.push(m);
  console.error = (m: string) => stderrLogs.push(m);
  try {
    copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
    writeFileSync(
      join(dir, "relay.local.yaml"),
      "collectors:\n  github:\n    acme:\n      repos: [acme/api]\n      events: [review]\n",
    );
    const nowSec = String(Math.floor(Date.now() / 1000));
    const reviewSignal: Signal = {
      key: "github/acme:acme/api#42:review:1",
      source: "acme",
      kind: "github",
      channel: "acme/api",
      stream: "acme/api#42:review",
      ts: nowSec,
      time: new Date().toISOString(),
      author: "sam",
      text: "Review requested: Fix token refresh",
      url: "https://github.com/acme/api/pull/42",
    };
    const code = await runMain({
      dryRun: true,
      json: true,
      root: dir,
      collectors: [["github/acme", async () => [reviewSignal]]],
    });
    expect(code).toBe(NOOP);
    // Stdout must contain ONLY valid JSON (one payload), while progress logs went to stderr
    expect(stdoutLogs).toHaveLength(1);
    const parsed = JSON.parse(stdoutLogs[0]!);
    expect(parsed).toMatchObject({
      priority: "normal",
      actions: [],
      still: [],
      failures: [],
    });
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({
      priority: "normal",
      category: "review",
    });
    expect(stderrLogs.some((l) => l.includes("1 unread, 1 new"))).toBe(true);
  } finally {
    console.log = origLog;
    console.error = origErr;
    rmSync(dir, { recursive: true, force: true });
  }
});
