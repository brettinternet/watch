/**
 * Mail sources. `apple` reads Mail.app's inboxes locally through scripts/mail-apple (JXA, read
 * only). `outlook` reads the inbox rendered in a Chrome already signed in to Outlook on the web,
 * over the DevTools protocol: it evaluates a reader in the open tab and maps the visible rows,
 * so no credentials are handled and it no-ops when that tab isn't open. Message text is untrusted.
 */
import { join, resolve } from "node:path";
import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { fetchJson } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import { type CollectCtx, readState, type Signal, writeState } from "../signal";
import type { Resolver } from "../resolver";

const MailCommon = {
  unread_only: z.boolean().default(true), // only unread mail; bounds how much is read each run
  max_messages: z.number().int().positive().default(30),
  ...CommonSourceFields,
};
export const appleMailConfigSchema = z
  .object({ client: z.literal("apple"), ...MailCommon })
  .strict();
export type AppleMailSource = z.infer<typeof appleMailConfigSchema>;
export const outlookMailConfigSchema = z
  .object({
    client: z.literal("outlook"),
    url: z.url().default("https://outlook.cloud.microsoft/mail/"), // the signed-in tab to read
    cdp: z.url().default("http://127.0.0.1:9222"), // Chrome DevTools endpoint
    ...MailCommon,
  })
  .strict();
export type OutlookMailSource = z.infer<typeof outlookMailConfigSchema>;
export const mailConfigSchema = z.discriminatedUnion("client", [
  appleMailConfigSchema,
  outlookMailConfigSchema,
]);
export type MailSource = z.infer<typeof mailConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    mail: MailSource;
  }
}

const APPLE_SCRIPT = resolve(import.meta.dir, "../../../scripts/mail-apple");
const APPLE_TIMEOUT = 30_000;
const FUTURE_SKEW = 5 * 60_000;
const SEEN_RETENTION_MS = 7 * 24 * 60 * 60_000;

export function collectMail(
  name: string,
  source: MailSource,
  ctx: CollectCtx,
  opts?: { onRead?: () => void },
): Promise<Signal[]> {
  return source.client === "apple"
    ? collectAppleMail(name, source, opts?.onRead)
    : collectOutlook(name, source, ctx, Date.now(), opts?.onRead);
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
  snippet?: string;
};

/** One full-body message read from scripts/mail-apple --id. */
export type AppleBodyRow = {
  id: string;
  subject: string;
  sender: string;
  date: string;
  unread: boolean;
  body: string;
};

export function appleToSignals(name: string, rows: AppleRow[]): Signal[] {
  return rows.flatMap((r) => {
    const when = Date.parse(r.date);
    if (Number.isNaN(when) || !r.id) return [];
    const { name: author, email } = parseSender(r.sender);
    const subject = r.subject || "(no subject)";
    const snippet = r.snippet?.replace(/\s+/g, " ").trim();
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
        text: snippet ? `${subject} — ${snippet}` : subject,
      },
    ];
  });
}

export function appleBodyToSignal(name: string, row: AppleBodyRow | null): Signal[] {
  if (!row || !row.id) return [];
  const when = Date.parse(row.date);
  const body = row.body?.replace(/\s+/g, " ").trim();
  if (Number.isNaN(when) || !body) return [];
  const { name: author, email } = parseSender(row.sender);
  const subject = row.subject || "(no subject)";
  return [
    {
      // Distinct from `${name}:${row.id}` so verify's seen-key dedupe keeps the fuller body.
      key: `${name}:${row.id}:body`,
      source: name,
      kind: "mail",
      channel: "Inbox",
      ts: (when / 1000).toFixed(3),
      time: new Date(when).toISOString(),
      author: author || row.sender || "unknown",
      ...(email ? { email } : {}),
      text: `${subject} — ${body}`,
    },
  ];
}

async function runAppleMail(args: string[]): Promise<string> {
  const proc = Bun.spawn(["osascript", "-l", "JavaScript", APPLE_SCRIPT, ...args], {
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
  return stdout.trim();
}

async function collectAppleMail(
  name: string,
  source: AppleMailSource,
  onRead?: () => void,
): Promise<Signal[]> {
  const args = ["--limit", String(source.max_messages)];
  if (source.unread_only) args.push("--unread-only");
  const out = await runAppleMail(args);
  const signals = appleToSignals(name, out ? (JSON.parse(out) as AppleRow[]) : []);
  onRead?.();
  return signals;
}

async function fetchAppleMailBody(
  name: string,
  messageId: string,
  maxChars: number,
): Promise<Signal[]> {
  const out = await runAppleMail(["--id", messageId, "--max-chars", String(maxChars)]);
  return appleBodyToSignal(name, out ? (JSON.parse(out) as AppleBodyRow | null) : null);
}

/** Looks up a fuller plain-text body for an Apple Mail item when triage asks for `"mail"`. */
export const resolveMail: Resolver = (want, item, cfg) => {
  if (want !== "mail") return [];
  const id = item.ids.findLast((id) => {
    const s = item.at(id);
    return s?.kind === "mail" && cfg.collectors.mail[s.source]?.client === "apple";
  });
  const signal = id && item.at(id);
  if (!id || !signal) return [];
  const prefix = `${signal.source}:`;
  const messageId = signal.key.startsWith(prefix) ? signal.key.slice(prefix.length) : "";
  if (!messageId) return [];
  return [
    {
      for: id,
      label: `mail of ${id}`,
      fetch: () => fetchAppleMailBody(signal.source, messageId, cfg.standalone_triage.max_text),
    },
  ];
};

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
    for (let i = 0; i < 7; i++, at.setDate(at.getDate() - 1)) {
      if (at.getDay() === want) {
        hm(+m[2]!, +m[3]!, m[4]!, at);
        if (at.getTime() > now + FUTURE_SKEW) at.setDate(at.getDate() - 7);
        return at.getTime();
      }
    }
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
  onRead?: () => void,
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
  onRead?.();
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

export const mailCollector: CollectorModule<MailSource> = {
  kind: "mail",
  configSchema: mailConfigSchema,
  async collect(ctx) {
    const signals = await collectMail(
      ctx.instance,
      ctx.config,
      {
        stateDir: ctx.stateDir,
        env: ctx.env,
        since: ctx.since,
        vips: new Set(ctx.vips),
        httpCache: ctx.httpCache,
      },
      { onRead: () => ctx.hooks?.onMailRead?.(ctx.instance) },
    );
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `mail/${ctx.instance}`;
    if (ctx.config.client === "apple") {
      return [{ status: "ok", name, detail: "apple · reads Mail.app inboxes" }];
    }
    try {
      const res = await fetch(`${ctx.config.cdp}/json/version`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (res.ok)
        return [{ status: "ok", name, detail: `outlook · DevTools at ${ctx.config.cdp}` }];
      return [{ status: "warn", name, detail: `outlook · ${ctx.config.cdp} HTTP ${res.status}` }];
    } catch {
      return [
        {
          status: "warn",
          name,
          detail: `outlook · ${ctx.config.cdp} not reachable; start Chrome with --remote-debugging-port and open ${ctx.config.url}`,
        },
      ];
    }
  },
};

collectorRegistry.register(mailCollector);
