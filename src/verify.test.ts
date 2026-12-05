import { expect, test } from "bun:test";
import { Config } from "./config";
import type { Context } from "./llm";
import type { Signal } from "./signal";
import type { SlackServer } from "./sources/slack";
import { lookups, verify } from "./verify";

test("look-ups stay within configured sources and the items worth a second pass", () => {
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { request: "x" },
    notify: {},
    sources: { github: { work: { repos: ["Acme/API"] } }, linear: { acme: {} } },
  });
  const msg = (kind: string, text: string): Signal => ({
    key: text,
    source: "acme",
    kind,
    channel: "#ops",
    ts: "1",
    time: "",
    author: "Sam",
    text,
  });
  const fresh = [
    msg("slack", "can you review acme/api#7?"),
    msg("github", "Merged: x"),
    msg("slack", "<https://github.com/acme/api/pull/9|#9> and evil/repo#2 merged, and #10?"),
  ];
  const item = (ids: string[], priority: "low" | "normal", verify: string[]) => ({
    ids,
    priority,
    category: "request",
    reason: "",
    verify,
  });
  const first = {
    title: "",
    summary: "",
    items: [
      item(["m1"], "normal", [
        "thread",
        "evil/repo#1",
        "acme/api#7",
        "https://x.test",
        "ENG-4",
        "ENG-5",
      ]),
      item(["m2"], "normal", ["thread"]), // no Slack message to read the thread of
      // Linked PRs are looked up without being asked for, once, in configured repos only.
      item(["m3"], "normal", ["Acme/API#9"]),
      item(["m1"], "low", ["acme/api#8"]), // below the threshold
      item(["m9"], "normal", ["acme/api#10"]), // no such message
    ],
  };

  expect(
    lookups(cfg, fresh, first, "normal").map(({ for: id, label, pr }) => ({ id, label, pr })),
  ).toEqual([
    { id: "m1", label: "thread of m1", pr: undefined },
    { id: "m1", label: "Acme/API#7", pr: "github:acme/api#7" },
    { id: "m1", label: "ENG-4", pr: undefined },
    { id: "m3", label: "Acme/API#9", pr: "github:acme/api#9" },
  ]);
});

test("verify runs wanted lookups concurrently while preserving deterministic context order", async () => {
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { request: "x" },
    notify: {},
    sources: { slack: { acme: {} } },
  });
  const fresh: Signal[] = [
    {
      key: "acme:#a:1.0",
      source: "acme",
      kind: "slack",
      channel: "#a",
      ts: "1.0",
      time: "",
      author: "Sam",
      text: "first",
    },
    {
      key: "acme:#b:2.0",
      source: "acme",
      kind: "slack",
      channel: "#b",
      ts: "2.0",
      time: "",
      author: "Pat",
      text: "second",
    },
    {
      key: "acme:#c:3.0",
      source: "acme",
      kind: "slack",
      channel: "#c",
      ts: "3.0",
      time: "",
      author: "Kim",
      text: "third",
    },
  ];
  const first = {
    title: "",
    summary: "",
    items: [
      {
        ids: ["m1"],
        priority: "normal" as const,
        category: "request",
        reason: "",
        verify: ["thread"],
      },
      {
        ids: ["m2"],
        priority: "normal" as const,
        category: "request",
        reason: "",
        verify: ["thread"],
      },
      {
        ids: ["m3"],
        priority: "normal" as const,
        category: "request",
        reason: "",
        verify: ["thread"],
      },
    ],
  };

  let inFlight = 0;
  let maxInFlight = 0;
  const server: SlackServer = {
    users: new Map([["U2", { name: "Sam" }]]),
    channels: [
      { id: "CA", name: "#a" },
      { id: "CB", name: "#b" },
      { id: "CC", name: "#c" },
    ],
    me: { id: "U1", groups: new Set(), threads: new Set(), posts: new Map(), mine: [] },
    call: async (tool, args) => {
      if (tool !== "conversations_replies") return [];
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Resolve #c fastest, #a slowest, and fail #b to prove order stays [m1, m3].
      const ch = args.channel_id as string;
      await Bun.sleep(ch === "#a" ? 30 : ch === "#b" ? 10 : 5);
      inFlight--;
      if (ch === "#b") throw new Error("boom");
      const id = ch === "#a" ? "CA" : "CC";
      return [
        {
          Channel: id,
          MsgID: ch === "#a" ? "1.1" : "3.1",
          ThreadTs: ch === "#a" ? "1.0" : "3.0",
          Text: `reply ${ch}`,
          UserID: "U2",
        },
      ];
    },
    callText: async () => "",
    close: async () => {},
  };

  let seenContext: Context = [];
  const origError = console.error;
  console.error = () => {};
  try {
    await verify("/tmp", cfg, new Map([["acme", server]]), fresh, first, {
      sent: {},
      research: [],
      triage: async (_root, _cfg, _fresh, ctx) => {
        seenContext = ctx ?? [];
        return first;
      },
    });
  } finally {
    console.error = origError;
  }

  expect(maxInFlight).toBe(3);
  expect(seenContext.map((c) => [c.for, c.signal.key])).toEqual([
    ["m1", "acme:#a:1.1"],
    ["m3", "acme:#c:3.1"],
  ]);
});

test("mail look-up resolves only for configured apple mail sources", () => {
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { request: "x" },
    notify: {},
    sources: {
      mail: {
        personal: { client: "apple" },
        work: { client: "outlook" },
      },
    },
  });
  const fresh: Signal[] = [
    {
      key: "personal:<msg-1@example.com>",
      source: "personal",
      kind: "mail",
      channel: "Inbox",
      ts: "1",
      time: "",
      author: "Jane",
      text: "Quick question — Can you check?",
    },
    {
      key: "work:conv-2",
      source: "work",
      kind: "mail",
      channel: "Inbox",
      ts: "2",
      time: "",
      author: "Sam",
      text: "Update",
    },
  ];
  const first = {
    title: "",
    summary: "",
    items: [
      {
        ids: ["m1"],
        priority: "normal" as const,
        category: "request",
        reason: "",
        verify: ["mail"],
      },
      {
        ids: ["m2"],
        priority: "normal" as const,
        category: "request",
        reason: "",
        verify: ["mail"],
      },
    ],
  };

  expect(lookups(cfg, fresh, first, "normal").map(({ for: id, label }) => ({ id, label }))).toEqual(
    [{ id: "m1", label: "mail of m1" }],
  );
});
