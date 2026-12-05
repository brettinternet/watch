import { expect, test } from "bun:test";
import { Config } from "../config";
import { collectSlack, toSignals } from "./slack";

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
    version: 1,
    llm: {},
    categories: { fyi: "x" },
    notify: {},
    sources: {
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
    cfg.sources.slack.acme!,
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
