import { expect, spyOn, test } from "bun:test";
import type { Item } from "./actions";
import { readUpTo, runBuiltins } from "./builtins";
import { type Action, Config } from "../core/config";
import type { Signal } from "../collectors/signal";
import { THREAD_STREAM } from "../collectors/sources/slack";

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
    schema_version: 2,
    collectors: { slack: { acme: { exclude_channels: ["random", "#noise"] } } },
    standalone_triage: {
      categories: { fyi: "x" },
      actions: { clear: { when: { min_priority: "low" }, do: ["mark_read"] } },
    },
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
      items.map((item) => ({ name: "clear", action: cfg.standalone_triage.actions.clear!, item })),
      { stateDir: "/tmp", cfg, all, items, ledger: {}, now: 0, dryRun: true, servers: new Map() },
    );
    expect(log.mock.calls.map((c) => c[0])).toEqual(["would mark slack/acme #ops read"]);
  } finally {
    log.mockRestore();
  }
});

const slackCfg = (overrides: Partial<Config["collectors"]["slack"][string]> = {}) =>
  ({
    collectors: {
      slack: {
        acme: {
          channel_types: "public_channel,private_channel,mpim,im",
          mentions_only: false,
          max_channels: 50,
          max_messages_per_channel: 3,
          exclude_channels: ["CEXCL"],
          thread_mentions: true,
          ...overrides,
        },
      },
    },
    standalone_triage: {},
  }) as unknown as Config;

const markAction: Action = {
  when: { min_priority: "none" },
  do: ["mark_read"],
  quiet: false,
  timeout: 60_000,
};

test("runBuiltins reuses the open Slack server and never moves read markers backward", async () => {
  const all = [
    sig("C1", "100.000001"), // unread, LastRead older -> mark
    sig("C2", "100.000002"), // user read further during triage -> skip
    sig("C3", "100.000003"), // no longer unread -> skip
    sig("CEXCL", "100.000004"), // excluded channel -> skip
    sig("CTRUNC", "100.000001"),
    sig("CTRUNC", "100.000002"),
    sig("CTRUNC", "100.000003"), // hit max_messages_per_channel -> skip
  ];
  const item: Item = { priority: "low", category: "noise", reason: "chatter", signals: all };
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const servers = new Map([
    [
      "acme",
      {
        callText: async (tool: string, args: Record<string, unknown>) => {
          calls.push({ tool, args });
          if (tool === "conversations_unreads")
            return "ChannelID,LastRead\nC1,100.000000\nC2,100.000005\n";
          return "ok";
        },
      },
    ],
  ]);

  const { failures } = await runBuiltins([{ name: "clear", action: markAction, item }], {
    stateDir: "",
    cfg: slackCfg(),
    all,
    items: [item],
    ledger: {},
    now: Date.UTC(2026, 0, 5, 12),
    dryRun: false,
    servers,
  });

  expect(failures).toEqual([]);
  expect(calls).toEqual([
    {
      tool: "conversations_unreads",
      args: {
        include_messages: false,
        channel_types: "public_channel,private_channel,mpim,im",
        mentions_only: false,
        max_channels: 50,
      },
    },
    { tool: "conversations_mark", args: { channel_id: "C1", ts: "100.000001" } },
  ]);
});

test("runBuiltins skips mentions_only sources and reports missing open sessions", async () => {
  const s = sig("C1", "100.000001");
  const item: Item = { priority: "low", category: "noise", reason: "chatter", signals: [s] };
  const runs = [{ name: "clear", action: markAction, item }];
  const base = {
    stateDir: "",
    all: [s],
    items: [item],
    ledger: {},
    now: Date.UTC(2026, 0, 5, 12),
    dryRun: false,
    servers: new Map(),
  };

  const mentionsOnly = await runBuiltins(runs, { ...base, cfg: slackCfg({ mentions_only: true }) });
  expect(mentionsOnly.failures).toEqual([]);

  const missing = await runBuiltins(runs, { ...base, cfg: slackCfg() });
  expect(missing.failures).toEqual(["mark_read slack/acme: no open Slack session"]);
});
