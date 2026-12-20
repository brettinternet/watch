import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Replies, replyTarget } from "./actions";
import { Config } from "../core/config";
import { readState, type Signal } from "../collectors/signal";
import {
  executeTriggers,
  planTriggers,
  TRIGGERED_TTL_MS,
  type Triggered,
  triggerEntryKey,
  triggerEnv,
  triggerKey,
  triggerSignalMatches,
} from "./triggers";

const sig = (overrides: Partial<Signal> = {}): Signal => ({
  key: "slack/acme:#deploys:1700000001.000100",
  source: "acme",
  kind: "slack",
  channel: "#deploys",
  ts: "1700000001.000100",
  time: "2026-06-08T15:00:00Z",
  author: "deploy-bot",
  text: "PR #42 is now on staging",
  bot: true,
  ...overrides,
});

const parseTriggers = (triggers: Record<string, unknown>, workHours?: Record<string, unknown>) =>
  Config.parse({
    schema_version: 2,
    standalone_triage: {
      ...(workHours ? { work_hours: workHours } : {}),
      categories: { fyi: "x" },
      triggers,
    },
  });

test("triggerSignalMatches checks sources, channels, to, bot, author regex/list, and text", () => {
  const {
    standalone_triage: { triggers },
  } = parseTriggers({
    by_regex: {
      when: {
        sources: ["slack/acme"],
        channels: ["#deploys"],
        to: ["me"],
        bot: true,
        author: "deploy|release",
        text: "now on staging",
      },
      run: "true",
    },
    by_list: {
      when: {
        author: ["Sam", "ops@acme.com"],
      },
      run: "true",
    },
  });

  const matching = sig({ to: "me" });
  expect(triggerSignalMatches(triggers.by_regex!.when, matching)).toBe(true);
  expect(triggerSignalMatches(triggers.by_regex!.when, { ...matching, source: "other" })).toBe(
    false,
  );
  expect(triggerSignalMatches(triggers.by_regex!.when, { ...matching, channel: "#general" })).toBe(
    false,
  );
  expect(triggerSignalMatches(triggers.by_regex!.when, { ...matching, to: "others" })).toBe(false);
  expect(triggerSignalMatches(triggers.by_regex!.when, { ...matching, bot: undefined })).toBe(
    false,
  );
  expect(triggerSignalMatches(triggers.by_regex!.when, { ...matching, author: "human" })).toBe(
    false,
  );
  expect(triggerSignalMatches(triggers.by_regex!.when, { ...matching, text: "rolled back" })).toBe(
    false,
  );

  expect(triggerSignalMatches(triggers.by_list!.when, sig({ author: "sam" }))).toBe(true);
  expect(
    triggerSignalMatches(triggers.by_list!.when, sig({ author: "Pat", email: "OPS@acme.com" })),
  ).toBe(true);
  expect(triggerSignalMatches(triggers.by_list!.when, sig({ author: "Lee" }))).toBe(false);
});

