/**
 * Opt-in, macOS-only argv-only JXA host tools (Calendar, Reminders, Notes, Mail, Contacts,
 * iMessage) routed through core egress scrubbing and mode-0600 `.state/mcp-audit.jsonl`.
 * Fails closed on non-macOS platforms, when `relay.macos.enabled` is false, or per disabled group.
 */
import { Database } from "bun:sqlite";
import { constants, existsSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { expand, registerHostToolSchema } from "../core/config";
import type { ToolResult } from "../core/types";
import {
  bunCommandRunner,
  type CommandRunner,
  type HostToolContext,
  runAuditedHostTool,
  runJxa,
} from "./runner";
import { isSensitivePathInRoot, isSensitiveRelativePath } from "./sensitive-paths";

export const MACOS_TOOL_GROUPS = [
  "calendar",
  "reminders",
  "notes",
  "mail",
  "contacts",
  "imessage_read",
  "imessage_send",
] as const;
export type MacosToolGroup = (typeof MACOS_TOOL_GROUPS)[number];

/** Opt-in, macOS-only JXA host tools (fail-closed: disabled by default per group). */
export const MacosConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    groups: z.array(z.enum(MACOS_TOOL_GROUPS)).optional(),
    calendar: z.boolean().optional(),
    reminders: z.boolean().optional(),
    notes: z.boolean().optional(),
    mail: z.boolean().optional(),
    contacts: z.boolean().optional(),
    imessage_read: z.boolean().optional(),
    imessage_send: z.boolean().optional(),
    allow_calendars: z.array(z.string().min(1)).default([]),
    allow_reminder_lists: z.array(z.string().min(1)).default([]),
    notes_vault_dir: z.string().min(1).transform(expand).optional(),
    chat_db_path: z.string().min(1).transform(expand).optional(),
  })
  .strict()
  .transform((m) => {
    const groups = new Set(m.groups ?? []);
    return {
      enabled: m.enabled,
      calendar: m.calendar ?? groups.has("calendar"),
      reminders: m.reminders ?? groups.has("reminders"),
      notes: m.notes ?? groups.has("notes"),
      mail: m.mail ?? groups.has("mail"),
      contacts: m.contacts ?? groups.has("contacts"),
      imessage_read: m.imessage_read ?? groups.has("imessage_read"),
      imessage_send: m.imessage_send ?? groups.has("imessage_send"),
      allow_calendars: m.allow_calendars,
      allow_reminder_lists: m.allow_reminder_lists,
      ...(m.notes_vault_dir !== undefined ? { notes_vault_dir: m.notes_vault_dir } : {}),
      ...(m.chat_db_path !== undefined ? { chat_db_path: m.chat_db_path } : {}),
    };
  });
export type MacosConfig = z.infer<typeof MacosConfigSchema>;

declare module "../core/config" {
  interface HostToolConfigMap {
    macos: MacosConfig;
  }
}

registerHostToolSchema("macos", MacosConfigSchema);

const MAX_VAULT_FILE_BYTES = 64 * 1024;
const APPLE_EPOCH_OFFSET_MS = Date.UTC(2001, 0, 1);
const CALENDAR_JXA_TIMEOUT_MS = 45_000;
const RECIPIENT_RE = /^[+a-zA-Z0-9._@ -]{2,128}$/;

const JXA_CALENDAR_LIST = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application("Calendar");
  const cals = app.calendars();
  const out = [];
  for (let i = 0; i < cals.length; i++) {
    const cal = cals[i];
    let writable = true;
    try { writable = Boolean(cal.writable()); } catch (e) {}
    if (req.writableOnly && !writable) continue;
    out.push({
      id: cal.uid ? String(cal.uid() || "") : String(i),
      name: String(cal.name() || ""),
      writable,
      is_default: i === 0,
    });
  }
  return JSON.stringify(out);
}
`;

const JXA_CALENDAR_EVENTS = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const from = new Date(req.fromIso);
  const to = new Date(req.toIso);
  const app = Application("Calendar");
  const out = [];
  for (const cal of app.calendars()) {
    const calName = String(cal.name() || "");
    if (req.calendar && calName.toLowerCase() !== req.calendar.toLowerCase()) continue;
    let events;
    try {
      events = cal.events.whose({ _and: [{ startDate: { _greaterThanEquals: from } }, { startDate: { _lessThanEquals: to } }] })();
    } catch (e) { continue; }
    for (const ev of events) {
      const item = {
        id: ev.uid ? String(ev.uid() || "") : "",
        calendar: calName,
        summary: String(ev.summary() || ""),
        start: ev.startDate() ? ev.startDate().toISOString() : "",
        end: ev.endDate() ? ev.endDate().toISOString() : "",
        location: String(ev.location() || ""),
        all_day: Boolean(ev.alldayEvent()),
      };
      try {
        const notes = String(ev.description() || "").trim();
        if (notes) item.notes = notes.slice(0, 1000);
      } catch (e) {}
      out.push(item);
      if (out.length >= req.limit) break;
    }
    if (out.length >= req.limit) break;
  }
  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return JSON.stringify(out.slice(0, req.limit));
}
`;

