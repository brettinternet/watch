/**
 * Mail sources. `apple` reads Mail.app's inboxes locally through scripts/mail-apple (JXA, read
 * only). `outlook` reads the inbox rendered in a Chrome already signed in to Outlook on the web,
 * over the DevTools protocol: it evaluates a reader in the open tab and maps the visible rows,
 * so no credentials are handled and it no-ops when that tab isn't open. Message text is untrusted.
 */
import { resolve } from "node:path";
import type { AppleMailSource, MailSource, OutlookMailSource } from "../config";
import { fetchJson } from "../http";
import type { CollectCtx, Signal } from "../signal";

const APPLE_SCRIPT = resolve(import.meta.dir, "../../scripts/mail-apple");

export function collectMail(name: string, source: MailSource, ctx: CollectCtx): Promise<Signal[]> {
  return source.client === "apple"
    ? collectAppleMail(name, source)
    : collectOutlook(name, source, Date.now());
}

/** "Display Name <addr@host>" → its name and lowercased address, so `vips` can match by email. */
export function parseSender(raw: string): { name: string; email?: string } {
  const s = raw.trim();
  const m = /^(.*?)<([^>]+)>$/.exec(s);
  if (m) {
    const email = m[2]!.trim().toLowerCase();
    return { name: m[1]!.trim().replace(/^"|"$/g, "").trim() || email, email };
  }
  return s.includes("@") ? { name: s, email: s.toLowerCase() } : { name: s };
}

// --- Apple Mail ---

/** One inbox message from scripts/mail-apple. */
export type AppleRow = {
  id: string;
  subject: string;
  sender: string;
  date: string;
  unread: boolean;
};

export function appleToSignals(name: string, rows: AppleRow[]): Signal[] {
  return rows.flatMap((r) => {
    const when = Date.parse(r.date);
    if (Number.isNaN(when) || !r.id) return [];
    const { name: author, email } = parseSender(r.sender);
    return [
      {
        key: `${name}:${r.id}`,
        source: name,
        kind: "mail",
        channel: "Inbox",
        ts: (when / 1000).toFixed(3),
        time: new Date(when).toISOString(),
        author: author || r.sender || "unknown",
        ...(email ? { email } : {}),
        text: r.subject || "(no subject)",
      },
    ];
  });
}

async function collectAppleMail(name: string, source: AppleMailSource): Promise<Signal[]> {
  const argv = [
    "osascript",
    "-l",
    "JavaScript",
    APPLE_SCRIPT,
    "--limit",
    String(source.max_messages),
  ];
  if (source.unread_only) argv.push("--unread-only");
  const p = Bun.spawnSync(argv, { stdin: "ignore" });
  if (p.exitCode !== 0) {
    const err = p.stderr.toString().trim() || `exit ${p.exitCode}`;
    throw new Error(`mail-apple: ${err}`);
  }
  const out = p.stdout.toString().trim();
  return appleToSignals(name, out ? (JSON.parse(out) as AppleRow[]) : []);
}

// --- Outlook on the web (Chrome DevTools) ---

/** One inbox row read from the Outlook web DOM. */
export type OutlookRow = {
  id: string;
  sender: string;
  text: string;
  timeText: string;
  unread: boolean;
};

/** Reads up to `limit` message rows from the open Outlook tab; returns OutlookRow[] as JSON-safe values. */
const reader = (limit: number, unreadOnly: boolean) => `(() => {
  const LIMIT = ${limit}, UNREAD = ${unreadOnly};
  const list = document.querySelector('[role="listbox"]') || document;
  const out = [];
  for (const r of list.querySelectorAll('[role="option"]')) {
    const aria = r.getAttribute('aria-label') || '';
    const unread = /unread/i.test(aria) || !!r.querySelector('[aria-label*="nread" i]');
    if (UNREAD && aria && !unread) continue;
    const id = r.getAttribute('data-convid') || r.getAttribute('data-item-id') || r.id || '';
    const spans = [...r.querySelectorAll('span')].map((s) => (s.textContent || '').trim()).filter(Boolean);
    const timeRe = /^(?:\\d{1,2}:\\d{2}\\s*(?:AM|PM)|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[^,]*|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}|\\w{3,}\\s+\\d{1,2}(?:,\\s*\\d{4})?)$/i;
    let timeText = '';
    for (const s of spans) if (timeRe.test(s)) { timeText = s; break; }
    out.push({ id, sender: spans[0] || '', text: (r.innerText || '').replace(/\\s+/g, ' ').trim(), timeText, unread });
    if (out.length >= LIMIT) break;
  }
  return out;
})()`;

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * Best-effort epoch ms for an Outlook list time label, relative to `now`: "3:45 PM" is today,
 * "Mon 3:45 PM" the most recent that weekday, and an absolute date is parsed directly. Returns
 * undefined when it can't; the caller then falls back to the collection time.
 */
