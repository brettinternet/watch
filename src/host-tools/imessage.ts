/**
 * Apple Messages (`~/Library/Messages/chat.db`) stale-thread reader for the relay daemon's
 * follow-up sweep (`host_tools.followups.imessage`).
 *
 * Reads `chat.db` strictly read-only with parameterized SQL, decodes modern macOS
 * `attributedBody` (`NSAttributedString` typedstream) blobs when `message.text` is null,
 * groups messages by conversation (`chat.guid`), filters out automated shortcodes/OTP messages
 * and (by default) group chats, and emits zero-LLM age-gated follow-up candidates plus
 * deterministic resolution evidence (`is_from_me = 1` reply or tapback) for Agent Inbox.
 *
 * Message text is untrusted. Reading `chat.db` requires Full Disk Access, which belongs to the
 * relay daemon's signed app bundle (`src/host-tools/app-bundle.ts`), not the job scheduler.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expand } from "../core/config";
import type {
  FollowupCandidatePayloadInput,
  FollowupResolvedAnchorInput,
  FollowupSweepPayloadInput,
} from "../core/relay";
import { clip } from "../core/types";

/** Nanoseconds/milliseconds offset between Unix epoch (1970-01-01) and Apple Core Data epoch (2001-01-01). */
export const APPLE_EPOCH_OFFSET_MS = 978_307_200_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** One `host_tools.followups.imessage.<name>` sweep; `<name>` becomes the anchor and source name. */
export const imessageConfigSchema = z
  .object({
    /** Override path to Messages `chat.db` (defaults to `~/Library/Messages/chat.db`). */
    db_path: z.string().min(1).transform(expand).optional(),
    /** Minimum hours a thread must sit unanswered before becoming a follow-up candidate. */
    min_age_hours: z.number().min(0).max(168).default(24),
    /** Maximum age (days) of unanswered messages to inspect and track. */
    max_age_days: z.number().min(1).max(30).default(7),
    /** Include group chats (style = 43 or >1 participant). Defaults to false (1:1 chats only). */
    include_groups: z.boolean().default(false),
    /** Optional group chat display names or GUIDs allowed even when `include_groups` is false. */
    allowed_groups: z.array(z.string().min(1)).default([]),
    /** Filter out 5–6 digit shortcodes, alphanumeric sender IDs, and OTP/2FA messages. */
    ignore_shortcodes: z.boolean().default(true),
    /** Count your own tapback reaction (love/like/dislike/laugh/emphasize/question) as handling an incoming message. */
    tapback_resolves: z.boolean().default(true),
    /** Resolve candidate phone/email handles via macOS AddressBook SQLite (lazy, best-effort). */
    resolve_contacts: z.boolean().default(true),
    /** Maximum distinct active chats scanned per sweep (controls `complete` flag). */
    max_chats: z.number().int().positive().max(500).default(100),
    /** Number of recent messages per conversation included in candidate `details` for triage context. */
    context_messages: z.number().int().min(1).max(12).default(5),
  })
  .strict();

export type IMessageSweepConfig = z.infer<typeof imessageConfigSchema>;

const NSSTRING_MARKER = Buffer.from("NSString");
const OTP_TEXT_RE =
  /\b(?:verification|security|confirmation|passcode|login|sign[- ]?in|one[- ]?time|2fa|otp|auth(?:entication)?)\s+(?:code|pin|number)\b|\b(?:code|pin)\s*(?:is|:)\s*\d{4,8}\b|\b\d{4,8}\s+is your\b/i;

/**
 * Decodes plain UTF-8 message text from an Apple Messages `attributedBody` (`NSAttributedString`
 * typedstream) blob. Returns `null` when the blob cannot be decoded or yields only attachment
 * placeholders.
 */