const JXA_CALENDAR_SEARCH = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const from = new Date(req.fromIso);
  const to = new Date(req.toIso);
  const q = String(req.query || "").toLowerCase();
  const app = Application("Calendar");
  const out = [];
  for (const cal of app.calendars()) {
    const calName = String(cal.name() || "");
    if (req.calendar && calName.toLowerCase() !== req.calendar.toLowerCase()) continue;
    let events;
    try {
      events = cal.events.whose({ _and: [{ startDate: { _greaterThanEquals: from } }, { startDate: { _lessThanEquals: to } }] })();
    } catch (e) { continue; }
    for (const ev of events) {
      const summary = String(ev.summary() || "");
      const location = String(ev.location() || "");
      let notes = "";
      try { notes = String(ev.description() || "").trim(); } catch (e) {}
      const hay = (summary + " " + location + " " + notes).toLowerCase();
      if (q && !hay.includes(q)) continue;
      out.push({
        id: ev.uid ? String(ev.uid() || "") : "",
        calendar: calName,
        summary,
        start: ev.startDate() ? ev.startDate().toISOString() : "",
        end: ev.endDate() ? ev.endDate().toISOString() : "",
        location,
        all_day: Boolean(ev.alldayEvent()),
      });
      if (out.length >= req.limit) break;
    }
    if (out.length >= req.limit) break;
  }
  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return JSON.stringify(out.slice(0, req.limit));
}
`;

const JXA_CALENDAR_CREATE = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application("Calendar");
  const cal = app.calendars.byName(req.calendar);
  if (!cal.exists()) throw new Error("Calendar not found: " + req.calendar);
  const props = {
    summary: req.title,
    startDate: new Date(req.startIso),
    endDate: new Date(req.endIso),
    alldayEvent: Boolean(req.allDay),
  };
  if (req.location) props.location = req.location;
  if (req.notes) props.description = req.notes;
  const ev = app.Event(props);
  cal.events.push(ev);
  return JSON.stringify({
    created: true,
    id: ev.uid ? String(ev.uid() || "") : "",
    calendar: req.calendar,
    title: req.title,
    start: req.startIso,
    end: req.endIso,
  });
}
`;

const JXA_CALENDAR_UPDATE = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application("Calendar");
  for (const cal of app.calendars()) {
    const calName = String(cal.name() || "");
    if (req.calendar && calName.toLowerCase() !== req.calendar.toLowerCase()) continue;
    let matches;
    try { matches = cal.events.whose({ uid: req.id })(); } catch (e) { continue; }
    if (!matches || matches.length === 0) continue;
    const ev = matches[0];
    if (req.title !== undefined) ev.summary = req.title;
    if (req.startIso !== undefined) ev.startDate = new Date(req.startIso);
    if (req.endIso !== undefined) ev.endDate = new Date(req.endIso);
    if (req.location !== undefined) ev.location = req.location;
    if (req.notes !== undefined) ev.description = req.notes;
    return JSON.stringify({
      updated: true,
      id: req.id,
      calendar: calName,
      title: String(ev.summary() || ""),
    });
  }
  throw new Error("Calendar event not found: " + req.id);
}
`;

const JXA_CALENDAR_DELETE = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application("Calendar");
  for (const cal of app.calendars()) {
    const calName = String(cal.name() || "");
    if (req.calendar && calName.toLowerCase() !== req.calendar.toLowerCase()) continue;
    let matches;
    try { matches = cal.events.whose({ uid: req.id })(); } catch (e) { continue; }
    if (!matches || matches.length === 0) continue;
    const ev = matches[0];
    const title = String(ev.summary() || "");
    app.delete(ev);
    return JSON.stringify({ deleted: true, id: req.id, calendar: calName, title });
  }
  throw new Error("Calendar event not found: " + req.id);
}
`;

