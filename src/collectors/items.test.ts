import { expect, test } from "bun:test";
import { Config } from "../core/config";
import "./registry";
import { floorOf, record, repeat, retentionFrom, toItems } from "./items";
import type { Triage } from "../triage/llm";
import type { Signal } from "./signal";

const sig = (channel: string, author: string, text: string, email?: string): Signal => ({
  key: `acme:${channel}:${text}`,
  source: "acme",
  kind: "slack",
  channel,
  ts: "1700000000.000100",
  time: "",
  author,
  text,
  ...(email ? { email } : {}),
});

test("VIPs and priority channels match regardless of case or #", () => {
  const cfg = Config.parse({
    schema_version: 2,
    collectors: { slack: { acme: { priority_channels: { "#ops": "low" } } } },
    standalone_triage: {
      categories: { fyi: "x" },
      vips: { "Sam@Acme.com": "high", "pat@acme.com": null },
    },
  });
  const me = { to: "me" };
  expect(floorOf(cfg, { ...sig("#ops", "Sam", "hi", "sam@ACME.com"), ...me })).toBe("high");
  expect(floorOf(cfg, sig("#ops", "Ana", "hi"))).toBe("low");
  expect(floorOf(cfg, { ...sig("#dev", "Pat", "hi", "pat@acme.com"), ...me })).toBe("normal");
  expect(floorOf(cfg, { ...sig("#dev", "Ana", "hi", "ana@acme.com"), ...me })).toBeUndefined();
});

test("a VIP's floor skips Slack messages not addressed to me", () => {
  const cfg = Config.parse({
    schema_version: 2,
    collectors: { slack: { acme: { priority_channels: { ops: "low" } } } },
    standalone_triage: {
      categories: { fyi: "x" },
      vips: { "sam@acme.com": "high" },
    },
  });
  const sam = (channel: string, to?: string) => ({
    ...sig(channel, "Sam", "thanks!", "sam@acme.com"),
    ...(to ? { to } : {}),
  });
  expect(floorOf(cfg, sam("#dev"))).toBeUndefined();
  expect(floorOf(cfg, sam("#dev", "others"))).toBeUndefined();
  expect(floorOf(cfg, sam("#ops"))).toBe("low");
  expect(floorOf(cfg, sam("#dev", "after_me"))).toBe("high");
  expect(floorOf(cfg, { ...sam("PR #1"), kind: "github" })).toBe("high");
});

test("a VIP message the LLM rates none or skips still notifies and is summarized", () => {
  const signals = [
    { ...sig("#dev", "Ana", "PR ready"), floor: undefined },
    { ...sig("#random", "Sam", "lunch?", "sam@acme.com"), floor: "high" as const },
    { ...sig("#ops", "Sam", "call me now", "sam@acme.com"), floor: "high" as const },
  ];
  const t: Triage = {
    title: "Ana's PR",
    summary: "Ana · #dev: PR ready → review",
    items: [
      { ids: ["m1"], priority: "normal", category: "review", reason: "Review PR" },
      { ids: ["m2"], priority: "none", category: "fyi", reason: "Lunch chatter" },
    ],
  };
  const { title, summary, items } = toItems(t, signals);
  expect(items.map((i) => [i.priority, i.signals.map((s) => s.channel)])).toEqual([
    ["normal", ["#dev"]],
    ["high", ["#random"]], // rated none, raised
    ["high", ["#ops"]], // skipped by the LLM
  ]);
  expect(title).toBe("Sam · #random: Lunch chatter");
  expect(summary).toBe(
    "• Sam · #random: Lunch chatter\n• Sam · #ops: call me now\n• Ana · #dev: PR ready → review",
  );
});

test("floored items the LLM already summarized keep its title and summary", () => {
  const signals = [{ ...sig("#ops", "Sam", "deploy?"), floor: "normal" as const }];
  const t: Triage = {
    title: "Sam asks about deploy",
    summary: "Sam · #ops: deploy? → reply",
    items: [{ ids: ["m1"], priority: "low", category: "fyi", reason: "Deploy question" }],
  };
  expect(toItems(t, signals)).toEqual({
    title: t.title,
    summary: t.summary,
    items: [{ priority: "normal", category: "fyi", reason: "Deploy question", signals }],
  });
});