export function decodeAttributedBody(blob: Uint8Array | Buffer | null | undefined): string | null {
  if (!blob || blob.byteLength === 0) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const markerIdx = buf.indexOf(NSSTRING_MARKER);
  if (markerIdx === -1) return null;

  // In Apple's typedstream format, `NSString` is followed by a small header ending in `0x2b` ('+')
  // and a length-prefixed UTF-8 byte sequence before `0x86 0x84` (NSDictionary attributes).
  const searchEnd = Math.min(buf.length, markerIdx + NSSTRING_MARKER.length + 24);
  let plusIdx = -1;
  for (let i = markerIdx + NSSTRING_MARKER.length; i < searchEnd; i++) {
    if (buf[i] === 0x2b) {
      plusIdx = i;
      break;
    }
  }
  if (plusIdx === -1 || plusIdx + 2 >= buf.length) return null;

  const lenByte = buf[plusIdx + 1]!;
  let textStart = plusIdx + 2;
  let textLen = 0;

  if (lenByte < 0x80) {
    textLen = lenByte;
  } else if (lenByte === 0x81 && plusIdx + 4 <= buf.length) {
    textLen = buf.readUInt16LE(plusIdx + 2);
    textStart = plusIdx + 4;
  } else if (lenByte === 0x82 && plusIdx + 6 <= buf.length) {
    textLen = buf.readUInt32LE(plusIdx + 2);
    textStart = plusIdx + 6;
  } else if (lenByte === 0x83 && plusIdx + 6 <= buf.length) {
    textLen = buf.readUInt32LE(plusIdx + 2);
    textStart = plusIdx + 6;
  } else {
    return null;
  }

  if (textLen <= 0 || textStart + textLen > buf.length) return null;
  const decoded = buf
    .subarray(textStart, textStart + textLen)
    .toString("utf8")
    .replace(/\uFFFC/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return decoded.length > 0 ? decoded : null;
}

/** Converts an Apple Messages `message.date` value (ns or s since 2001-01-01) to Unix epoch ms. */
export function appleDateToEpochMs(rawDate: number): number {
  if (!Number.isFinite(rawDate) || rawDate <= 0) return 0;
  // Modern macOS stores nanoseconds since 2001-01-01 (> 1e12); legacy macOS stored seconds.
  const offsetMs = rawDate > 1e12 ? Math.floor(rawDate / 1e6) : Math.floor(rawDate * 1000);
  return APPLE_EPOCH_OFFSET_MS + offsetMs;
}

/** Converts Unix epoch ms to Apple Messages nanosecond timestamp since 2001-01-01. */
export function epochMsToAppleNs(epochMs: number): number {
  return Math.max(0, Math.floor((epochMs - APPLE_EPOCH_OFFSET_MS) * 1e6));
}

/** True when a handle looks like an automated SMS shortcode or non-phone alphanumeric sender ID. */
export function isAutomatedHandle(handle: string): boolean {
  const trimmed = handle.trim();
  if (!trimmed) return true;
  if (trimmed.includes("@")) {
    return /^(?:no-?reply|donotreply|notifications?|alerts?|automated|mailer-daemon)@/i.test(
      trimmed,
    );
  }
  const digits = trimmed.replace(/\D/g, "");
  // 3–6 digit SMS shortcodes (e.g. 22000, 729725)
  if (/^\+?\d{3,6}$/.test(trimmed.replace(/[\s()-]/g, ""))) return true;
  // Alphanumeric sender IDs with no realistic phone number digits (e.g. "BANKALERT", "UBER")
  if (/[a-zA-Z]/.test(trimmed) && digits.length < 7) return true;
  return false;
}

/** True when message text looks like a one-time verification code / 2FA prompt. */
export function isOtpLikeText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (OTP_TEXT_RE.test(trimmed)) return true;
  if (/^G-\d{6}\b/.test(trimmed)) return true;
  return false;
}

/** Normalizes a phone number or email handle for contact lookup matching. */
export function normalizeHandleKey(handle: string): string {
  const trimmed = handle.trim().toLowerCase();
  if (trimmed.includes("@")) return trimmed;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length >= 10) return digits.slice(-10);
  return digits || trimmed;
}