const JXA_REMINDERS_LIST = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  // Prefer EventKit when Full Reminders Access (status 3) is granted: ~100ms even on large lists,
  // whereas Application("Reminders") Apple Events can time out on lists with 1,000+ items.
  let useEventKit = false;
  try {
    ObjC.import("EventKit");
    ObjC.import("Foundation");
    useEventKit = Number($.EKEventStore.authorizationStatusForEntityType(1)) === 3;
  } catch (e) {}

  if (useEventKit) {
    const store = $.EKEventStore.alloc.init;
    const allCals = store.calendarsForEntityType(1);
    const filtered = $.NSMutableArray.array;
    const needle = req.list ? String(req.list).trim().toLowerCase() : "";
    for (let i = 0; i < Number(allCals.count); i++) {
      const c = allCals.objectAtIndex(i);
      const title = c.title ? String(ObjC.unwrap(c.title) || "") : "";
      if (!needle || title.trim().toLowerCase() === needle) {
        filtered.addObject(c);
      }
    }
    if (Number(filtered.count) === 0) return "[]";
    const pred = req.includeCompleted
      ? store.predicateForRemindersInCalendars(filtered)
      : store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), filtered);
    const cal = $.NSCalendar.currentCalendar;
    const out = [];
    let done = false;
    store.fetchRemindersMatchingPredicateCompletion(pred, (rems) => {
      if (rems) {
        const total = Number(rems.count);
        for (let i = 0; i < total && out.length < req.limit; i++) {
          const r = rems.objectAtIndex(i);
          const isCompleted = Boolean(r.completed);
          if (!req.includeCompleted && isCompleted) continue;
          let due = null;
          const comps = r.dueDateComponents;
          if (comps && !comps.isNil()) {
            const d = cal.dateFromComponents(comps);
            if (d && !d.isNil()) {
              due = new Date(Number(d.timeIntervalSince1970) * 1000).toISOString();
            }
          }
          out.push({
            id: r.calendarItemIdentifier ? String(ObjC.unwrap(r.calendarItemIdentifier) || "") : "",
            list: r.calendar && r.calendar.title ? String(ObjC.unwrap(r.calendar.title) || "") : "",
            title: r.title ? String(ObjC.unwrap(r.title) || "") : "",
            completed: isCompleted,
            due,
            priority: Number(r.priority || 0),
          });
        }
      }
      done = true;
    });
    const deadline = Date.now() + 10000;
    while (!done && Date.now() < deadline) {
      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.01));
    }
    if (!done) throw new Error("Timed out fetching reminders from EventKit");
    return JSON.stringify(out.slice(0, req.limit));
  }

  const app = Application("Reminders");
  const lists = req.list ? [app.lists.byName(req.list)] : app.lists();
  const out = [];
  for (const list of lists) {
    if (!list.exists()) continue;
    const listName = list.name();
    let ids, names, completed, dueDates, priorities;
    try {
      ids = list.reminders.id();
      names = list.reminders.name();
      completed = list.reminders.completed();
      dueDates = list.reminders.dueDate();
      priorities = list.reminders.priority();
    } catch (e) { continue; }
    for (let i = 0; i < ids.length; i++) {
      if (!req.includeCompleted && completed[i]) continue;
      out.push({
        id: String(ids[i]),
        list: listName,
        title: String(names[i] || ""),
        completed: Boolean(completed[i]),
        due: dueDates[i] ? dueDates[i].toISOString() : null,
        priority: Number(priorities[i] || 0),
      });
      if (out.length >= req.limit) break;
    }
    if (out.length >= req.limit) break;
  }
  return JSON.stringify(out.slice(0, req.limit));
}
`;

const JXA_REMINDERS_ADD = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  let useEventKit = false;
  try {
    ObjC.import("EventKit");
    ObjC.import("Foundation");
    useEventKit = Number($.EKEventStore.authorizationStatusForEntityType(1)) === 3;
  } catch (e) {}

  if (useEventKit) {
    const store = $.EKEventStore.alloc.init;
    const allCals = store.calendarsForEntityType(1);
    const needle = String(req.list || "").trim().toLowerCase();
    let target = null;
    for (let i = 0; i < Number(allCals.count); i++) {
      const c = allCals.objectAtIndex(i);
      const title = c.title ? String(ObjC.unwrap(c.title) || "") : "";
      if (title.trim().toLowerCase() === needle) {
        target = c;
        break;
      }
    }
    if (!target) throw new Error("Reminder list not found: " + req.list);
    const rem = $.EKReminder.reminderWithEventStore(store);
    rem.calendar = target;
    rem.title = req.title;
    if (req.notes) rem.notes = req.notes;
    if (req.dueIso) {
      const due = new Date(req.dueIso);
      const dueNs = $.NSDate.dateWithTimeIntervalSince1970(due.getTime() / 1000);
      const units =
        $.NSCalendarUnitYear |
        $.NSCalendarUnitMonth |
        $.NSCalendarUnitDay |
        $.NSCalendarUnitHour |
        $.NSCalendarUnitMinute |
        $.NSCalendarUnitSecond;
      const comps = $.NSCalendar.currentCalendar.componentsFromDate(units, dueNs);
      comps.timeZone = $.NSTimeZone.defaultTimeZone;
      rem.dueDateComponents = comps;
      rem.addAlarm($.EKAlarm.alarmWithAbsoluteDate(dueNs));
    }
    const err = Ref();
    const saved = store.saveReminderCommitError(rem, true, err);
    if (!saved) {
      const msg = err[0] && err[0].localizedDescription ? String(ObjC.unwrap(err[0].localizedDescription)) : "unknown error";
      throw new Error("EventKit reminder save failed: " + msg);
    }
    return JSON.stringify({
      id: rem.calendarItemIdentifier ? String(ObjC.unwrap(rem.calendarItemIdentifier) || "") : "",
      list: target.title ? String(ObjC.unwrap(target.title) || req.list) : req.list,
      title: req.title,
    });
  }

  const app = Application("Reminders");
  const list = app.lists.byName(req.list);
  if (!list.exists()) throw new Error("Reminder list not found: " + req.list);
  const props = { name: req.title, body: req.notes || "" };
  if (req.dueIso) {
    const due = new Date(req.dueIso);
    props.dueDate = due;
    props.remindMeDate = due;
  }
  const rem = app.Reminder(props);
  list.reminders.push(rem);
  return JSON.stringify({ id: String(rem.id()), list: req.list, title: req.title });
}
`;

