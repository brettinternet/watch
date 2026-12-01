import { expect, test } from "bun:test";
import {
  type AppleRow,
  appleToSignals,
  type OutlookRow,
  parseOutlookTime,
  parseSender,
  rowsToSignals,
} from "./mail";

test("parseSender splits a name and address for VIP matching", () => {
  expect(parseSender('"Doe, Jane" <Jane.Doe@acme.com>')).toEqual({
    name: "Doe, Jane",
    email: "jane.doe@acme.com",
  });
  expect(parseSender("bot@ci.example.com")).toEqual({
    name: "bot@ci.example.com",
    email: "bot@ci.example.com",
  });
  expect(parseSender("Mailer Daemon")).toEqual({ name: "Mailer Daemon" });
});

test("appleToSignals keeps the address as email and drops undated rows", () => {
  const rows: AppleRow[] = [
    {
      id: "<a@acme.com>",
      subject: "Can you review?",
      sender: "Jane <jane@acme.com>",
      date: "2026-11-23T15:00:00.000Z",
      unread: true,
    },
    { id: "<b>", subject: "x", sender: "y", date: "not-a-date", unread: true },
  ];
  expect(appleToSignals("work", rows)).toEqual([
    {
      key: "work:<a@acme.com>",
      source: "work",
      kind: "mail",
      channel: "Inbox",
      ts: "1795446000.000",
      time: "2026-11-23T15:00:00.000Z",
      author: "Jane",
      email: "jane@acme.com",
      text: "Can you review?",
    },
  ]);
});

test("parseOutlookTime resolves clock, weekday, and absolute labels", () => {
  const now = Date.parse("2026-11-25T20:00:00Z"); // a Wednesday
  expect(new Date(parseOutlookTime("9:30 AM", now)!).getHours()).toBe(9);
  // Most recent Monday before the Wednesday.
  const mon = new Date(parseOutlookTime("Mon 2:15 PM", now)!);
  expect(mon.getDay()).toBe(1);
  expect(mon.getDate()).toBe(new Date(now).getDate() - 2);
  expect(parseOutlookTime("11/20/2026", now)).toBe(Date.parse("11/20/2026"));
  expect(parseOutlookTime("whenever", now)).toBeUndefined();
});

test("rowsToSignals keys by a stable id and falls back to now for unparseable times", () => {
  const now = Date.parse("2026-11-25T20:00:00Z");
  const rows: OutlookRow[] = [
    {
      id: "conv-1",
      sender: "Jane Doe",
      text: "Jane Doe Project update Please take a look 9:30 AM",
      timeText: "9:30 AM",
      unread: true,
    },
    { id: "", sender: "Bulk", text: "Weekly digest", timeText: "", unread: true },
    { id: "x", sender: "", text: "", timeText: "", unread: false }, // empty text dropped
  ];
  const signals = rowsToSignals("work", rows, now);
  expect(signals.map((s) => s.key)).toEqual(["work:conv-1", "work:Bulk\0Weekly digest"]);
  expect(signals[0]!.stream).toBe("conv-1");
  expect(new Date(signals[0]!.time).getHours()).toBe(9);
  expect(signals[1]!.ts).toBe((now / 1000).toFixed(3));
});