/** Raw message row joined from Apple Messages `chat.db`. */
export type ChatDbRow = {
  chatGuid: string;
  chatDisplayName: string | null;
  chatStyle: number | null;
  messageId: number;
  handle: string | null;
  isFromMe: boolean;
  dateMs: number;
  isRead: boolean;
  associatedMessageType: number;
  text: string | null;
};

const RESOLVING_TAPBACK_MIN = 2000;
const RESOLVING_TAPBACK_MAX = 2005;

function isResolvingTapback(row: ChatDbRow): boolean {
  return (
    row.isFromMe &&
    row.associatedMessageType >= RESOLVING_TAPBACK_MIN &&
    row.associatedMessageType <= RESOLVING_TAPBACK_MAX
  );
}

function isTapback(row: ChatDbRow): boolean {
  return row.associatedMessageType !== 0;
}

function resolveDisplayName(handle: string | null, contacts: ReadonlyMap<string, string>): string {
  if (!handle) return "unknown";
  const mapped = contacts.get(normalizeHandleKey(handle));
  return mapped || handle;
}

type CandidateThread = {
  anchorKey: string;
  isGroup: boolean;
  displayName: string;
  latestReal: ChatDbRow;
  firstUnanswered: ChatDbRow;
  streak: ChatDbRow[];
  tailContext: ChatDbRow[];
};

type AnalyzedThreads = {
  candidateThreads: CandidateThread[];
  activeAnchors: string[];
  resolvedAnchors: FollowupResolvedAnchorInput[];
};

function analyzeIMessageThreads(opts: {
  instance: string;
  rows: readonly ChatDbRow[];
  config: IMessageSweepConfig;
  now: number;
}): AnalyzedThreads {
  const { instance, rows, config, now } = opts;
  const minAgeMs = config.min_age_hours * HOUR_MS;
  const maxAgeMs = config.max_age_days * DAY_MS;
  const cutoffMs = now - maxAgeMs;
  const allowedGroups = new Set(config.allowed_groups.map((g) => g.trim().toLowerCase()));

  // Group rows by chat.guid, sorted ascending by dateMs then messageId.
  const byChat = new Map<string, ChatDbRow[]>();
  for (const row of rows) {
    if (!row.chatGuid || row.dateMs <= 0) continue;
    const list = byChat.get(row.chatGuid);
    if (list) list.push(row);
    else byChat.set(row.chatGuid, [row]);
  }

  const candidateThreads: CandidateThread[] = [];
  const activeAnchors: string[] = [];
  const resolvedAnchors: FollowupResolvedAnchorInput[] = [];

  for (const [chatGuid, chatRows] of byChat) {
    chatRows.sort((a, b) => a.dateMs - b.dateMs || a.messageId - b.messageId);
    const nonMeHandles = new Set(
      chatRows.filter((r) => !r.isFromMe && r.handle).map((r) => normalizeHandleKey(r.handle!)),
    );
    const firstRow = chatRows[0]!;
    const isGroup = firstRow.chatStyle === 43 || nonMeHandles.size > 1;
    const displayName = firstRow.chatDisplayName?.trim() || "";
    const groupAllowed =
      config.include_groups ||
      (displayName !== "" && allowedGroups.has(displayName.toLowerCase())) ||
      allowedGroups.has(chatGuid.toLowerCase());
    if (isGroup && !groupAllowed) continue;

    const realMessages = chatRows.filter((r) => !isTapback(r) && (r.text?.trim() ?? "") !== "");
    if (realMessages.length === 0) continue;

    const latestReal = realMessages.at(-1)!;
    const anchorKey = `imessage:${instance}:${chatGuid}`;

    // Check whether the user handled the thread via a reply or an outbound tapback after the latest incoming message.
    if (latestReal.isFromMe) {
      if (latestReal.dateMs >= cutoffMs) {
        resolvedAnchors.push({ anchorKey, reason: "replied in Messages" });
      }
      continue;
    }

    if (config.tapback_resolves) {
      const hasLaterTapback = chatRows.some(
        (r) => isResolvingTapback(r) && r.dateMs >= latestReal.dateMs,
      );
      if (hasLaterTapback) {
        if (latestReal.dateMs >= cutoffMs) {
          resolvedAnchors.push({ anchorKey, reason: "reacted in Messages" });
        }
        continue;
      }
    }

    // Latest real message is incoming and unanswered. Find the contiguous incoming streak at the tail.
    const streak: ChatDbRow[] = [];
    for (let i = realMessages.length - 1; i >= 0; i--) {
      const msg = realMessages[i]!;
      if (msg.isFromMe) break;
      streak.unshift(msg);
    }
    const firstUnanswered = streak[0] ?? latestReal;

    // Ignore threads whose latest unanswered activity is older than the tracking window.
    if (latestReal.dateMs < cutoffMs) continue;

    // Deterministic automated/shortcode/OTP filtering (1:1 chats).
    if (config.ignore_shortcodes && !isGroup) {
      const senderHandle = latestReal.handle ?? "";
      if (isAutomatedHandle(senderHandle)) continue;
      if (streak.every((m) => isOtpLikeText(m.text ?? ""))) continue;
    }

    // Unanswered thread inside window → always in `activeAnchors` so younger unanswered threads
    // don't falsely auto-close if previously tracked.
    activeAnchors.push(anchorKey);

    const ageMs = now - latestReal.dateMs;
    if (ageMs < minAgeMs) continue;

    candidateThreads.push({
      anchorKey,
      isGroup,
      displayName,
      latestReal,
      firstUnanswered,
      streak,
      tailContext: realMessages.slice(-config.context_messages),
    });
  }

  return { candidateThreads, activeAnchors, resolvedAnchors };
}