const JXA_REMINDERS_COMPLETE = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  let useEventKit = false;
  try {
    ObjC.import("EventKit");
    ObjC.import("Foundation");
    useEventKit = Number($.EKEventStore.authorizationStatusForEntityType(1)) === 3;
  } catch (e) {}

  if (useEventKit) {
    const store = $.EKEventStore.alloc.init;
    const cleanId = String(req.id || "").replace(/^x-apple-reminder:\\/\\//i, "");
    const item = store.calendarItemWithIdentifier(cleanId);
    if (!item || item.isNil() || !item.isKindOfClass($.EKReminder)) {
      throw new Error("Reminder not found: " + req.id);
    }
    const itemList = item.calendar && item.calendar.title ? String(ObjC.unwrap(item.calendar.title) || "") : "";
    if (req.list && itemList.trim().toLowerCase() !== String(req.list).trim().toLowerCase()) {
      throw new Error("Reminder not found: " + req.id);
    }
    item.completed = true;
    const err = Ref();
    const saved = store.saveReminderCommitError(item, true, err);
    if (!saved) {
      const msg = err[0] && err[0].localizedDescription ? String(ObjC.unwrap(err[0].localizedDescription)) : "unknown error";
      throw new Error("EventKit reminder complete failed: " + msg);
    }
    return JSON.stringify({ id: req.id, list: itemList || req.list, completed: true });
  }

  const app = Application("Reminders");
  const list = app.lists.byName(req.list);
  if (!list.exists()) throw new Error("Reminder list not found: " + req.list);
  const rem = list.reminders.byId(req.id);
  if (!rem.exists()) throw new Error("Reminder not found: " + req.id);
  rem.completed = true;
  return JSON.stringify({ id: req.id, list: req.list, completed: true });
}
`;

const JXA_CONTACTS_SEARCH = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const q = req.query.toLowerCase();
  const app = Application("Contacts");
  const people = app.people();
  const out = [];
  for (const p of people) {
    const name = p.name() || "";
    const emails = p.emails().map((e) => String(e.value() || ""));
    const phones = p.phones().map((ph) => String(ph.value() || ""));
    const hay = [name, ...emails, ...phones].join(" ").toLowerCase();
    if (!hay.includes(q)) continue;
    out.push({ name, emails, phones });
    if (out.length >= req.limit) break;
  }
  return JSON.stringify(out);
}
`;

const JXA_NOTES_SEARCH = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const q = req.query.toLowerCase();
  const app = Application("Notes");
  const notes = app.notes();
  const out = [];
  for (const n of notes) {
    const title = String(n.name() || "");
    const folder = n.container() ? String(n.container().name() || "") : "";
    const body = String(n.plaintext() || "");
    if (q && !(title.toLowerCase().includes(q) || body.toLowerCase().includes(q))) continue;
    out.push({
      id: String(n.id()),
      folder,
      title,
      modified: n.modificationDate() ? n.modificationDate().toISOString() : null,
      snippet: body.replace(/\\s+/g, " ").trim().slice(0, 300),
    });
    if (out.length >= req.limit) break;
  }
  return JSON.stringify(out);
}
`;

const JXA_NOTES_APPEND = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application("Notes");
  const folder = app.folders.byName(req.folder);
  if (!folder.exists()) throw new Error("Notes folder not found: " + req.folder);
  const matching = folder.notes.whose({ name: req.title })();
  const escaped = req.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\\n/g, "<br>");
  if (matching.length > 0) {
    const note = matching[0];
    note.body = String(note.body()) + "<br>" + escaped;
    return JSON.stringify({ updated: true, folder: req.folder, title: req.title });
  }
  const created = app.Note({ name: req.title, body: "<div><h1>" + req.title + "</h1></div><div>" + escaped + "</div>" });
  folder.notes.push(created);
  return JSON.stringify({ created: true, folder: req.folder, title: req.title });
}
`;

const JXA_MAIL_LIST = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const Mail = Application("Mail");
  const inbox = Mail.inbox;
  const sel = req.unreadOnly ? inbox.messages.whose({ readStatus: false }) : inbox.messages;
  let ids, subjects, senders, dates, reads;
  try {
    ids = sel.messageId();
    subjects = sel.subject();
    senders = sel.sender();
    dates = sel.dateReceived();
    reads = sel.readStatus();
  } catch (e) { return "[]"; }
  const rows = ids.map((id, i) => ({
    id: String(id),
    subject: String(subjects[i] || ""),
    sender: String(senders[i] || ""),
    date: dates[i] ? dates[i].toISOString() : null,
    unread: !reads[i],
  })).filter((r) => r.date);
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const q = (req.query || "").toLowerCase();
  const filtered = q
    ? rows.filter((r) => r.subject.toLowerCase().includes(q) || r.sender.toLowerCase().includes(q))
    : rows;
  return JSON.stringify(filtered.slice(0, req.limit));
}
`;

const JXA_MAIL_READ = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const Mail = Application("Mail");
  const matches = Mail.inbox.messages.whose({ messageId: req.id });
  if (!matches || matches.length === 0) return "null";
  const msg = matches.at(0);
  const body = String(msg.content() || "").replace(/\\s+/g, " ").trim().slice(0, req.maxChars);
  return JSON.stringify({
    id: String(msg.messageId()),
    subject: String(msg.subject() || ""),
    sender: String(msg.sender() || ""),
    date: msg.dateReceived() ? msg.dateReceived().toISOString() : null,
    unread: !msg.readStatus(),
    body,
  });
}
`;