export function parseOutlookTime(label: string, now: number): number | undefined {
  const t = label?.trim();
  if (!t) return undefined;
  const hm = (h: number, min: number, pm: string, at: Date) => {
    at.setHours((h % 12) + (/pm/i.test(pm) ? 12 : 0), min, 0, 0);
    return at;
  };
  let m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(t);
  if (m) return hm(+m[1]!, +m[2]!, m[3]!, new Date(now)).getTime();
  m = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(t);
  if (m) {
    const want = WEEKDAYS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    const at = new Date(now);
    for (let i = 0; i < 7; i++, at.setDate(at.getDate() - 1))
      if (at.getDay() === want) return hm(+m[2]!, +m[3]!, m[4]!, at).getTime();
  }
  const abs = Date.parse(t);
  return Number.isNaN(abs) ? undefined : abs;
}

export function rowsToSignals(name: string, rows: OutlookRow[], now: number): Signal[] {
  return rows.flatMap((r) => {
    if (!r.text) return [];
    // A stable per-message id keyed as the cursor stream, so reordering the list never re-triages.
    const id = r.id || `${r.sender}\0${r.text.slice(0, 80)}`;
    const when = parseOutlookTime(r.timeText, now) ?? now;
    return [
      {
        key: `${name}:${id}`,
        source: name,
        kind: "mail",
        channel: "Inbox",
        stream: id,
        ts: (when / 1000).toFixed(3),
        time: new Date(when).toISOString(),
        author: r.sender || "unknown",
        text: r.text,
      },
    ];
  });
}

type Target = { type: string; url: string; webSocketDebuggerUrl?: string };

// Microsoft is migrating Outlook on the web from outlook.office.com to outlook.cloud.microsoft; a
// signed-in tab lands on either, so match the known mail hosts as well as the configured URL.
const OUTLOOK_HOSTS = new Set([
  "outlook.office.com",
  "outlook.office365.com",
  "outlook.live.com",
  "outlook.cloud.microsoft",
]);

/** Whether a tab URL is the Outlook mail app: the configured URL, or any known Outlook mail host. */
export function isOutlookTab(url: string, configured: string): boolean {
  if (url.startsWith(configured)) return true;
  try {
    const u = new URL(url);
    return OUTLOOK_HOSTS.has(u.host) && u.pathname.startsWith("/mail");
  } catch {
    return false;
  }
}

/** Evaluates `expression` in the first page target `matches` accepts, or undefined for any reason it
 * can't — Chrome down, tab closed, timeout, or an eval error. The source is only read when Outlook
 * is already open, so unavailability is expected and never fails the run. */
async function evaluate(
  cdp: string,
  matches: (url: string) => boolean,
  expression: string,
): Promise<unknown> {
  let targets: Target[];
  try {
    targets = await fetchJson<Target[]>(`${cdp}/json`);
  } catch {
    return undefined;
  }
  const page = targets.find((t) => t.type === "page" && matches(t.url) && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) return undefined;
  return await new Promise((resolve) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl!);
    const done = (value: unknown) => {
      clearTimeout(timer);
      ws.close();
      resolve(value);
    };
    const timer = setTimeout(() => done(undefined), 15_000);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== 1) return;
      done(
        msg.error || msg.result?.result?.subtype === "error"
          ? undefined
          : msg.result?.result?.value,
      );
    };
    ws.onerror = () => done(undefined);
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true, awaitPromise: true },
        }),
      );
  });
}

async function collectOutlook(
  name: string,
  source: OutlookMailSource,
  now: number,
): Promise<Signal[]> {
  const value = await evaluate(
    source.cdp,
    (u) => isOutlookTab(u, source.url),
    reader(source.max_messages, source.unread_only),
  );
  if (!Array.isArray(value)) return [];
  return rowsToSignals(name, value as OutlookRow[], now);
}
