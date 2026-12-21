import { expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, type CollectCtx, prune, unseen } from "../signal";
import {
  type AppleBodyRow,
  type AppleRow,
  appleBodyToSignal,
  appleToSignals,
  buildMailFollowupSweep,
  collectMail,
  isOutlookTab,
  mailFollowupsConfigSchema,
  type OutlookRow,
  parseOutlookTime,
  parseSender,
  rowsToSignals,
  type SeenTimes,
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

test("appleToSignals appends non-empty snippets and ignores blank ones", () => {
  const rows: AppleRow[] = [
    {
      id: "<1@acme.com>",
      subject: "Quick question",
      sender: "Jane <jane@acme.com>",
      date: "2026-11-23T15:00:00.000Z",
      unread: true,
      snippet: "Could you sign off\n  before 3pm?",
    },
    {
      id: "<2@acme.com>",
      subject: "FYI",
      sender: "Sam <sam@acme.com>",
      date: "2026-11-23T15:05:00.000Z",
      unread: true,
      snippet: "   \n\t ",
    },
    {
      id: "<3@acme.com>",
      subject: "",
      sender: "pat@acme.com",
      date: "2026-11-23T15:10:00.000Z",
      unread: true,
      snippet: "Attached the updated deck.",
    },
  ];
  expect(appleToSignals("work", rows).map((s) => s.text)).toEqual([
    "Quick question — Could you sign off before 3pm?",
    "FYI",
    "(no subject) — Attached the updated deck.",
  ]);
});

test("appleBodyToSignal uses a distinct key for verify context and skips empty bodies", () => {
  const row: AppleBodyRow = {
    id: "<1@acme.com>",
    subject: "Quick question",
    sender: "Jane <jane@acme.com>",
    date: "2026-11-23T15:00:00.000Z",
    unread: true,
    body: "Full body\nwith details.",
  };
  expect(appleBodyToSignal("work", row)).toEqual([
    {
      key: "work:<1@acme.com>:body",
      source: "work",
      kind: "mail",
      channel: "Inbox",
      ts: "1795446000.000",
      time: "2026-11-23T15:00:00.000Z",
      author: "Jane",
      email: "jane@acme.com",
      text: "Quick question — Full body with details.",
    },
  ]);
  expect(appleBodyToSignal("work", null)).toEqual([]);
  expect(appleBodyToSignal("work", { ...row, body: "   " })).toEqual([]);
  expect(appleBodyToSignal("work", { ...row, date: "invalid" })).toEqual([]);
});

test("isOutlookTab matches the configured URL and the migrated cloud.microsoft host", () => {
  const cfg = "https://outlook.office.com/mail/";
  expect(isOutlookTab("https://outlook.office.com/mail/0/inbox", cfg)).toBe(true);
  // Signed-in tabs now redirect here; must match even though the prefix differs.
  expect(isOutlookTab("https://outlook.cloud.microsoft/mail/", cfg)).toBe(true);
  expect(isOutlookTab("https://outlook.office365.com/mail/0", cfg)).toBe(true);
  expect(isOutlookTab("https://login.microsoftonline.com/", cfg)).toBe(false);
  expect(isOutlookTab("https://outlook.cloud.microsoft/calendar/", cfg)).toBe(false);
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

test("parseOutlookTime rolls future clock-only labels back one day across midnight", () => {
  const afterMidnight = new Date(2026, 10, 25, 0, 15, 0, 0).getTime();
  const yesterday = new Date(parseOutlookTime("3:45 PM", afterMidnight)!);
  expect(yesterday.getFullYear()).toBe(2026);
  expect(yesterday.getMonth()).toBe(10);
  expect(yesterday.getDate()).toBe(24);
  expect(yesterday.getHours()).toBe(15);
  expect(yesterday.getMinutes()).toBe(45);

  // Within the 5-minute clock-skew allowance stays on the current day.
  const slightSkew = new Date(parseOutlookTime("12:18 AM", afterMidnight)!);
  expect(slightSkew.getDate()).toBe(25);
  expect(slightSkew.getHours()).toBe(0);
  expect(slightSkew.getMinutes()).toBe(18);
});

test("parseOutlookTime rolls a future weekday label back one week", () => {
  const mondayMorning = new Date(2026, 10, 23, 8, 0, 0, 0).getTime();
  const resolved = new Date(parseOutlookTime("Mon 9:30 AM", mondayMorning)!);
  expect(resolved.getFullYear()).toBe(2026);
  expect(resolved.getMonth()).toBe(10);
  expect(resolved.getDate()).toBe(16);
  expect(resolved.getHours()).toBe(9);
  expect(resolved.getMinutes()).toBe(30);
});

test("rowsToSignals keeps unparseable Outlook times stable so repeats do not re-triage", () => {
  const rows: OutlookRow[] = [
    { id: "conv-undated", sender: "Bulk", text: "Weekly digest", timeText: "", unread: true },
  ];
  const seen: SeenTimes = {};
  const t0 = Date.parse("2026-11-25T10:00:00Z");
  const minTs0 = String(Math.floor((t0 - 24 * 3600_000) / 1000));

  const first = rowsToSignals("work", rows, t0, seen);
  expect(unseen(first, {}, minTs0)).toHaveLength(1);
  let cursors = advance({}, first);

  // 15 minutes later: timestamp stays pinned to t0, so cursor suppresses re-triage.
  const t1 = t0 + 15 * 60_000;
  const minTs1 = String(Math.floor((t1 - 24 * 3600_000) / 1000));
  const second = rowsToSignals("work", rows, t1, seen);
  expect(second[0]!.ts).toBe(first[0]!.ts);
  expect(unseen(second, cursors, minTs1)).toEqual([]);

  // 25 hours later: even after cursor pruning drops t0, minTs still skips the pinned signal.
  const t2 = t0 + 25 * 3600_000;
  const minTs2 = String(Math.floor((t2 - 24 * 3600_000) / 1000));
  cursors = prune(cursors, minTs2);
  const third = rowsToSignals("work", rows, t2, seen);
  expect(third[0]!.ts).toBe(first[0]!.ts);
  expect(unseen(third, cursors, minTs2)).toEqual([]);
});

test("collectMail warns without failing when Chrome DevTools or the Outlook tab is unavailable", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "watch-mail-"));
  const ctx: CollectCtx = {
    stateDir,
    env: {},
    since: new Date(Date.now() - 3600_000).toISOString(),
    vips: new Set(),
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json([{ type: "page", url: "https://login.microsoftonline.com/" }]),
  });
  try {
    const source = {
      client: "outlook" as const,
      url: "https://outlook.cloud.microsoft/mail/",
      cdp: `http://127.0.0.1:${server.port}`,
      max_messages: 50,
      unread_only: true,
    };
    expect(await collectMail("work", source, ctx)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("mail/work:");

    server.stop(true);
    warn.mockClear();
    expect(await collectMail("work", source, ctx)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("mail/work:");
  } finally {
    server.stop(true);
    warn.mockRestore();
  }
});

test("buildMailFollowupSweep retains read-but-unreplied mail, resolves replied mail, and filters bulk", () => {
  const now = Date.parse("2026-11-25T18:00:00Z");
  const hour = 3_600_000;
  const followups = mailFollowupsConfigSchema.parse({
    enabled: true,
    min_age_hours: 24,
    max_age_days: 7,
    include_flagged: true,
    flagged_min_age_hours: 12,
    ignore_bulk: true,
    max_messages: 50,
  });

  const rows: AppleRow[] = [
    // Read 30h ago, NOT replied -> should still become a follow-up candidate!
    {
      id: "<read-unreplied@acme.com>",
      subject: "Contract redlines",
      sender: "Jane Doe <jane@acme.com>",
      date: new Date(now - 30 * hour).toISOString(),
      unread: false,
      replied: false,
      flagged: false,
      bulk: false,
      snippet: "Could you review section 4 by Friday?",
    },
    // Replied -> resolvedAnchor, not active
    {
      id: "<replied@acme.com>",
      subject: "Lunch?",
      sender: "Sam <sam@acme.com>",
      date: new Date(now - 40 * hour).toISOString(),
      unread: false,
      replied: true,
      flagged: false,
      bulk: false,
      snippet: "Want to grab tacos?",
    },
    // Bulk newsletter -> dropped
    {
      id: "<newsletter@example.com>",
      subject: "Weekly digest",
      sender: "Newsletter <newsletter@example.com>",
      date: new Date(now - 36 * hour).toISOString(),
      unread: true,
      replied: false,
      flagged: false,
      bulk: true,
      snippet: "Top 10 links",
    },
    // Flagged bulk item aged 14h -> kept because flagged bypasses bulk & uses 12h threshold
    {
      id: "<flagged-receipt@example.com>",
      subject: "Action required: invoice",
      sender: "Billing <billing@example.com>",
      date: new Date(now - 14 * hour).toISOString(),
      unread: false,
      replied: false,
      flagged: true,
      bulk: true,
      snippet: "Please confirm wire details",
    },
    // Fresh non-flagged human email aged 3h -> activeAnchor, not yet candidate
    {
      id: "<fresh@acme.com>",
      subject: "Quick question",
      sender: "Pat <pat@acme.com>",
      date: new Date(now - 3 * hour).toISOString(),
      unread: true,
      replied: false,
      flagged: false,
      bulk: false,
    },
  ];

  const sweep = buildMailFollowupSweep({ name: "personal", rows, followups, now });
  expect(sweep.complete).toBe(true);
  expect(sweep.candidates.map((c) => c.anchorKey)).toEqual([
    "mail:personal:<flagged-receipt@example.com>",
    "mail:personal:<read-unreplied@acme.com>",
  ]);
  expect(sweep.activeAnchors).toEqual([
    "mail:personal:<flagged-receipt@example.com>",
    "mail:personal:<fresh@acme.com>",
    "mail:personal:<read-unreplied@acme.com>",
  ]);
  expect(sweep.resolvedAnchors).toEqual([
    { anchorKey: "mail:personal:<replied@acme.com>", reason: "replied in Mail" },
  ]);
});
