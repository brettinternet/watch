import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actionRuns,
  type Item,
  itemKey,
  loudPriority,
  loudRuns,
  type Replies,
  recordReplies,
  replyTarget,
} from "./actions";
import { Config } from "./config";
import { record, repeat } from "./items";
import { tellArgv } from "./notify";
import { readState, type Signal } from "./signal";

const sig = (kind: string, channel: string, ts: string, thread?: string): Signal => ({
  key: `acme:${channel}:${ts}`,
  source: "acme",
  kind,
  channel,
  ts,
  time: "",
  author: "Sam",
  text: "",
  ...(thread ? { thread } : {}),
});

test("an action's agent may write only to its item's Slack threads", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "watch-actions-"));
  mkdirSync(join(stateDir, "slack", "acme"), { recursive: true });
  writeFileSync(
    join(stateDir, "slack", "acme", "channels_cache_v2.json"),
    JSON.stringify([{ id: "C1", name: "#ops" }]),
  );
  const item = (signals: Signal[]): Item => ({
    priority: "high",
    category: "incident",
    reason: "",
    signals,
  });
  const reply = sig("slack", "#ops", "1700000002.000000", "1700000001.000000");
  const one = item([sig("github", "acme/api", "1"), sig("slack", "#unknown", "1"), reply]);
  recordReplies(stateDir, one, Date.now());
  const { targets } = readState<Replies>(join(stateDir, "replies.json"))[itemKey(one)]!;

  // The channel id from the cache, the thread root, and nothing from GitHub or unknown channels.
  expect(replyTarget(targets)).toMatchObject({ channel: "C1", thread: "1700000001.000000" });
  expect(() => replyTarget(targets, "acme:#general:1700000003.000000")).toThrow("must be one of");

  const two = item([reply, sig("slack", "#ops", "1700000005.000000")]);
  recordReplies(stateDir, two, Date.now());
  const both = readState<Replies>(join(stateDir, "replies.json"))[itemKey(two)]!.targets;
  expect(() => replyTarget(both)).toThrow("several threads");
  expect(replyTarget(both, reply.key).thread).toBe("1700000001.000000");

  // An item without Slack messages is still recorded, so its agent can settle its follow-ups.
  const pr = item([sig("github", "acme/api", "2")]);
  recordReplies(stateDir, pr, Date.now());
  const record = readState<Replies>(join(stateDir, "replies.json"))[itemKey(pr)]!;
  expect(record.keys).toEqual(["acme:acme/api:2"]);
  expect(() => replyTarget(record.targets)).toThrow("no Slack messages");
});

test("a command action forces a notification only for items its signal filter matches", () => {
  const { actions } = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "x" },
    notify: {},
    actions: {
      deploy: {
        when: {
          sources: ["slack/acme"],
          min_priority: "low",
          channels: ["#deploys"],
          to: ["me"],
          bot: true,
          text: "please verify|now on staging",
        },
        run: "true",
      },
    },
  });
  const low = (s: Partial<Signal>): Item => ({
    priority: "low",
    category: "fyi",
    reason: "",
    signals: [{ ...sig("slack", "#deploys", "1"), ...s }],
  });
  const loud = (item: Item) => loudRuns(actionRuns(actions, [item], Date.now())).length > 0;

  expect(loud(low({ to: "me", bot: true, text: "PR #1 is now on Staging" }))).toBe(true);
  expect(loud(low({ channel: "#general", to: "others", text: "invite?" }))).toBe(false);
  expect(loud(low({ to: "me", text: "please verify" }))).toBe(false); // not a bot
  expect(loud(low({ to: "me", bot: true, text: "deploy failed" }))).toBe(false);
});

test("repeated items skip command actions while built-in actions still run", () => {
  const { actions } = Config.parse({
    version: 1,
    llm: {},
    categories: { incident: "x", fyi: "x" },
    notify: {},
    actions: {
      investigate: { when: { min_priority: "high" }, run: "true" },
      clear: { when: { min_priority: "none" }, do: ["mark_read"] },
    },
  });
  const now = Date.UTC(2026, 0, 2, 8, 0);
  const repeated: Item = {
    priority: "high",
    category: "incident",
    reason: "Outage",
    signals: [sig("slack", "#ops", "1")],
  };
  const fresh: Item = {
    priority: "high",
    category: "incident",
    reason: "New outage",
    signals: [sig("slack", "#ops", "2")],
  };
  const sent = record({}, [repeated], now - 3600_000, 0);
  const runs = actionRuns(actions, [repeated, fresh], now, (i) => repeat(sent, i));

  expect(runs.map((r) => [r.name, r.item.reason])).toEqual([
    ["clear", "Outage"],
    ["investigate", "New outage"],
    ["clear", "New outage"],
  ]);
  expect(loudRuns(runs).map((r) => r.item.reason)).toEqual(["New outage"]);
});

test("loud command actions below min_priority never pass none to tellArgv", () => {
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "x" },
    notify: {
      min_priority: "normal",
      args: { low: ["--pushover-priority", "low"], normal: ["--pushover-priority", "normal"] },
    },
    actions: {
      ping: { when: { min_priority: "none" }, run: "true" },
    },
  });
  const item = (priority: Item["priority"]): Item => ({
    priority,
    category: "fyi",
    reason: "Heads up",
    signals: [sig("slack", "#ops", priority)],
  });
  const noneRuns = loudRuns(actionRuns(cfg.actions, [item("none")], Date.now()));
  const pNone = loudPriority(noneRuns);
  expect(pNone).toBe("low");
  expect(tellArgv("/tmp", cfg.notify, pNone, "t", "b")).toContain("--pushover-priority");

  const mixedRuns = loudRuns(actionRuns(cfg.actions, [item("none"), item("normal")], Date.now()));
  expect(loudPriority(mixedRuns)).toBe("normal");
});