test("planTriggers enforces work_hours_only and after, groups by stream, and produces stable keys", () => {
  const cfg = parseTriggers(
    {
      work_only: {
        when: { channels: ["deploys"], work_hours_only: true },
        run: "true",
      },
      afternoon: {
        when: { channels: ["deploys"], after: 14 },
        run: "true",
      },
    },
    { days: ["mon", "tue", "wed", "thu", "fri"], start: 9, end: 17 },
  );

  const s1 = sig({ key: "k1", ts: "1700000001.000100" });
  const s2 = sig({ key: "k2", ts: "1700000002.000100" });
  const sOtherStream = sig({ key: "k3", stream: "thread-1", ts: "1700000003.000100" });

  // Saturday 15:00 local: work_only skipped, afternoon matches (hour 15 >= 14)
  const saturdayAfternoon = new Date(2026, 5, 6, 15, 0, 0).getTime();
  const sat = planTriggers(
    cfg.standalone_triage.triggers,
    [s1, s2, sOtherStream],
    {},
    saturdayAfternoon,
    cfg.standalone_triage.work_hours,
  );
  expect(sat.runs.map((r) => [r.name, r.signals.map((s) => s.key)])).toEqual([
    ["afternoon", ["k1", "k2"]],
    ["afternoon", ["k3"]],
  ]);

  // Monday 10:00 local: work_only matches, afternoon skipped (hour 10 < 14)
  const mondayMorning = new Date(2026, 5, 8, 10, 0, 0).getTime();
  const mon = planTriggers(
    cfg.standalone_triage.triggers,
    [s1, s2],
    {},
    mondayMorning,
    cfg.standalone_triage.work_hours,
  );
  expect(mon.runs.map((r) => r.name)).toEqual(["work_only"]);
  expect(mon.runs[0]!.key).toMatch(/^trigger-[0-9a-f]{16}$/);
  expect(mon.runs[0]!.key).toBe(triggerKey("work_only", [s2, s1]));
  expect(mon.runs[0]!.key).not.toBe(triggerKey("afternoon", [s1, s2]));
});

