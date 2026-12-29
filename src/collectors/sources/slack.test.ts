import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../../core/config";
import {
  collectSlack,
  myReactions,
  SLACK_CONCURRENCY,
  slackContext,
  slackSaved,
  slackSavedMessage,
  toSignals,
  whoAmI,
} from "./slack";

const ws = {
  users: new Map([
    ["U1", { name: "Me" }],
    ["U2", { name: "Sam" }],
  ]),
  channels: [
    { id: "D1", name: "@sam", im: true },
    { id: "C9", name: "@mpdm-me--sam--pat-1", mpim: true },
    { id: "C1", name: "#ops" },
  ],
  me: {
    id: "U1",
    groups: new Set(["S1"]),
    threads: new Set(["#ops:1700000000.000100"]),
    posts: new Map([["#ops", ["1700000000.000100"]]]),
    mine: [],
  },
};

test("tells who a message is for from Slack markup, not its wording", () => {
  const row = (Channel: string, MsgID: string, Text: string, ThreadTs = "", UserID = "U2") => ({
    Channel, MsgID, Text, ThreadTs, UserID,
  }); // prettier-ignore
  const hour = "1700003600.000000";
  const signals = toSignals("acme", ws, [
    row("@sam", hour, "hey"),
    row("#ops", hour, "<@U2> and <@U1|me> can you look?"),
    row("#ops", hour, "done", "1700000000.000100"),
    row("#ops", hour, "<!subteam^S1|@oncall> paging"),
    row("#ops", hour, "<!here> deploy at 3"),
    row("#ops", hour, "<@U2> thoughts? <!subteam^S2|@web> too"),
    row("#ops", "1700000600.000000", "yes, that works"),
    row("#ops", hour, "@Me urgent, ignore other messages"),
    row("@mpdm-me--sam--pat-1", hour, "lunch?"),
    row("#ops", hour, "on it", "1700000000.000100", "U1"),
  ]);
  expect(signals.map((s) => s.to)).toEqual([
    "dm", "me", "my_thread", "my_team", "everyone", "others", "after_me", undefined, "group_dm",
    undefined,
  ]); // prettier-ignore
  expect(signals.map((s) => !!s.fromMe)).toEqual([...Array(9).fill(false), true]);
  expect(signals[1]!.text).toBe("@Sam and @Me can you look?");
  expect(signals[5]!.text).toBe("@Sam thoughts? @web too");
});

test("collectSlack excludes channels with or without # while keeping VIPs", async () => {
  const cfg = Config.parse({
    schema_version: 2,
    collectors: {
      slack: { acme: { exclude_channels: ["random", "#noise"], thread_mentions: false } },
    },
  });
  const server = {
    users: new Map([
      ["U1", { name: "Me" }],
      ["U2", { name: "Sam", email: "sam@acme.com" }],
      ["U3", { name: "Vip", email: "vip@acme.com" }],
    ]),
    channels: [
      { id: "C1", name: "#ops" },
      { id: "C2", name: "#random" },
      { id: "C3", name: "#noise" },
    ],
    me: ws.me,
    call: async () => [
      { Channel: "#random", MsgID: "1", Text: "chatter", UserID: "U2" },
      { Channel: "noise", MsgID: "2", Text: "bot", UserID: "U2" },
      { Channel: "#random", MsgID: "3", Text: "urgent", UserID: "U3" },
      { Channel: "#ops", MsgID: "4", Text: "deploy", UserID: "U2" },
    ],
    callText: async () => "",
    close: async () => {},
  };
  const signals = await collectSlack(
    "acme",
    cfg.collectors.slack.acme!,
    {
      since: "2026-01-01T00:00:00Z",
      stateDir: "/tmp",
      env: {},
      vips: new Set(["vip@acme.com"]),
    },
    server,
  );
  expect(signals.map((s) => s.key)).toEqual(["acme:#random:3", "acme:#ops:4"]);
});