function collectCandidateHandleKeys(candidateThreads: readonly CandidateThread[]): Set<string> {
  const keys = new Set<string>();
  const add = (handle: string | null) => {
    if (!handle) return;
    const key = normalizeHandleKey(handle);
    if (key) keys.add(key);
  };
  for (const thread of candidateThreads) {
    add(thread.latestReal.handle);
    for (const msg of thread.streak) {
      if (!msg.isFromMe) add(msg.handle);
    }
    for (const msg of thread.tailContext) {
      if (!msg.isFromMe) add(msg.handle);
    }
  }
  return keys;
}

function formatIMessageSweep(opts: {
  instance: string;
  analysis: AnalyzedThreads;
  now: number;
  contacts: ReadonlyMap<string, string>;
  truncated?: boolean;
}): FollowupSweepPayloadInput {
  const { instance, analysis, now, contacts } = opts;
  const candidates: FollowupCandidatePayloadInput[] = analysis.candidateThreads.map((thread) => {
    const { anchorKey, isGroup, displayName, latestReal, firstUnanswered, streak, tailContext } =
      thread;
    const authorName = resolveDisplayName(latestReal.handle, contacts);
    const channelName = isGroup
      ? displayName ||
        [...new Set(streak.map((m) => resolveDisplayName(m.handle, contacts)))].join(", ")
      : authorName;

    const contextLines = tailContext.map((m) => {
      const who = m.isFromMe ? "Me" : resolveDisplayName(m.handle, contacts);
      const when = new Date(m.dateMs).toISOString().slice(0, 16).replace("T", " ");
      return `[${when}Z] ${who}: ${clip((m.text ?? "").trim(), 400)}`;
    });

    const summaryText = streak.map((m) => (m.text ?? "").trim()).join(" / ");
    const tags = ["imessage", "stale_unanswered", isGroup ? "group_chat" : "direct_message"];
    if (!latestReal.isRead) tags.push("unread");

    return {
      anchorKey,
      sourceKind: "imessage",
      instance,
      channel: channelName,
      author: authorName,
      summary: clip(`${authorName}: ${summaryText}`, 280),
      details: contextLines.join("\n").slice(0, 3_500),
      firstSeenAt: new Date(firstUnanswered.dateMs).toISOString(),
      lastActivityAt: new Date(latestReal.dateMs).toISOString(),
      urgencyHint: "normal",
      tags,
    };
  });

  candidates.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const activeAnchors = [...analysis.activeAnchors].sort();
  const resolvedAnchors = [...analysis.resolvedAnchors].sort((a, b) =>
    a.anchorKey.localeCompare(b.anchorKey),
  );

  return {
    sourceKind: "imessage",
    instance,
    candidates,
    activeAnchors,
    ...(resolvedAnchors.length > 0 ? { resolvedAnchors } : {}),
    syncedAt: new Date(now).toISOString(),
    complete: !opts.truncated,
  };
}