test("executeTriggers dedupes via triggered.json (0o600, 7d TTL), handles resurfaces and failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-triggers-dedupe-"));
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });
  try {
    const cfg = parseTriggers({
      smoke: {
        when: { channels: ["deploys"], bot: true },
        run: "true",
        consume: true,
      },
    });
    const now = Date.UTC(2026, 5, 8, 15, 0, 0);
    const expiredAt = now - TRIGGERED_TTL_MS - 1_000;
    const triggeredPath = join(stateDir, "triggered.json");
    writeFileSync(
      triggeredPath,
      JSON.stringify({ [triggerEntryKey("smoke", "old-key")]: expiredAt }),
    );

    const s1 = sig({ key: "k1" });
    const s2 = sig({ key: "k2" });
    const calls: string[][] = [];

    // Failed run: not recorded in triggered.json and not consumed
    const failed = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: [s1],
      now,
      workHours: undefined,
      dryRun: false,
      runner: async () => "trigger smoke exited 1",
    });
    expect(failed.failures).toEqual(["trigger smoke exited 1"]);
    expect(failed.fired).toEqual([]);
    expect(failed.consumed).toEqual([]);
    expect(readState<Triggered>(triggeredPath)[triggerEntryKey("smoke", "k1")]).toBeUndefined();

    // Successful run: recorded with 0o600, expired entry pruned, signal consumed
    const first = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: [s1],
      now,
      workHours: undefined,
      dryRun: false,
      runner: async (_r, run) => {
        calls.push(run.signals.map((s) => s.key));
        return undefined;
      },
    });
    expect(first.failures).toEqual([]);
    expect(first.fired).toEqual(["smoke"]);
    expect(first.consumed.map((s) => s.key)).toEqual(["k1"]);
    expect(calls).toEqual([["k1"]]);
    expect(statSync(triggeredPath).mode & 0o777).toBe(0o600);
    const stored = readState<Triggered>(triggeredPath);
    expect(stored[triggerEntryKey("smoke", "k1")]).toBe(now);
    expect(stored[triggerEntryKey("smoke", "old-key")]).toBeUndefined();

    // Resurfaced s1 + new s2: s1 does not re-fire but stays consumed; s2 fires once
    const second = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: [s1, s2],
      now: now + 60_000,
      workHours: undefined,
      dryRun: false,
      runner: async (_r, run) => {
        calls.push(run.signals.map((s) => s.key));
        return undefined;
      },
    });
    expect(calls).toEqual([["k1"], ["k2"]]);
    expect(second.fired).toEqual(["smoke"]);
    expect(second.consumed.map((s) => s.key).sort()).toEqual(["k1", "k2"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runTrigger passes minimalEnv (no secrets), JSON on stdin, and records replies.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-triggers-exec-"));
  const stateDir = join(root, ".state");
  mkdirSync(join(stateDir, "slack", "acme"), { recursive: true });
  writeFileSync(
    join(stateDir, "slack", "acme", "channels_cache_v2.json"),
    JSON.stringify([{ id: "C99", name: "#deploys" }]),
  );
  const capturePath = join(root, "captured.json");

  const envCheck = triggerEnv(
    {
      PATH: "/usr/bin",
      HOME: "/Users/test",
      XDG_CONFIG_HOME: "/Users/test/.config",
      SLACK_ACME_XOXC_TOKEN: "xoxc-secret",
      PUSHOVER_TOKEN: "push-secret",
      NOON_RUN_ID: "noon-123",
      ANTHROPIC_API_KEY: "sk-ant-secret",
    },
    "smoke",
    "trigger-abc123",
  );
  expect(envCheck).toEqual({
    PATH: "/usr/bin",
    HOME: "/Users/test",
    XDG_CONFIG_HOME: "/Users/test/.config",
    TRIAGE_TRIGGER: "smoke",
    TRIAGE_KEY: "trigger-abc123",
  });

  const prevSecret = process.env.SLACK_ACME_XOXC_TOKEN;
  process.env.SLACK_ACME_XOXC_TOKEN = "xoxc-must-not-leak";
  try {
    const cfg = parseTriggers({
      smoke: {
        when: { channels: ["deploys"], bot: true },
        run: [
          process.execPath,
          "-e",
          `const fs = require("node:fs");
           const stdin = fs.readFileSync(0, "utf8");
           fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
             stdin: JSON.parse(stdin),
             trigger: process.env.TRIAGE_TRIGGER,
             key: process.env.TRIAGE_KEY,
             secret: process.env.SLACK_ACME_XOXC_TOKEN ?? null,
           }));`,
        ],
      },
    });
    const s = sig({ thread: "1700000000.000100" });
    const now = Date.UTC(2026, 5, 8, 15, 0, 0);
    const out = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: [s],
      now,
      workHours: undefined,
      dryRun: false,
    });
    expect(out.failures).toEqual([]);
    expect(out.fired).toEqual(["smoke"]);

    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
      stdin: { trigger: string; key: string; signals: Signal[] };
      trigger: string;
      key: string;
      secret: string | null;
    };
    const expectedKey = triggerKey("smoke", [s]);
    expect(captured.trigger).toBe("smoke");
    expect(captured.key).toBe(expectedKey);
    expect(captured.secret).toBeNull();
    expect(captured.stdin.trigger).toBe("smoke");
    expect(captured.stdin.key).toBe(expectedKey);
    expect(captured.stdin.signals.map((x) => x.key)).toEqual([s.key]);

    const replies = readState<Replies>(join(stateDir, "replies.json"));
    expect(replies[expectedKey]).toBeDefined();
    expect(replyTarget(replies[expectedKey]!.targets)).toMatchObject({
      channel: "C99",
      ts: s.ts,
      thread: "1700000000.000100",
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SLACK_ACME_XOXC_TOKEN;
    else process.env.SLACK_ACME_XOXC_TOKEN = prevSecret;
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeTriggers --dry-run previews without spawning or writing state", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-triggers-dry-"));
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });
  try {
    const cfg = parseTriggers({
      smoke: {
        when: { channels: ["deploys"], bot: true },
        run: "exit 1",
        consume: true,
        quiet: false,
      },
    });
    let ran = false;
    const out = await executeTriggers({
      root,
      stateDir,
      triggers: cfg.standalone_triage.triggers,
      signals: [sig()],
      now: Date.UTC(2026, 5, 8, 15, 0, 0),
      workHours: undefined,
      dryRun: true,
      runner: async () => {
        ran = true;
        return undefined;
      },
    });
    expect(ran).toBe(false);
    expect(out.fired).toEqual([]);
    expect(out.failures).toEqual([]);
    expect(out.consumed).toHaveLength(1);
    expect(out.loud).toHaveLength(1);
    expect(existsSync(join(stateDir, "triggered.json"))).toBe(false);
    expect(existsSync(join(stateDir, "replies.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