const JXA_IMESSAGE_SEND = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const Messages = Application("Messages");
  const accounts = Messages.accounts();
  let service = null;
  for (let i = 0; i < accounts.length; i++) {
    const account = accounts[i];
    try {
      if (account.serviceType() !== "iMessage") continue;
      if (!service) service = account;
      try {
        if (account.enabled()) {
          service = account;
          break;
        }
      } catch (_) {}
    } catch (_) {}
  }
  if (!service) throw new Error("iMessage service unavailable");
  const buddy = service.participants.byName(req.to);
  Messages.send(req.text, { to: buddy });
  return JSON.stringify({ sent: true, to: req.to });
}
`;

/** Safely reads a Markdown file confined strictly within `vaultDir` (rejects symlinks, traversal, & sensitive paths). */
export async function readVaultNote(vaultDir: string, relativePath: string): Promise<string> {
  if (!relativePath || relativePath.startsWith("/") || relativePath.includes("\0")) {
    throw new Error("Invalid relative vault path");
  }
  const canonicalRoot = await realpath(vaultDir);
  const target = resolve(canonicalRoot, relativePath);
  const rel = relative(canonicalRoot, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Path escapes notes vault root");
  }
  if (isSensitiveRelativePath(rel) || isSensitivePathInRoot(target, canonicalRoot)) {
    throw new Error("Access to sensitive paths in notes vault is blocked");
  }
  const targetStat = await lstat(target);
  if (targetStat.isSymbolicLink()) {
    throw new Error("Symlinks are not allowed in notes vault");
  }
  const canonicalTarget = await realpath(target);
  const canonicalRel = relative(canonicalRoot, canonicalTarget);
  if (!canonicalRel || canonicalRel.startsWith("..") || isAbsolute(canonicalRel)) {
    throw new Error("Symlink escapes notes vault root");
  }
  if (isSensitiveRelativePath(canonicalRel)) {
    throw new Error("Access to sensitive paths in notes vault is blocked");
  }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Target is not a regular file");
    if (stat.size > MAX_VAULT_FILE_BYTES) {
      throw new Error(`Vault note exceeds ${MAX_VAULT_FILE_BYTES} byte limit`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Searches Markdown files strictly inside `vaultDir`, skipping symlinks and sensitive paths. */
export async function searchVaultNotes(
  vaultDir: string,
  query: string,
  limit = 15,
): Promise<Array<{ path: string; snippet: string }>> {
  const canonicalRoot = await realpath(vaultDir);
  const needle = query.trim().toLowerCase();
  const matches: Array<{ path: string; snippet: string }> = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || matches.length >= limit) return;
    for (const entry of await readdir(dir)) {
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const full = join(dir, entry);
      const rel = relative(canonicalRoot, full);
      if (isSensitiveRelativePath(rel) || isSensitivePathInRoot(full, canonicalRoot)) continue;
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await walk(full, depth + 1);
      } else if (stat.isFile() && entry.endsWith(".md") && stat.size <= MAX_VAULT_FILE_BYTES) {
        const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
        let text: string;
        try {
          const fileStat = await handle.stat();
          if (!fileStat.isFile() || fileStat.size > MAX_VAULT_FILE_BYTES) continue;
          text = await handle.readFile("utf8");
        } finally {
          await handle.close();
        }
        if (!needle) {
          matches.push({ path: rel, snippet: text.slice(0, 240).replace(/\s+/g, " ").trim() });
        } else {
          const idx = text.toLowerCase().indexOf(needle);
          const nameMatch = rel.toLowerCase().includes(needle);
          if (idx !== -1 || nameMatch) {
            const start = idx !== -1 ? Math.max(0, idx - 60) : 0;
            matches.push({
              path: rel,
              snippet: text
                .slice(start, start + 280)
                .replace(/\s+/g, " ")
                .trim(),
            });
          }
        }
        if (matches.length >= limit) return;
      }
    }
  }

  await walk(canonicalRoot, 0);
  return matches;
}

export interface RecentIMessage {
  id: number;
  handle: string;
  is_from_me: boolean;
  date_iso: string;
  text: string;
}

/**
 * Queries Apple Messages `chat.db` strictly read-only with parameterized SQL.
 */
export function queryRecentIMessages(
  chatDbPath: string,
  options: { handle?: string; query?: string; limit?: number } = {},
): RecentIMessage[] {
  if (!existsSync(chatDbPath)) {
    throw new Error("Messages database not found or inaccessible (requires Full Disk Access)");
  }
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const db = new Database(chatDbPath, { readonly: true });
  try {
    const where: string[] = ["m.text IS NOT NULL", "length(trim(m.text)) > 0"];
    const params: (string | number)[] = [];
    if (options.handle) {
      where.push("lower(coalesce(h.id, '')) LIKE ?");
      params.push(`%${options.handle.trim().toLowerCase()}%`);
    }
    if (options.query) {
      where.push("lower(m.text) LIKE ?");
      params.push(`%${options.query.trim().toLowerCase()}%`);
    }
    const rows = db
      .prepare(
        `SELECT
           m.ROWID AS id,
           coalesce(h.id, 'unknown') AS handle,
           m.is_from_me AS is_from_me,
           m.date AS raw_date,
           m.text AS text
         FROM message m
         LEFT JOIN handle h ON m.handle_id = h.ROWID
         WHERE ${where.join(" AND ")}
         ORDER BY m.date DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<{
      id: number;
      handle: string;
      is_from_me: number;
      raw_date: number;
      text: string;
    }>;

    return rows.map((r) => {
      const offsetMs = r.raw_date > 1e12 ? Math.floor(r.raw_date / 1e6) : r.raw_date * 1000;
      const dateIso = new Date(APPLE_EPOCH_OFFSET_MS + offsetMs).toISOString();
      return {
        id: r.id,
        handle: r.handle,
        is_from_me: Boolean(r.is_from_me),
        date_iso: dateIso,
        text: r.text.slice(0, 1000),
      };
    });
  } finally {
    db.close();
  }
}

