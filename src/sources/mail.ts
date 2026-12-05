/**
 * Mail sources. `apple` reads Mail.app's inboxes locally through scripts/mail-apple (JXA, read
 * only). `outlook` reads the inbox rendered in a Chrome already signed in to Outlook on the web,
 * over the DevTools protocol: it evaluates a reader in the open tab and maps the visible rows,
 * so no credentials are handled and it no-ops when that tab isn't open. Message text is untrusted.
 */
import { join, resolve } from "node:path";
import type { AppleMailSource, MailSource, OutlookMailSource } from "../config";
import { fetchJson } from "../http";
import { type CollectCtx, readState, type Signal, writeState } from "../signal";

const APPLE_SCRIPT = resolve(import.meta.dir, "../../scripts/mail-apple");
const APPLE_TIMEOUT = 30_000;
const FUTURE_SKEW = 5 * 60_000;
const SEEN_RETENTION_MS = 7 * 24 * 60 * 60_000;

export function collectMail(name: string, source: MailSource, ctx: CollectCtx): Promise<Signal[]> {
  return source.client === "apple"
    ? collectAppleMail(name, source)
    : collectOutlook(name, source, ctx, Date.now());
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
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: APPLE_TIMEOUT,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    const err =
      stderr.trim() || (proc.killed ? `timed out after ${APPLE_TIMEOUT}ms` : `exit ${code}`);
    throw new Error(`mail-apple: ${err}`);
  }
  const out = stdout.trim();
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
 * Best-effort epoch ms for an Outlook list time label, relative to `now`: "3:45 PM" is today (or
 * yesterday when it would land in the future, e.g. just after midnight before Outlook relabels),
 * "Mon 3:45 PM" the most recent that weekday, and an absolute date is parsed directly. Returns
 * undefined when it can't; the caller then stabilizes it with a first-seen timestamp.
 */
export function parseOutlookTime(label: string, now: number): number | undefined {
  const t = label?.trim();
  if (!t) return undefined;
  const hm = (h: number, min: number, pm: string, at: Date) => {
    at.setHours((h % 12) + (/pm/i.test(pm) ? 12 : 0), min, 0, 0);
    return at;
  };
  let m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(t);
  if (m) {
    const at = hm(+m[1]!, +m[2]!, m[3]!, new Date(now));
    if (at.getTime() > now + FUTURE_SKEW) at.setDate(at.getDate() - 1);
    return at.getTime();
  }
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

/** Stream id → epoch ms first seen, stabilizing Outlook rows whose timeText can't be parsed. */
export type SeenTimes = Record<string, number>;

export function rowsToSignals(
  name: string,
  rows: OutlookRow[],
  now: number,
  seen: SeenTimes = {},
): Signal[] {
  return rows.flatMap((r) => {
    if (!r.text) return [];
    // A stable per-message id keyed as the cursor stream, so reordering the list never re-triages.
    const id = r.id || `${r.sender}\0${r.text.slice(0, 80)}`;
    const when = parseOutlookTime(r.timeText, now) ?? (seen[id] ??= now);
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

type EvalResult = { ok: true; value: unknown } | { ok: false; reason: string };

/** Evaluates `expression` in the first page target `matches` accepts, or returns a diagnostic
 * reason it can't — Chrome down, tab closed, timeout, or an eval error. The source is only read
 * when Outlook is already open, so unavailability is logged as a warning and never fails the run. */
async function evaluate(
  cdp: string,
  matches: (url: string) => boolean,
  expression: string,
  configuredUrl: string,
): Promise<EvalResult> {
  let targets: Target[];
  try {
    targets = await fetchJson<Target[]>(`${cdp}/json`, {}, { retries: 0 });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: `Chrome DevTools unreachable at ${cdp} (${detail})` };
  }
  const page = targets.find((t) => t.type === "page" && matches(t.url) && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) {
    return { ok: false, reason: `no Outlook tab open matching ${configuredUrl}` };
  }
  return await new Promise<EvalResult>((resolve) => {
    let settled = false;
    const ws = new WebSocket(page.webSocketDebuggerUrl!);
    const done = (res: EvalResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(res);
    };
    const timer = setTimeout(
      () => done({ ok: false, reason: "timed out evaluating in Outlook tab" }),
      15_000,
    );
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== 1) return;
      if (msg.error || msg.result?.result?.subtype === "error") {
        const detail = msg.error?.message ?? msg.result?.result?.description ?? "evaluation error";
        done({ ok: false, reason: `Outlook tab evaluation failed (${detail})` });
        return;
      }
      done({ ok: true, value: msg.result?.result?.value });
    };
    ws.onerror = () => done({ ok: false, reason: "WebSocket error talking to Outlook tab" });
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
  ctx: CollectCtx,
  now: number,
): Promise<Signal[]> {
  const res = await evaluate(
    source.cdp,
    (u) => isOutlookTab(u, source.url),
    reader(source.max_messages, source.unread_only),
    source.url,
  );
  if (!res.ok) {
    console.warn(`mail/${name}: ${res.reason}`);
    return [];
  }
  if (!Array.isArray(res.value)) {
    console.warn(`mail/${name}: unexpected Outlook reader result`);
    return [];
  }
  const seenPath = join(ctx.stateDir, `outlook-seen-${name}.json`);
  const seen = readState<SeenTimes>(seenPath);
  const before = Object.keys(seen).length;
  const signals = rowsToSignals(name, res.value as OutlookRow[], now, seen);
  const active = new Set(signals.map((s) => s.stream!));
  const sinceMs = Date.parse(ctx.since);
  const cutoff = Math.min(now - SEEN_RETENTION_MS, Number.isNaN(sinceMs) ? now : sinceMs);
  const next: SeenTimes = {};
  for (const [id, at] of Object.entries(seen)) {
    if (active.has(id) || at >= cutoff) next[id] = at;
  }
  if (Object.keys(next).length || before) writeState(seenPath, next);
  return signals;
}
