import { expect, test } from "bun:test";
import { Config } from "../core/config";
import type { Followups } from "./followups";
import { conversation, recheck } from "./recheck";
import type { Signal } from "../collectors/signal";
import { SLACK_CONCURRENCY, type SlackServer } from "../collectors/sources/slack";

const msg = (ts: string, extra: Partial<Signal> = {}): Signal => ({
  key: `acme:#ops:${ts}`,
  source: "acme",
  kind: "slack",
  channel: "#ops",
  ts,
  time: "",
  author: "Kim",
  text: ts,
  ...extra,
});

test("a recheck reads only the ask's own conversation, never unrelated channel chatter", () => {
  const root = msg("100.0");
  const ask = msg("110.0", { thread: "100.0", to: "me" });
  const reply = msg("120.0", { thread: "100.0" });
  const chatter = [msg("130.0"), msg("140.0", { thread: "130.0" }), msg("90.0")];
  const found = [...chatter, reply, ask, root, reply];

  // A thread ask sees its thread from the root, in order and once each.
  expect(conversation(ask, found).map((s) => s.ts)).toEqual(["100.0", "110.0", "120.0"]);
  // A channel ask with no thread sees only replies to it.
  const top = msg("130.0", { to: "me" });
  expect(conversation(top, found).map((s) => s.ts)).toEqual(["130.0", "140.0"]);
  // A DM ask sees the top-level conversation after it.
  const dm = { ...msg("100.0", { channel: "@kim", to: "dm" }) };
  const dms = ["90.0", "100.0", "120.0"].map((ts) => msg(ts, { channel: "@kim" }));
  expect(
    conversation(dm, [...dms, msg("110.0", { channel: "@kim", thread: "90.0" })]).map((s) => s.ts),
  ).toEqual(["100.0", "120.0"]);
});

test("recheck records recheckedTs and skips unchanged threads on later runs", async () => {
  const cfg = Config.parse({
    schema_version: 2,
    standalone_triage: { llm: { agent: "claude" }, categories: { request: "x" } },
  });
  const rows: Record<string, string>[] = [
    { Channel: "C1", MsgID: "100.0", Text: "can you deploy?", UserID: "U2" },
    { Channel: "C1", MsgID: "120.0", ThreadTs: "100.0", Text: "bump", UserID: "U3" },
  ];
  const server: SlackServer = {
    users: new Map([
      ["U1", { name: "Me" }],
      ["U2", { name: "Sam" }],
      ["U3", { name: "Pat" }],
    ]),
    channels: [{ id: "C1", name: "#ops" }],
    me: { id: "U1", groups: new Set(), threads: new Set(), posts: new Map(), mine: [] },
    call: async (tool) => (tool === "conversations_replies" ? rows : []),
    callText: async () => "",
    close: async () => {},
  };
  const servers = new Map([["acme", server]]);
  const ledger: Followups = {
    a1: {
      ask: "Sam · #ops: deploy",
      priority: "normal",
      anchors: [
        { key: "acme:#ops:100.0", kind: "slack", source: "acme", channel: "#ops", ts: "100.0" },
      ],
      opened: "2026-05-01T10:00:00Z",
      next: "2026-05-01T14:00:00Z",
      reminded: [],
    },
  };

  let calls = 0;
  let fastFlags: (boolean | undefined)[] = [];
  let handled: { loop: string; reason: string }[] = [];
  const fakeRun: Parameters<typeof recheck>[5] = async (_llm, _prompt, _schema, opts) => {
    calls++;
    fastFlags.push(opts?.fast);
    return JSON.stringify({ structured_output: { handled } });
  };

  // First run: thread has a reply from Pat (120.0), LLM says still open -> records recheckedTs.
  const afterFirst = await recheck(cfg, servers, ledger, ["a1"], 1_000, fakeRun);
  expect(calls).toBe(1);
  expect(fastFlags).toEqual([true]);
  expect(afterFirst.a1!.recheckedTs).toBe("120.0");
  expect(afterFirst.a1!.closed).toBeUndefined();

  // Second run: unchanged thread -> skips LLM call completely.
  const afterSecond = await recheck(cfg, servers, afterFirst, ["a1"], 2_000, fakeRun);
  expect(calls).toBe(1);
  expect(afterSecond).toEqual(afterFirst);

  // Third run: a new reply arrives -> re-runs LLM, updates recheckedTs, and closes when handled.
  rows.push({
    Channel: "C1",
    MsgID: "130.0",
    ThreadTs: "100.0",
    Text: "I handled it",
    UserID: "U3",
  });
  handled = [{ loop: "L1", reason: "Pat handled it" }];
  const afterThird = await recheck(cfg, servers, afterSecond, ["a1"], 3_000, fakeRun);
  expect(calls).toBe(2);
  expect(afterThird.a1!.recheckedTs).toBe("130.0");
  expect(afterThird.a1!.closed?.reason).toBe("handled in Slack: Pat handled it");
});

test("recheck fetches Slack threads with bounded concurrency and keeps loop order deterministic", async () => {
  const cfg = Config.parse({
    schema_version: 2,
    standalone_triage: { llm: { agent: "claude" }, categories: { request: "x" } },
  });
  const count = 6;
  let inFlight = 0;
  let maxInFlight = 0;
  const server: SlackServer = {
    users: new Map([
      ["U1", { name: "Me" }],
      ["U2", { name: "Sam" }],
      ["U3", { name: "Pat" }],
    ]),
    channels: [{ id: "C1", name: "#ops" }],
    me: { id: "U1", groups: new Set(), threads: new Set(), posts: new Map(), mine: [] },
    call: async (tool, args) => {
      if (tool !== "conversations_replies") return [];
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const ts = args.thread_ts as string;
      const idx = Number(ts.split(".")[0]) - 100;
      // Later threads resolve faster to ensure L1..Ln ordering still follows `ids`.
      await Bun.sleep((count - idx) * 5);
      inFlight--;
      const rows: Record<string, string>[] = [
        { Channel: "C1", MsgID: ts, Text: `ask ${idx}`, UserID: "U2" },
        {
          Channel: "C1",
          MsgID: `${200 + idx}.0`,
          ThreadTs: ts,
          Text: `reply ${idx}`,
          UserID: "U3",
        },
      ];
      return rows;
    },
    callText: async () => "",
    close: async () => {},
  };

  const ledger: Followups = {};
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `a${i}`;
    ids.push(id);
    ledger[id] = {
      ask: `Sam · #ops: ask ${i}`,
      priority: "normal",
      anchors: [
        {
          key: `acme:#ops:${100 + i}.0`,
          kind: "slack",
          source: "acme",
          channel: "#ops",
          ts: `${100 + i}.0`,
        },
      ],
      opened: "2026-05-01T10:00:00Z",
      next: "2026-05-01T14:00:00Z",
      reminded: [],
    };
  }

  let promptSeen = "";
  const next = await recheck(
    cfg,
    new Map([["acme", server]]),
    ledger,
    ids,
    1_000,
    async (_llm, prompt) => {
      promptSeen = prompt;
      return JSON.stringify({ structured_output: { handled: [{ loop: "L1", reason: "done" }] } });
    },
  );

  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(SLACK_CONCURRENCY);
  // L1 must map to a0 (first id), not whichever thread resolved fastest.
  expect(promptSeen.indexOf("ask 0")).toBeLessThan(promptSeen.indexOf("ask 5"));
  expect(next.a0!.closed?.reason).toBe("handled in Slack: done");
  expect(next.a5!.closed).toBeUndefined();
});