/** Pure thread evaluator: transforms joined `chat.db` rows into an age-gated follow-up sweep. */
export function evaluateIMessageThreads(opts: {
  instance: string;
  rows: readonly ChatDbRow[];
  config: IMessageSweepConfig;
  now: number;
  contacts?: ReadonlyMap<string, string>;
  truncated?: boolean;
}): FollowupSweepPayloadInput {
  const analysis = analyzeIMessageThreads({
    instance: opts.instance,
    rows: opts.rows,
    config: opts.config,
    now: opts.now,
  });
  return formatIMessageSweep({
    instance: opts.instance,
    analysis,
    now: opts.now,
    contacts: opts.contacts ?? new Map<string, string>(),
    truncated: opts.truncated,
  });
}

/**
 * Queries Apple Messages `chat.db` strictly read-only for recent chats and messages within the
 * configured lookback window (plus a small buffer for prior thread context).
 */
export function readChatDbRows(
  dbPath: string,
  opts: { now: number; maxAgeDays: number; maxChats: number },
): { rows: ChatDbRow[]; truncated: boolean } {
  if (!existsSync(dbPath)) {
    throw new Error(`Messages database not found at ${dbPath} (requires Full Disk Access)`);
  }
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/authorization denied|SQLITE_AUTH|EPERM|EACCES|not permitted|unable to open/i.test(msg)) {
      throw new Error(`cannot open ${dbPath} (requires Full Disk Access): ${msg}`);
    }
    throw e;
  }
  try {
    // Look back slightly past `maxAgeDays` so we can detect replies and include thread context.
    const windowMs = (opts.maxAgeDays + 3) * DAY_MS;
    const minAppleNs = epochMsToAppleNs(opts.now - windowMs);
    const minAppleSec = Math.max(
      0,
      Math.floor((opts.now - windowMs - APPLE_EPOCH_OFFSET_MS) / 1000),
    );

    // Fetch up to maxChats + 1 most recently active chats to detect truncation accurately.
    const chatRows = db
      .query<
        { chat_id: number; guid: string; display_name: string | null; style: number | null },
        [number, number, number]
      >(
        `SELECT
           c.ROWID AS chat_id,
           c.guid AS guid,
           c.display_name AS display_name,
           c.style AS style
         FROM chat c
         JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
         JOIN message m ON m.ROWID = cmj.message_id
         WHERE (m.date > 1000000000000 AND m.date >= ?1)
            OR (m.date > 0 AND m.date <= 1000000000000 AND m.date >= ?2)
         GROUP BY c.ROWID
         ORDER BY MAX(m.date) DESC
         LIMIT ?3`,
      )
      .all(minAppleNs, minAppleSec, opts.maxChats + 1);

    const truncated = chatRows.length > opts.maxChats;
    const selectedChats = truncated ? chatRows.slice(0, opts.maxChats) : chatRows;
    if (selectedChats.length === 0) return { rows: [], truncated: false };

    const chatMeta = new Map(selectedChats.map((c) => [c.chat_id, c]));
    const placeholders = selectedChats.map(() => "?").join(",");
    const chatIds = selectedChats.map((c) => c.chat_id);

    const rawMessages = db
      .query<
        {
          chat_id: number;
          message_id: number;
          handle: string | null;
          is_from_me: number;
          raw_date: number;
          is_read: number;
          associated_message_type: number | null;
          text: string | null;
          attributed_body: Uint8Array | null;
        },
        number[]
      >(
        `SELECT
           cmj.chat_id AS chat_id,
           m.ROWID AS message_id,
           h.id AS handle,
           m.is_from_me AS is_from_me,
           m.date AS raw_date,
           m.is_read AS is_read,
           m.associated_message_type AS associated_message_type,
           m.text AS text,
           m.attributedBody AS attributed_body
         FROM chat_message_join cmj
         JOIN message m ON m.ROWID = cmj.message_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE cmj.chat_id IN (${placeholders})
           AND ((m.date > 1000000000000 AND m.date >= ?)
             OR (m.date > 0 AND m.date <= 1000000000000 AND m.date >= ?))
         ORDER BY cmj.chat_id ASC, m.date ASC, m.ROWID ASC`,
      )
      .all(...chatIds, minAppleNs, minAppleSec);

    const rows: ChatDbRow[] = [];
    for (const r of rawMessages) {
      const chat = chatMeta.get(r.chat_id);
      if (!chat) continue;
      const plainText =
        r.text?.replace(/\uFFFC/g, "").trim() || decodeAttributedBody(r.attributed_body);
      rows.push({
        chatGuid: chat.guid,
        chatDisplayName: chat.display_name,
        chatStyle: chat.style,
        messageId: r.message_id,
        handle: r.handle,
        isFromMe: Boolean(r.is_from_me),
        dateMs: appleDateToEpochMs(r.raw_date),
        isRead: Boolean(r.is_read),
        associatedMessageType: Number(r.associated_message_type ?? 0),
        text: plainText,
      });
    }
    return { rows, truncated };
  } finally {
    db.close();
  }
}