test("floored signals skipped by the LLM get a valid category and replace placeholder summaries", () => {
  const categories = ["incident", "request", "fyi"];
  const signals = [
    { ...sig("#dev", "Sam", "can you approve?", "sam@acme.com"), to: "me", floor: "high" as const },
    { ...sig("#ops", "Ana", "deploy started"), floor: "low" as const },
  ];
  const skippedAll: Triage = {
    title: "All clear",
    summary: "Nothing needs attention.",
    items: [],
  };
  const out = toItems(skippedAll, signals, categories);
  expect(out.items.map((i) => [i.priority, i.category])).toEqual([
    ["high", "request"],
    ["low", "fyi"],
  ]);
  expect(out.title).toBe("Sam · #dev: can you approve?");
  expect(out.summary).toBe("• Sam · #dev: can you approve?\n• Ana · #ops: deploy started");

  // Also replaces the placeholder when the LLM only returned priority=none items.
  const allNone: Triage = {
    title: "All clear",
    summary: "Nothing needs attention.",
    items: [{ ids: ["m2"], priority: "none", category: "fyi", reason: "Deploy chatter" }],
  };
  const outNone = toItems(allNone, signals, categories);
  expect(outNone.summary).toBe("• Sam · #dev: can you approve?\n• Ana · #ops: Deploy chatter");

  // Falls back to the first configured category when neither request nor fyi exists.
  const custom = toItems(skippedAll, [signals[0]!], ["alert"]);
  expect(custom.items[0]!.category).toBe("alert");
});

test("a status update re-notifies only when its priority rises", () => {
  const s = { ...sig("GitHub Status", "GitHub", "Incident with Actions"), kind: "feed" };
  const at = (priority: "low" | "normal" | "high") => ({
    priority,
    category: "",
    reason: "",
    signals: [s],
  });
  const day = 86_400_000;
  let sent = record({}, [at("normal")], day, 0);
  expect(repeat(sent, at("normal"))).toBe(true);
  expect(repeat(sent, at("high"))).toBe(false);
  sent = record(sent, [at("high")], 2 * day, 0);
  sent = record(sent, [at("low")], 3 * day, 0);
  expect(repeat(sent, at("high"))).toBe(true);
  expect(repeat(record(sent, [], 5 * day, 4 * day), at("low"))).toBe(false);
});

test("after-hours notifications retain entries back to last-work-run across weekends and vacations", () => {
  const hour = 3_600_000;
  const maxAge = 24 * hour;
  const urgent = (id: string) => ({
    priority: "high" as const,
    category: "incident",
    reason: id,
    signals: [sig("#ops", "Pager", id)],
  });

  const friWork = Date.parse("2026-05-01T17:50:00Z");
  const satAlert = Date.parse("2026-05-02T10:00:00Z");
  const sunAlert = Date.parse("2026-05-03T11:00:00Z"); // >24h after satAlert
  const wedAlert = Date.parse("2026-05-06T14:00:00Z"); // multi-day work_hours.off vacation
  const thuWork = Date.parse("2026-05-07T08:00:00Z");

  const itemA = urgent("alert-a");
  const itemB = urgent("alert-b");
  const itemC = urgent("alert-c");

  // Saturday after-hours notification records item A.
  let sent = record({}, [itemA], satAlert, retentionFrom(satAlert - maxAge, friWork));
  // Sunday after-hours (>24h later) notifies item B; item A must not be pruned.
  sent = record(sent, [itemB], sunAlert, retentionFrom(sunAlert - maxAge, friWork));
  expect(repeat(sent, itemA)).toBe(true);
  expect(repeat(sent, itemB)).toBe(true);

  // Days later during a multi-day vacation, item C notifies; A and B stay retained.
  sent = record(sent, [itemC], wedAlert, retentionFrom(wedAlert - maxAge, friWork));
  expect(repeat(sent, itemA)).toBe(true);
  expect(repeat(sent, itemB)).toBe(true);
  expect(repeat(sent, itemC)).toBe(true);

  // Once work hours resume and advance last-work-run, entries older than maxAge + last-work-run prune.
  const friNext = thuWork + 30 * hour;
  sent = record(sent, [], friNext, retentionFrom(friNext - maxAge, thuWork));
  expect(repeat(sent, itemA)).toBe(false);
  expect(repeat(sent, itemC)).toBe(false);
});

test("retentionFrom also respects scheduled source windows older than from and last-work-run", () => {
  const day = 86_400_000;
  const from = 10 * day;
  const lastWork = 10 * day + 3_600_000;
  const weeklySource = 4 * day;

  expect(retentionFrom(from, lastWork, [weeklySource, undefined, Number.NaN])).toBe(weeklySource);
  expect(retentionFrom(from, undefined, [])).toBe(from);
});
