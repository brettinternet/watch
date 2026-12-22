import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChatDbRow,
  decodeAttributedBody,
  epochMsToAppleNs,
  evaluateIMessageThreads,
  imessageCollector,
  imessageConfigSchema,
  isAutomatedHandle,
  isOtpLikeText,
  readChatDbRows,
} from "./imessage";
import { isOsPermissionError, OsPermissionError } from "../contract";

/** Builds a realistic Apple NSAttributedString typedstream blob for tests. */
function makeTypedStreamBlob(text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const header = Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from("streamtyped"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString"),
    Buffer.from([0x00, 0x84, 0x84, 0x08]),
    Buffer.from("NSObject"),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSString"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
  ]);
  const lenPrefix =
    bytes.length < 0x80
      ? Buffer.from([bytes.length])
      : Buffer.concat([Buffer.from([0x81]), Buffer.from([bytes.length & 0xff, bytes.length >> 8])]);
  const trailer = Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x86]);
  return Buffer.concat([header, lenPrefix, bytes, trailer]);
}

test("decodeAttributedBody decodes short and multi-byte NSString typedstream blobs", () => {
  expect(decodeAttributedBody(makeTypedStreamBlob("Can we move dinner to 7?"))).toBe(
    "Can we move dinner to 7?",
  );

  const longText = "A".repeat(220) + " — let me know by Friday!";
  expect(decodeAttributedBody(makeTypedStreamBlob(longText))).toBe(longText);

  // Attachment-only placeholder (U+FFFC) returns null.
  expect(decodeAttributedBody(makeTypedStreamBlob("\uFFFC"))).toBeNull();
  expect(decodeAttributedBody(null)).toBeNull();
  expect(decodeAttributedBody(Buffer.from("not a typedstream"))).toBeNull();
});

test("isAutomatedHandle and isOtpLikeText filter shortcodes and 2FA prompts", () => {
  expect(isAutomatedHandle("729725")).toBe(true);
  expect(isAutomatedHandle("22000")).toBe(true);
  expect(isAutomatedHandle("BANKALERT")).toBe(true);
  expect(isAutomatedHandle("noreply@example.com")).toBe(true);
  expect(isAutomatedHandle("+15551234567")).toBe(false);
  expect(isAutomatedHandle("alex@example.com")).toBe(false);

  expect(isOtpLikeText("Your verification code is 482910.")).toBe(true);
  expect(isOtpLikeText("G-123456 is your Google code")).toBe(true);
  expect(isOtpLikeText("Can you pick up milk on the way home?")).toBe(false);
});

test("evaluateIMessageThreads age-gates unanswered threads and detects reply/tapback resolution", () => {
  const now = Date.parse("2026-11-25T18:00:00Z");
  const hour = 3_600_000;
  const config = imessageConfigSchema.parse({
    min_age_hours: 24,
    max_age_days: 7,
    include_groups: false,
    allowed_groups: ["Family"],
    ignore_shortcodes: true,
    tapback_resolves: true,
  });
  const contacts = new Map<string, string>([
    ["5551112222", "Alex"],
    ["5553334444", "Sam"],
    ["5555556666", "Pat"],
    ["5557778888", "Jordan"],
  ]);

  const rows: ChatDbRow[] = [
    // 1. Stale 1:1 unanswered (> 24h) -> candidate + active
    {
      chatGuid: "iMessage;-;+15551112222",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 10,
      handle: "+15551112222",
      isFromMe: false,
      dateMs: now - 30 * hour,
      isRead: true,
      associatedMessageType: 0,
      text: "Are we still on for Saturday?",
    },
    // 2. Recent 1:1 unanswered (4h) -> active (no false auto-close), NOT yet a candidate
    {
      chatGuid: "iMessage;-;+15553334444",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 20,
      handle: "+15553334444",
      isFromMe: false,
      dateMs: now - 4 * hour,
      isRead: false,
      associatedMessageType: 0,
      text: "Quick question when you have a minute",
    },
    // 3. Replied by me -> resolvedAnchor
    {
      chatGuid: "iMessage;-;+15555556666",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 30,
      handle: "+15555556666",
      isFromMe: false,
      dateMs: now - 48 * hour,
      isRead: true,
      associatedMessageType: 0,
      text: "Send the invoice?",
    },
    {
      chatGuid: "iMessage;-;+15555556666",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 31,
      handle: "+15555556666",
      isFromMe: true,
      dateMs: now - 47 * hour,
      isRead: true,
      associatedMessageType: 0,
      text: "Sent!",
    },
    // 4. Resolved by outbound tapback (2001 = liked) -> resolvedAnchor
    {
      chatGuid: "iMessage;-;+15557778888",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 40,
      handle: "+15557778888",
      isFromMe: false,
      dateMs: now - 36 * hour,
      isRead: true,
      associatedMessageType: 0,
      text: "Landed safely!",
    },
    {
      chatGuid: "iMessage;-;+15557778888",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 41,
      handle: "+15557778888",
      isFromMe: true,
      dateMs: now - 35 * hour,
      isRead: true,
      associatedMessageType: 2001,
      text: 'Liked "Landed safely!"',
    },
    // 5. Shortcode OTP -> ignored
    {
      chatGuid: "SMS;-;729725",
      chatDisplayName: null,
      chatStyle: 45,
      messageId: 50,
      handle: "729725",
      isFromMe: false,
      dateMs: now - 30 * hour,
      isRead: false,
      associatedMessageType: 0,
      text: "Your verification code is 123456",
    },
    // 6. Unlisted group chat -> ignored
    {
      chatGuid: "iMessage;+;chat999",
      chatDisplayName: "Random Group",
      chatStyle: 43,
      messageId: 60,
      handle: "+15551112222",
      isFromMe: false,
      dateMs: now - 30 * hour,
      isRead: false,
      associatedMessageType: 0,
      text: "Who is going?",
    },
    // 7. Allowlisted group chat -> candidate
    {
      chatGuid: "iMessage;+;chat100",
      chatDisplayName: "Family",
      chatStyle: 43,
      messageId: 70,
      handle: "+15551112222",
      isFromMe: false,
      dateMs: now - 28 * hour,
      isRead: true,
      associatedMessageType: 0,
      text: "Can you bring dessert on Sunday?",
    },
  ];

  const { signals, followupSweep } = evaluateIMessageThreads({
    instance: "personal",
    rows,
    config,
    now,
    contacts,
    truncated: false,
  });

  expect(signals).toEqual([]);
  expect(followupSweep.complete).toBe(true);
  expect(followupSweep.candidates.map((c) => c.anchorKey)).toEqual([
    "imessage:personal:iMessage;+;chat100",
    "imessage:personal:iMessage;-;+15551112222",
  ]);
  expect(followupSweep.candidates[1]!.author).toBe("Alex");
  expect(followupSweep.candidates[1]!.summary).toContain("Are we still on for Saturday?");
  expect(followupSweep.activeAnchors).toEqual([
    "imessage:personal:iMessage;+;chat100",
    "imessage:personal:iMessage;-;+15551112222",
    "imessage:personal:iMessage;-;+15553334444",
  ]);
  expect(followupSweep.resolvedAnchors).toEqual([
    { anchorKey: "imessage:personal:iMessage;-;+15555556666", reason: "replied in Messages" },
    { anchorKey: "imessage:personal:iMessage;-;+15557778888", reason: "reacted in Messages" },
  ]);
});

