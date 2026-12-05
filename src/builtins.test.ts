import { expect, spyOn, test } from "bun:test";
import { readUpTo, runBuiltins } from "./builtins";
import { Config } from "./config";
import type { Signal } from "./signal";
import { THREAD_STREAM } from "./sources/slack";

const sig = (channel: string, ts: string, stream?: string): Signal => ({
  key: `acme:${channel}:${ts}`,
  source: "acme",
  kind: "slack",
  channel,
  ts,
  time: "",
  author: "Sam",
  text: "",
  ...(stream ? { stream } : {}),
});

test("mark_read never hides an unread message it isn't clearing", () => {
  const all = [
    sig("#ops", "3"),
    sig("#ops", "1"),
    sig("#ops", "2"), // a request, kept
    sig("#news", "1"),
    sig("#news", "2"),
    sig("#big", "1"),
    sig("#ops", "4", THREAD_STREAM),
  ];
  const cleared = new Set(
    ["#ops:1", "#ops:3", "#ops:4", "#news:1", "#news:2", "#big:1"].map((k) => `acme:${k}`),
  );
  const marks = readUpTo(all, cleared, (_, channel) => channel !== "#big");
  expect(marks).toEqual([
    { source: "acme", channel: "#ops", ts: "1" },
    { source: "acme", channel: "#news", ts: "2" },
  ]);
});

test("mark_read skips excluded channels with or without #", async () => {
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "x" },
    notify: {},
    sources: { slack: { acme: { exclude_channels: ["random", "#noise"] } } },
    actions: { clear: { when: { min_priority: "low" }, do: ["mark_read"] } },
  });
  const all = [sig("#random", "1"), sig("noise", "2"), sig("#ops", "3")];
  const items = all.map((s) => ({
    title: s.channel,
    summary: "",
    reason: "",
    category: "fyi",
    priority: "low" as const,
    signals: [s],
  }));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runBuiltins(
      items.map((item) => ({ name: "clear", action: cfg.actions.clear!, item })),
      { stateDir: "/tmp", cfg, all, items, ledger: {}, now: 0, dryRun: true, env: {} },
    );
    expect(log.mock.calls.map((c) => c[0])).toEqual(["would mark slack/acme #ops read"]);
  } finally {
    log.mockRestore();
  }
});