function assertAllowedName(value: string, allowlist: readonly string[], kind: string): void {
  if (allowlist.length === 0) return;
  const lower = value.trim().toLowerCase();
  if (!allowlist.some((item) => item.trim().toLowerCase() === lower)) {
    throw new Error(`${kind} "${value}" is not in allowlist`);
  }
}

function assertValidIsoDate(raw: string, field: string): string {
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) throw new Error(`Invalid ISO timestamp for ${field}: ${raw}`);
  return new Date(ts).toISOString();
}

function okJson(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/**
 * Registers opt-in macOS JXA host tools on `server`.
 * Fails closed on non-darwin platforms and when `host_tools.macos.enabled` is false.
 */
export function registerMacosTools(server: McpServer, ctx: HostToolContext): void {
  const macos = ctx.cfg.host_tools.macos;
  const platform = ctx.platform ?? process.platform;
  if (!macos?.enabled || platform !== "darwin") return;

  const runner: CommandRunner = ctx.runner ?? bunCommandRunner;
  const chatDbPath = macos.chat_db_path ?? join(homedir(), "Library", "Messages", "chat.db");

  if (macos.calendar) {
    server.registerTool(
      "calendar_list",
      {
        description: "List macOS Calendar calendars via argv-only JXA.",
        inputSchema: {
          writable_only: z.boolean().optional(),
        },
      },
      (args) =>
        runAuditedHostTool(ctx, "calendar_list", async () => {
          const data = await runJxa(
            runner,
            JXA_CALENDAR_LIST,
            { writableOnly: Boolean(args.writable_only) },
            CALENDAR_JXA_TIMEOUT_MS,
          );
          return okJson(data);
        }),
    );

    server.registerTool(
      "calendar_events",
      {
        description: "List macOS Calendar events within a date window via argv-only JXA.",
        inputSchema: {
          from_iso: z.string().min(1),
          to_iso: z.string().min(1),
          calendar: z.string().min(1).max(128).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "calendar_events",
          async () => {
            const fromIso = assertValidIsoDate(args.from_iso, "from_iso");
            const toIso = assertValidIsoDate(args.to_iso, "to_iso");
            if (args.calendar) {
              assertAllowedName(args.calendar, macos.allow_calendars, "Calendar");
            }
            const data = await runJxa(
              runner,
              JXA_CALENDAR_EVENTS,
              { fromIso, toIso, calendar: args.calendar ?? "", limit: args.limit ?? 30 },
              CALENDAR_JXA_TIMEOUT_MS,
            );
            return okJson(data);
          },
          { blockOnMetadataOnly: true },
        ),
    );

    server.registerTool(
      "calendar_search",
      {
        description: "Search macOS Calendar events in a date window via argv-only JXA.",
        inputSchema: {
          query: z.string().min(1).max(200),
          from_iso: z.string().min(1),
          to_iso: z.string().min(1),
          calendar: z.string().min(1).max(128).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "calendar_search",
          async () => {
            const fromIso = assertValidIsoDate(args.from_iso, "from_iso");
            const toIso = assertValidIsoDate(args.to_iso, "to_iso");
            if (args.calendar) {
              assertAllowedName(args.calendar, macos.allow_calendars, "Calendar");
            }
            const data = await runJxa(
              runner,
              JXA_CALENDAR_SEARCH,
              {
                query: args.query,
                fromIso,
                toIso,
                calendar: args.calendar ?? "",
                limit: args.limit ?? 30,
              },
              CALENDAR_JXA_TIMEOUT_MS,
            );
            return okJson(data);
          },
          { blockOnMetadataOnly: true },
        ),
    );

    if (!ctx.readOnly) {
      server.registerTool(
        "calendar_create",
        {
          description:
            "Create a macOS Calendar event in an allowlisted calendar via argv-only JXA.",
          inputSchema: {
            calendar: z.string().min(1).max(128),
            title: z.string().min(1).max(200),
            start_iso: z.string().min(1),
            end_iso: z.string().min(1),
            all_day: z.boolean().optional(),
            location: z.string().max(200).optional(),
            notes: z.string().max(1000).optional(),
          },
        },
        (args) =>
          runAuditedHostTool(ctx, "calendar_create", async () => {
            assertAllowedName(args.calendar, macos.allow_calendars, "Calendar");
            const startIso = assertValidIsoDate(args.start_iso, "start_iso");
            const endIso = assertValidIsoDate(args.end_iso, "end_iso");
            if (Date.parse(endIso) <= Date.parse(startIso)) {
              throw new Error("end_iso must be after start_iso");
            }
            const data = await runJxa(
              runner,
              JXA_CALENDAR_CREATE,
              {
                calendar: args.calendar,
                title: args.title,
                startIso,
                endIso,
                allDay: Boolean(args.all_day),
                location: args.location ?? "",
                notes: args.notes ?? "",
              },
              CALENDAR_JXA_TIMEOUT_MS,
            );
            return okJson(data);
          }),
      );

      server.registerTool(
        "calendar_update",
        {
          description: "Update a macOS Calendar event via argv-only JXA.",
          inputSchema: {
            id: z.string().min(1).max(256),
            calendar: z.string().min(1).max(128).optional(),
            title: z.string().min(1).max(200).optional(),
            start_iso: z.string().min(1).optional(),
            end_iso: z.string().min(1).optional(),
            location: z.string().max(200).optional(),
            notes: z.string().max(1000).optional(),
          },
        },
        (args) =>
          runAuditedHostTool(ctx, "calendar_update", async () => {
            if (args.calendar) {
              assertAllowedName(args.calendar, macos.allow_calendars, "Calendar");
            }
            const startIso = args.start_iso
              ? assertValidIsoDate(args.start_iso, "start_iso")
              : undefined;
            const endIso = args.end_iso ? assertValidIsoDate(args.end_iso, "end_iso") : undefined;
            const data = await runJxa(
              runner,
              JXA_CALENDAR_UPDATE,
              {
                id: args.id,
                calendar: args.calendar,
                title: args.title,
                startIso,
                endIso,
                location: args.location,
                notes: args.notes,
              },
              CALENDAR_JXA_TIMEOUT_MS,
            );
            return okJson(data);
          }),
      );

      server.registerTool(
        "calendar_delete",
        {
          description: "Delete a macOS Calendar event via argv-only JXA.",
          inputSchema: {
            id: z.string().min(1).max(256),
            calendar: z.string().min(1).max(128).optional(),
          },
        },
        (args) =>
          runAuditedHostTool(ctx, "calendar_delete", async () => {
            if (args.calendar) {
              assertAllowedName(args.calendar, macos.allow_calendars, "Calendar");
            }
            const data = await runJxa(
              runner,
              JXA_CALENDAR_DELETE,
              { id: args.id, calendar: args.calendar },
              CALENDAR_JXA_TIMEOUT_MS,
            );
            return okJson(data);
          }),
      );
    }
  }

  if (macos.reminders) {
    server.registerTool(
      "reminders_list",
      {
        description: "List macOS Reminders via argv-only JXA.",
        inputSchema: {
          list: z.string().min(1).max(128).optional(),
          include_completed: z.boolean().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "reminders_list",
          async () => {
            if (args.list) {
              assertAllowedName(args.list, macos.allow_reminder_lists, "Reminder list");
            }
            const data = await runJxa(runner, JXA_REMINDERS_LIST, {
              list: args.list ?? "",
              includeCompleted: Boolean(args.include_completed),
              limit: args.limit ?? 30,
            });
            return okJson(data);
          },
          { blockOnMetadataOnly: true },
        ),
    );

    if (!ctx.readOnly) {
      server.registerTool(
        "reminders_add",
        {
          description: "Add a macOS Reminder to an allowlisted list via argv-only JXA.",
          inputSchema: {
            list: z.string().min(1).max(128),
            title: z.string().min(1).max(200),
            notes: z.string().max(1000).optional(),
            due_iso: z.string().min(1).optional(),
          },
        },
        (args) =>
          runAuditedHostTool(ctx, "reminders_add", async () => {
            assertAllowedName(args.list, macos.allow_reminder_lists, "Reminder list");
            const dueIso = args.due_iso ? assertValidIsoDate(args.due_iso, "due_iso") : undefined;
            const data = await runJxa(runner, JXA_REMINDERS_ADD, {
              list: args.list,
              title: args.title,
              notes: args.notes ?? "",
              dueIso,
            });
            return okJson(data);
          }),
      );

      server.registerTool(
        "reminders_complete",
        {
          description: "Mark a macOS Reminder completed via argv-only JXA.",
          inputSchema: {
            list: z.string().min(1).max(128),
            id: z.string().min(1).max(256),
          },
        },
        (args) =>
          runAuditedHostTool(ctx, "reminders_complete", async () => {
            assertAllowedName(args.list, macos.allow_reminder_lists, "Reminder list");
            const data = await runJxa(runner, JXA_REMINDERS_COMPLETE, {
              list: args.list,
              id: args.id,
            });
            return okJson(data);
          }),
      );
    }
  }

  if (macos.contacts) {
    server.registerTool(
      "contacts_search",
      {
        description: "Search macOS Contacts via argv-only JXA.",
        inputSchema: {
          query: z.string().min(1).max(200),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "contacts_search",
          async () => {
            const data = await runJxa(runner, JXA_CONTACTS_SEARCH, {
              query: args.query,
              limit: args.limit ?? 20,
            });
            return okJson(data);
          },
          { blockOnMetadataOnly: true },
        ),
    );
  }

  if (macos.notes) {
    server.registerTool(
      "notes_search",
      {
        description: "Search Apple Notes (and optional local Markdown vault) via argv-only JXA.",
        inputSchema: {
          query: z.string().max(200),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "notes_search",
          async () => {
            const limit = args.limit ?? 15;
            const appleNotes = await runJxa(runner, JXA_NOTES_SEARCH, {
              query: args.query,
              limit,
            });
            const vault = macos.notes_vault_dir
              ? await searchVaultNotes(macos.notes_vault_dir, args.query, limit)
              : undefined;
            return okJson(vault ? { apple_notes: appleNotes, vault } : appleNotes);
          },
          { blockOnMetadataOnly: true },
        ),
    );

    if (macos.notes_vault_dir) {
      const vaultDir = macos.notes_vault_dir;
      server.registerTool(
        "notes_read_vault",
        {
          description: "Read a Markdown note strictly confined inside the configured notes vault.",
          inputSchema: {
            path: z.string().min(1).max(256),
          },
        },
        (args) =>
          runAuditedHostTool(
            ctx,
            "notes_read_vault",
            async () => {
              const text = await readVaultNote(vaultDir, args.path);
              return { content: [{ type: "text", text }] };
            },
            { blockOnMetadataOnly: true },
          ),
      );
    }

    if (!ctx.readOnly) {
      server.registerTool(
        "notes_append",
        {
          description: "Append text to an Apple Note in the given folder via argv-only JXA.",
          inputSchema: {
            folder: z.string().min(1).max(128),
            title: z.string().min(1).max(200),
            text: z.string().min(1).max(4000),
          },
        },
        (args) =>
          runAuditedHostTool(ctx, "notes_append", async () => {
            const data = await runJxa(runner, JXA_NOTES_APPEND, {
              folder: args.folder,
              title: args.title,
              text: args.text,
            });
            return okJson(data);
          }),
      );
    }
  }

  if (macos.mail) {
    server.registerTool(
      "mail_list",
      {
        description: "List recent Apple Mail inbox messages via argv-only JXA.",
        inputSchema: {
          unread_only: z.boolean().optional(),
          query: z.string().max(200).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "mail_list",
          async () => {
            const data = await runJxa(runner, JXA_MAIL_LIST, {
              unreadOnly: Boolean(args.unread_only),
              query: args.query ?? "",
              limit: args.limit ?? 20,
            });
            return okJson(data);
          },
          { blockOnMetadataOnly: true },
        ),
    );

    server.registerTool(
      "mail_read",
      {
        description: "Read one Apple Mail inbox message by messageId via argv-only JXA.",
        inputSchema: {
          id: z.string().min(1).max(256),
          max_chars: z.number().int().min(100).max(8000).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "mail_read",
          async () => {
            const data = await runJxa(runner, JXA_MAIL_READ, {
              id: args.id,
              maxChars: args.max_chars ?? 4000,
            });
            return okJson(data);
          },
          { blockOnMetadataOnly: true },
        ),
    );
  }

  if (macos.imessage_read) {
    server.registerTool(
      "imessage_recent",
      {
        description: "Read recent iMessages strictly read-only from Messages chat.db.",
        inputSchema: {
          handle: z.string().min(1).max(128).optional(),
          query: z.string().min(1).max(200).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(
          ctx,
          "imessage_recent",
          async () => {
            const rows = queryRecentIMessages(chatDbPath, args);
            return okJson(rows);
          },
          { blockOnMetadataOnly: true },
        ),
    );
  }

  if (macos.imessage_send && !ctx.readOnly) {
    server.registerTool(
      "imessage_send",
      {
        description: "Send an iMessage via argv-only JXA.",
        inputSchema: {
          to: z.string().min(2).max(128),
          text: z.string().min(1).max(1000),
        },
      },
      (args) =>
        runAuditedHostTool(ctx, "imessage_send", async () => {
          const to = args.to.trim();
          if (!RECIPIENT_RE.test(to) || to.startsWith("-")) {
            throw new Error(`Invalid iMessage recipient: "${args.to}"`);
          }
          const data = await runJxa(runner, JXA_IMESSAGE_SEND, {
            to,
            text: args.text,
          });
          return okJson(data);
        }),
    );
  }
}