test("readChatDbRows reads SQLite chat.db including attributedBody and detects truncation", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-imessage-"));
  const dbPath = join(dir, "chat.db");
  const now = Date.parse("2026-11-25T18:00:00Z");
  const db = new Database(dbPath, { create: true });
  try {
    db.exec(`
      CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, style INTEGER);
      CREATE TABLE message (
        ROWID INTEGER PRIMARY KEY,
        handle_id INTEGER,
        is_from_me INTEGER,
        date INTEGER,
        is_read INTEGER,
        associated_message_type INTEGER,
        text TEXT,
        attributedBody BLOB
      );
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    `);
    db.query(
      "INSERT INTO handle (ROWID, id) VALUES (1, '+15551234567'), (2, '+15559876543')",
    ).run();
    db.query(
      "INSERT INTO chat (ROWID, guid, display_name, style) VALUES (1, 'iMessage;-;+15551234567', '', 45), (2, 'iMessage;-;+15559876543', '', 45)",
    ).run();
    db.query(
      "INSERT INTO message (ROWID, handle_id, is_from_me, date, is_read, associated_message_type, text, attributedBody) VALUES (101, 1, 0, ?1, 1, 0, NULL, ?2)",
    ).run(epochMsToAppleNs(now - 30 * 3_600_000), makeTypedStreamBlob("Decoded from blob!"));
    db.query(
      "INSERT INTO message (ROWID, handle_id, is_from_me, date, is_read, associated_message_type, text, attributedBody) VALUES (102, 2, 0, ?1, 0, 0, 'Plain text msg', NULL)",
    ).run(epochMsToAppleNs(now - 26 * 3_600_000));
    db.query("INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 101), (2, 102)").run();
  } finally {
    db.close();
  }

  const full = readChatDbRows(dbPath, { now, maxAgeDays: 7, maxChats: 10 });
  expect(full.truncated).toBe(false);
  expect(full.rows).toHaveLength(2);
  expect(full.rows.find((r) => r.messageId === 101)?.text).toBe("Decoded from blob!");
  expect(full.rows.find((r) => r.messageId === 102)?.text).toBe("Plain text msg");

  const capped = readChatDbRows(dbPath, { now, maxAgeDays: 7, maxChats: 1 });
  expect(capped.truncated).toBe(true);
  expect(capped.rows).toHaveLength(1);
});

test("missing chat.db throws OsPermissionError and fails imessage doctorChecks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-imessage-missing-"));
  const missingDb = join(dir, "chat.db");

  let caught: unknown;
  try {
    readChatDbRows(missingDb, { now: Date.now(), maxAgeDays: 7, maxChats: 10 });
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(OsPermissionError);
  expect(isOsPermissionError(caught)).toBe(true);

  const checks = await imessageCollector.doctorChecks!({
    root: dir,
    stateDir: dir,
    instance: "personal",
    config: imessageConfigSchema.parse({ db_path: missingDb }),
    env: {},
  });
  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe("fail");
  expect(checks[0]!.detail).toContain("Full Disk Access");
});