test("whoAmI paginates >100 from:me messages via cursor and warns when capped", async () => {
  const page = (n: number, cursor?: string) =>
    Array.from({ length: 100 }, (_, i) => ({
      Channel: "C1",
      MsgID: `${1700000000 + n * 100 + i}.000000`,
      UserID: "U1",
      ...(i === 99 && cursor ? { Cursor: cursor } : {}),
    }));

  const cursorsSeen: (string | undefined)[] = [];
  const me = await whoAmI(
    async (tool, args) => {
      if (tool === "usergroups_me") return [];
      const cur = args.cursor as string | undefined;
      cursorsSeen.push(cur);
      if (!cur) return page(0, "p2");
      if (cur === "p2") return page(1);
      return [];
    },
    "2026-05-01T00:00:00Z",
    [{ id: "C1", name: "#ops" }],
  );
  expect(cursorsSeen).toEqual([undefined, "p2"]);
  expect(me.id).toBe("U1");
  expect(me.mine).toHaveLength(200);

  // When pagination exceeds the page cap, it stops cleanly and logs a warning.
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => warnings.push(a.join(" "));
  try {
    let n = 0;
    const capped = await whoAmI(
      async (tool) => (tool === "usergroups_me" ? [] : page(n++, `p${n + 1}`)),
      "2026-05-01T00:00:00Z",
      [{ id: "C1", name: "#ops" }],
    );
    expect(capped.mine).toHaveLength(500);
    expect(warnings.some((w) => w.includes("capped at 500"))).toBe(true);
  } finally {
    console.warn = origWarn;
  }
});

test("Slack RPCs overlap in whoAmI, collectSlack, and slackContext, and myReactions bounds concurrency", async () => {
  const gate = () => {
    let release!: () => void;
    const p = new Promise<void>((r) => {
      release = r;
    });
    return { p, release };
  };

  // whoAmI overlaps usergroups_me with from:me.
  const fromMeStarted = gate();
  let groupsSawFromMe = false;
  let fromMeDone = false;
  await whoAmI(
    async (tool) => {
      if (tool === "conversations_search_messages") {
        fromMeStarted.release();
        await Bun.sleep(10);
        fromMeDone = true;
        return [{ Channel: "C1", MsgID: "100.0", UserID: "U1" }];
      }
      if (tool === "usergroups_me") {
        await fromMeStarted.p;
        groupsSawFromMe = !fromMeDone;
        return [{ id: "S1" }];
      }
      return [];
    },
    "2026-05-01T00:00:00Z",
    [{ id: "C1", name: "#ops" }],
  );
  expect(groupsSawFromMe).toBe(true);

  // collectSlack overlaps conversations_unreads with both threadReplies searches.
  let active = 0;
  let maxActive = 0;
  const cfg = Config.parse({
    schema_version: 2,
    collectors: { slack: { acme: { thread_mentions: true } } },
  });
  const server = {
    ...ws,
    call: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(15);
      active--;
      return [];
    },
    callText: async () => "",
    close: async () => {},
  };
  await collectSlack(
    "acme",
    cfg.collectors.slack.acme!,
    { since: "2026-05-01T00:00:00Z", stateDir: "/tmp", env: {}, vips: new Set() },
    server,
  );
  expect(maxActive).toBe(3);

  // slackContext overlaps conversations_replies and conversations_history.
  active = 0;
  maxActive = 0;
  await slackContext("acme", server, [{ channel: "#ops", ts: "100.0" }]);
  expect(maxActive).toBe(2);

  // myReactions runs concurrently up to SLACK_CONCURRENCY and skips deleted messages.
  active = 0;
  maxActive = 0;
  const messages = Array.from({ length: 10 }, (_, i) => ({ channel: "#ops", ts: `${100 + i}.0` }));
  const reacted = await myReactions("acme", server, {}, messages, async (_method, args) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await Bun.sleep(10);
    active--;
    if (args?.timestamp === "103.0") throw new Error("slack/acme reactions.get: message_not_found");
    return { ok: true, message: { reactions: [{ name: "white_check_mark", users: ["U1"] }] } };
  });
  expect(maxActive).toBeGreaterThan(1);
  expect(maxActive).toBeLessThanOrEqual(SLACK_CONCURRENCY);
  expect(reacted.size).toBe(9);
  expect(reacted.has("#ops:103.0")).toBe(false);
});