export function defaultAddressBookDir(): string {
  return join(homedir(), "Library", "Application Support", "AddressBook");
}

function listAddressBookDbPaths(addressBookDir: string): string[] {
  const paths: string[] = [];
  const sourcesDir = join(addressBookDir, "Sources");
  if (existsSync(sourcesDir)) {
    try {
      for (const source of readdirSync(sourcesDir)) {
        const sourceDir = join(sourcesDir, source);
        try {
          for (const file of readdirSync(sourceDir)) {
            if (file.endsWith(".abcddb")) paths.push(join(sourceDir, file));
          }
        } catch {
          // Ignore non-directory or unreadable source entries.
        }
      }
    } catch {
      // Ignore unreadable Sources directory.
    }
  }
  if (existsSync(addressBookDir)) {
    try {
      for (const file of readdirSync(addressBookDir)) {
        if (file.endsWith(".abcddb")) paths.push(join(addressBookDir, file));
      }
    } catch {
      // Ignore unreadable AddressBook directory.
    }
  }
  return paths;
}

type AddressBookNameRow = {
  first_name: string | null;
  last_name: string | null;
  nickname: string | null;
  organization: string | null;
  display_flags: number | null;
  value: string | null;
};

function formatAddressBookName(row: AddressBookNameRow): string {
  const person = [row.first_name?.trim(), row.last_name?.trim()].filter(Boolean).join(" ");
  const org = row.organization?.trim() ?? "";
  const nick = row.nickname?.trim() ?? "";
  // Bit 0 of ZDISPLAYFLAGS is kABShowAsCompany in Apple's AddressBook schema.
  if (((row.display_flags ?? 0) & 1) === 1 && org) return org;
  return person || org || nick;
}

/**
 * Resolves only the requested normalized phone/email handle keys from macOS AddressBook SQLite
 * databases (`*.abcddb`) strictly read-only. Reuses the relay bundle's Full Disk Access and never
 * launches `Contacts.app` via Apple Events. Best-effort: returns partial/empty results on error.
 */
