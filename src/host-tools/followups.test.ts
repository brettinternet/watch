import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../core/config";
import { openSpool } from "../core/spool";
import type { AppleRow } from "../core/types";
import {
  buildMailFollowupSweep,
  createFollowupSweeper,
  mailFollowupsConfigSchema,
} from "./followups";
import { epochMsToAppleNs } from "./imessage";
import "./registry";
import type { CommandRunner } from "./runner";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

test("buildMailFollowupSweep retains read-but-unreplied mail, resolves replied mail, and filters bulk", () => {
  const now = Date.parse("2026-11-25T18:00:00Z");
  const hour = 3_600_000;
  const followups = mailFollowupsConfigSchema.parse({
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

function writeChatDb(path: string, now: number): void {
  const db = new Database(path, { create: true });
  try {
    db.exec(`
      CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, style INTEGER);
      CREATE TABLE message (
        ROWID INTEGER PRIMARY KEY, handle_id INTEGER, is_from_me INTEGER, date INTEGER,
        is_read INTEGER, associated_message_type INTEGER, text TEXT, attributedBody BLOB
      );
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
      INSERT INTO handle (ROWID, id) VALUES (1, '+15551112222');
      INSERT INTO chat (ROWID, guid, display_name, style) VALUES (1, 'iMessage;-;+15551112222', '', 45);
      INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 1);
    `);
    db.query(
      "INSERT INTO message VALUES (1, 1, 0, ?1, 1, 0, 'Are we still on for Saturday?', NULL)",
    ).run(epochMsToAppleNs(now - 30 * 3_600_000));
  } finally {
    db.close();
  }
}

test("relay daemon sweeps push iMessage and Mail follow-ups through the spool and record denied grants", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-followups-"));
  cleanup.push(root);
  mkdirSync(join(root, ".state"));
  const now = Date.parse("2026-11-25T18:00:00Z");
  const chatDb = join(root, "chat.db");
  writeChatDb(chatDb, now);
  const token = "synthetic-relay-token-0123456789";

  const cfg = (dbPath: string) =>
    Config.parse({
      schema_version: 2,
      node: { id: "home-mac" },
      upstream: { mode: "push", inbox_url: "https://agent.example.test" },
      host_tools: {
        followups: {
          enabled: true,
          imessage: { personal: { db_path: dbPath, resolve_contacts: false } },
          mail: { personal: {} },
        },
      },
    });

  const mailRow: AppleRow = {
    id: "<ask@acme.com>",
    subject: "Contract redlines",
    sender: "Jane Doe <jane@acme.com>",
    date: new Date(now - 30 * 3_600_000).toISOString(),
    unread: false,
    replied: false,
  };
  const childOptions: string[] = [];
  const mailRunner = (result: { exitCode: number; stdout: string; stderr: string }) =>
    ({
      async exec(argv, options) {
        expect(argv.slice(0, 3)).toEqual(["/usr/bin/osascript", "-l", "JavaScript"]);
        expect(argv.at(-2)).toBe("--limit");
        childOptions.push(JSON.stringify(options));
        return result;
      },
    }) satisfies CommandRunner;
  const delivered: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    delivered.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  const spool = openSpool(join(root, ".state", "spool.sqlite"));
  try {
    const ok = createFollowupSweeper({
      root,
      cfg: cfg(chatDb),
      spool,
      env: { WATCH_RELAY_TOKEN: token },
      runner: mailRunner({ exitCode: 0, stdout: JSON.stringify([mailRow]), stderr: "" }),
      fetch: fetchImpl,
      now: () => now,
      onError: (msg) => {
        throw new Error(msg);
      },
    });
    await ok.sweepOnce();
    expect(spool.stats().pending).toBe(0);
    expect(delivered.map((e) => `${e.kind}:${e.anchor_key ?? e.source_kind}`).sort()).toEqual([
      "followup_candidate:imessage:personal:iMessage;-;+15551112222",
      "followup_candidate:mail:personal:<ask@acme.com>",
      "followup_sync:imessage",
      "followup_sync:mail",
    ]);
    expect(ok.grants().map((g) => `${g.sweep}:${g.grant}:${g.status}`)).toEqual([
      "imessage/personal:full_disk_access:granted",
      "mail/personal:mail_automation:granted",
    ]);
    expect(childOptions.join("")).not.toContain(token);

    // Without Full Disk Access chat.db is unreadable; without Automation osascript gets -1743.
    const errors: string[] = [];
    const denied = createFollowupSweeper({
      root,
      cfg: cfg(join(root, "missing", "chat.db")),
      spool,
      env: { WATCH_RELAY_TOKEN: token },
      runner: mailRunner({
        exitCode: 1,
        stdout: "",
        stderr: "execution error: Not authorized to send Apple events to Mail. (-1743)",
      }),
      fetch: fetchImpl,
      now: () => now,
      onError: (msg) => errors.push(msg),
    });
    await denied.sweepOnce();
    expect(denied.grants().map((g) => `${g.sweep}:${g.grant}:${g.status}`)).toEqual([
      "imessage/personal:full_disk_access:denied",
      "mail/personal:mail_automation:denied",
    ]);
    expect(errors).toHaveLength(2);
  } finally {
    spool.close();
  }
});