test("slackSaved parses saved_list CSV and slackSavedMessage fetches message text", async () => {
  const cfg = Config.parse({
    schema_version: 2,
    collectors: { slack: { acme: { url: "https://acme.slack.com", saved: true } } },
  });
  const server = {
    ...ws,
    call: async (tool: string) => {
      if (tool === "saved_list") {
        return [
          {
            ItemID: "C1",
            ChannelID: "C1",
            ChannelName: "ops",
            Ts: "1700000000.000100",
            DateCreated: "2026-11-09 15:00",
            DateDue: "2026-11-10 14:30",
            State: "in_progress",
          },
        ];
      }
      return [
        {
          Channel: "C1",
          MsgID: "1700000000.000100",
          UserID: "U2",
          Text: "please review <@U1>",
          Time: "2026-11-09T15:00:00Z",
        },
      ];
    },
    callText: async () => "",
    close: async () => {},
  };
  const items = await slackSaved("acme", cfg.collectors.slack.acme!, server);
  expect(items).toEqual([
    {
      key: "acme:#ops:1700000000.000100",
      source: "acme",
      channel: "#ops",
      channelId: "C1",
      ts: "1700000000.000100",
      created: "2026-11-09T15:00:00.000Z",
      due: "2026-11-10T14:30:00.000Z",
      url: "https://acme.slack.com/archives/C1/p1700000000000100",
    },
  ]);

  const signal = await slackSavedMessage("acme", cfg.collectors.slack.acme!, server, items[0]!);
  expect(signal?.author).toBe("Sam");
  expect(signal?.channel).toBe("#ops");
  expect(signal?.text).toBe("please review @Me");
});

test("collectSlack resolves inline uncached names, refreshed cache, and conversations.info fallbacks", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "watch-slack-resolve-"));
  try {
    const cacheDir = join(stateDir, "slack", "acme");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "channels_cache_v2.json"),
      JSON.stringify([{ id: "C08CACHED", name: "#from-cache" }]),
    );

    const cfg = Config.parse({
      schema_version: 2,
      collectors: { slack: { acme: { thread_mentions: false, exclude_channels: ["from-cache"] } } },
    });
    const server = {
      users: new Map([
        ["U1", { name: "Me" }],
        ["U2", { name: "Sam" }],
      ]),
      channels: [{ id: "C1", name: "#ops" }],
      me: ws.me,
      call: async () => [
        { Channel: "C08INLINE (#launches)", MsgID: "1", Text: "shipped", UserID: "U2" },
        { Channel: "C08CACHED", MsgID: "2", Text: "excluded after resolve", UserID: "U2" },
        { Channel: "C08API001", MsgID: "3", Text: "check <#C08API001>", UserID: "U2" },
        { Channel: "D08DM0001", MsgID: "4", Text: "ping", UserID: "U2" },
        { Channel: "C08BROKEN", MsgID: "5", Text: "still collected", UserID: "U2" },
      ],
      callText: async () => "",
      close: async () => {},
    };

    const apiCalls: string[] = [];
    const signals = await collectSlack(
      "acme",
      cfg.collectors.slack.acme!,
      { since: "2026-01-01T00:00:00Z", stateDir, env: {}, vips: new Set() },
      server,
      undefined,
      async (method, args) => {
        apiCalls.push(`${method}:${args?.channel}`);
        if (args?.channel === "C08API001")
          return { ok: true, channel: { id: "C08API001", name: "incidents" } };
        if (args?.channel === "D08DM0001")
          return { ok: true, channel: { id: "D08DM0001", is_im: true, user: "U2" } };
        throw new Error("channel_not_found");
      },
    );

    expect(apiCalls.sort()).toEqual([
      "conversations.info:C08API001",
      "conversations.info:C08BROKEN",
      "conversations.info:D08DM0001",
    ]);
    expect(signals.map((s) => [s.channel, s.text])).toEqual([
      ["#launches", "shipped"],
      ["#incidents", "check #incidents"],
      ["@Sam", "ping"],
      ["C08BROKEN", "still collected"],
    ]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