export function readAddressBookContacts(
  neededKeys: ReadonlySet<string>,
  addressBookDir: string = defaultAddressBookDir(),
): Map<string, string> {
  const resolved = new Map<string, string>();
  if (neededKeys.size === 0) return resolved;

  const needEmail = [...neededKeys].some((k) => k.includes("@"));
  const needPhone = [...neededKeys].some((k) => !k.includes("@"));

  for (const dbPath of listAddressBookDbPaths(addressBookDir)) {
    if (resolved.size >= neededKeys.size) break;
    let db: Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true });
      if (needPhone) {
        const phoneRows = db
          .query<AddressBookNameRow, []>(
            `SELECT
               r.ZFIRSTNAME AS first_name,
               r.ZLASTNAME AS last_name,
               r.ZNICKNAME AS nickname,
               r.ZORGANIZATION AS organization,
               r.ZDISPLAYFLAGS AS display_flags,
               p.ZFULLNUMBER AS value
             FROM ZABCDPHONENUMBER p
             JOIN ZABCDRECORD r ON r.Z_PK = p.ZOWNER
             WHERE p.ZFULLNUMBER IS NOT NULL AND p.ZFULLNUMBER != ''`,
          )
          .all();
        for (const row of phoneRows) {
          if (!row.value) continue;
          const key = normalizeHandleKey(row.value);
          if (!neededKeys.has(key) || resolved.has(key)) continue;
          const name = formatAddressBookName(row);
          if (name) resolved.set(key, name);
        }
      }
      if (needEmail && resolved.size < neededKeys.size) {
        const emailRows = db
          .query<AddressBookNameRow, []>(
            `SELECT
               r.ZFIRSTNAME AS first_name,
               r.ZLASTNAME AS last_name,
               r.ZNICKNAME AS nickname,
               r.ZORGANIZATION AS organization,
               r.ZDISPLAYFLAGS AS display_flags,
               COALESCE(e.ZADDRESSNORMALIZED, e.ZADDRESS) AS value
             FROM ZABCDEMAILADDRESS e
             JOIN ZABCDRECORD r ON r.Z_PK = e.ZOWNER
             WHERE COALESCE(e.ZADDRESSNORMALIZED, e.ZADDRESS) IS NOT NULL
               AND COALESCE(e.ZADDRESSNORMALIZED, e.ZADDRESS) != ''`,
          )
          .all();
        for (const row of emailRows) {
          if (!row.value) continue;
          const key = normalizeHandleKey(row.value);
          if (!neededKeys.has(key) || resolved.has(key)) continue;
          const name = formatAddressBookName(row);
          if (name) resolved.set(key, name);
        }
      }
    } catch {
      // Best-effort: skip unreadable or schema-mismatched AddressBook databases.
    } finally {
      db?.close();
    }
  }
  return resolved;
}

export function defaultChatDbPath(): string {
  return join(homedir(), "Library", "Messages", "chat.db");
}

/** Reads `chat.db` and evaluates one configured iMessage follow-up sweep. */
export async function sweepIMessage(opts: {
  instance: string;
  config: IMessageSweepConfig;
  now: number;
  addressBookDir?: string;
}): Promise<FollowupSweepPayloadInput> {
  const { rows, truncated } = readChatDbRows(opts.config.db_path ?? defaultChatDbPath(), {
    now: opts.now,
    maxAgeDays: opts.config.max_age_days,
    maxChats: opts.config.max_chats,
  });
  const analysis = analyzeIMessageThreads({
    instance: opts.instance,
    rows,
    config: opts.config,
    now: opts.now,
  });
  const contacts =
    opts.config.resolve_contacts && analysis.candidateThreads.length > 0
      ? readAddressBookContacts(
          collectCandidateHandleKeys(analysis.candidateThreads),
          opts.addressBookDir,
        )
      : new Map<string, string>();
  return formatIMessageSweep({
    instance: opts.instance,
    analysis,
    now: opts.now,
    contacts,
    truncated,
  });
}
