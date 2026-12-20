/**
 * Daily agenda: opens the Outlook Calendar app's Home tab in configured Slack sources,
 * reads today's or a target date's events from its blocks, and optionally sends one
 * notification. Exit codes match main.ts: 0 notified/found, 78 (Noon noop) no meetings,
 * 1 failure.
 */
import { resolve } from "node:path";
import "../collectors/registry";
import {
  effectiveEgress,
  type EgressMode,
  loadConfig,
  type RelayEgress,
  workDay,
} from "../core/config";
import { hasActiveEgress, resolveEgressMode, scrubText } from "../core/egress";
import { readLease } from "../core/lease";
import { clip } from "./llm";
import { notify, tellArgv } from "./notify";
import { directWebApiAllowed, type WebApi, webApi } from "../collectors/sources/slack";

const NOOP = 78;
const OUTLOOK_CALENDAR = "AFV5ECLBZ"; // Slack's app ID, the same in every workspace
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

type BlockElement = {
  type?: string;
  action_id?: string;
  url?: string;
  text?: { text?: string };
};
export type Block = {
  type: string;
  block_id?: string;
  text?: { text?: string };
  accessory?: { type?: string };
  elements?: BlockElement[];
};
type View = { hash: string; bot_id?: string; blocks: Block[] };
export type Meeting = {
  title: string;
  start?: Date;
  end?: Date;
  calendar?: string;
  response?: string;
  url?: string;
  joinUrl?: string;
  source?: string;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const epochs = (text: string) =>
  [...text.matchAll(/<!date\^(\d+)\^/g)].map((m) => new Date(Number(m[1]) * 1000));

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

const unescape = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Parses a strict YYYY-MM-DD calendar date into local noon to avoid DST/midnight edge cases. */
export function parseIsoDate(input: string): Date | undefined {
  const m = ISO_DATE_RE.exec(input.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return undefined;
  }
  return d;
}

/** Formats a Date as YYYY-MM-DD in local time. */
export function formatLocalDate(d: Date): string {
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** The events on a Home tab render: sections with an event menu, `*<link|Title>* (_calendar_)`
 * on the first line, `<!date^start^…>-<!date^end^…>` on the second, optional `*Going?* <status>`,
 * and optional following `actions` block with a join-meeting link button. */
export function meetings(blocks: Block[], source?: string): Meeting[] {
  const out: Meeting[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.type !== "section" || b.accessory?.type !== "overflow" || !b.text?.text) continue;
    const [head = "", ...rest] = b.text.text.split("\n");
    const linkMatch = head.match(/<(https?:\/\/[^|>]+)\|([^>]*)>/);
    const label =
      linkMatch?.[2] ?? head.match(/<[^|>]*\|([^>]*)>/)?.[1] ?? head.replace(/\(_[^)]*_\)/, "");
    const calendarMatch = head.match(/\(_([^)]+)_\)/);
    const restText = rest.join("\n");
    const [start, end] = epochs(restText);
    const responseMatch = restText.match(/\*Going\?\*\s*([^\n]+)/i);

    // Join-meeting button (e.g. Zoom/Teams) lives in the actions block directly below the event.
    const next = blocks[i + 1];
    const joinBtn =
      next?.type === "actions"
        ? next.elements?.find((el) => el.type === "button" && typeof el.url === "string" && el.url)
        : undefined;

    const item: Meeting = {
      title: unescape(label.replace(/[*_]/g, "")).trim() || "(no title)",
      start,
      end,
    };
    const calendar = calendarMatch?.[1] ? unescape(calendarMatch[1]).trim() : "";
    if (calendar) item.calendar = calendar;
    const response = responseMatch?.[1] ? unescape(responseMatch[1]).trim() : "";
    if (response) item.response = response;
    if (linkMatch?.[1]) item.url = unescape(linkMatch[1]);
    if (joinBtn?.url) item.joinUrl = unescape(joinBtn.url);
    if (source) item.source = source;
    out.push(item);
  }
  return out.sort((a, b) => (a.start?.getTime() ?? 0) - (b.start?.getTime() ?? 0));
}

function findDatepicker(blocks: Block[]): { blockId: string; actionId: string } | undefined {
  for (const b of blocks) {
    if (b.type !== "actions" || !b.block_id || !b.elements) continue;
    const picker = b.elements.find((e) => e.type === "datepicker" && e.action_id);
    if (picker?.action_id) return { blockId: b.block_id, actionId: picker.action_id };
  }
  return undefined;
}

/**
 * Fetches Outlook Calendar Home tab blocks for `targetDate`.
 * For today, dispatches `apps.home.dispatchOpenEvent`; for any other date, drives the Home tab's
 * Block Kit `datepicker` via `blocks.actions` and restores the tab to Today afterward.
 * Returns `undefined` when this workspace does not have Outlook Calendar installed.
 */
export async function agendaBlocks(
  api: WebApi,
  targetDate: Date,
  opts?: { now?: Date; sleep?: (ms: number) => Promise<void> },
): Promise<Block[] | undefined> {
  const now = opts?.now ?? new Date();
  const sleep = opts?.sleep ?? ((ms: number) => Bun.sleep(ms));
  const profile = await api("apps.profile.get", { app: OUTLOOK_CALENDAR }).catch((e) => {
    if (message(e).endsWith("app_not_found")) return undefined;
    throw e;
  });
  const bot = profile?.app_profile?.bot_user?.id;
  if (!profile?.app_profile?.is_installed || !bot) return undefined;

  const { channel } = await api("conversations.open", { users: bot, return_im: "true" });
  const info = await api("conversations.info", { channel: channel.id, return_app_home: "true" });
  const viewId: string | undefined = info.app_home?.home_view_id;
  if (!viewId) throw new Error("Outlook Calendar has no Home tab; open it once in Slack");
  const teamId: string = info.app_home.app_installed_team_id;

  const targetStr = formatLocalDate(targetDate);
  if (sameDay(targetDate, now)) {
    const before: string | undefined = info.home_view?.hash;
    await api("apps.home.dispatchOpenEvent", {
      id: channel.id,
      type: "home",
      service_team_id: teamId,
    });
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const { view }: { view: View } = await api("views.get", { view_id: viewId });
      const [shown] = epochs(view.blocks.find((b) => b.type === "section")?.text?.text ?? "");
      if (view.hash !== before && shown && sameDay(shown, targetDate)) return view.blocks;
    }
    throw new Error("Outlook Calendar didn't publish today's Home tab within 20s");
  }

  let { view: current }: { view: View } = await api("views.get", { view_id: viewId });
  let picker = findDatepicker(current.blocks);
  if (!picker) {
    await api("apps.home.dispatchOpenEvent", {
      id: channel.id,
      type: "home",
      service_team_id: teamId,
    });
    for (let i = 0; i < 8 && !picker; i++) {
      await sleep(1000);
      ({ view: current } = await api("views.get", { view_id: viewId }));
      picker = findDatepicker(current.blocks);
    }
  }
  if (!picker) {
    throw new Error("Outlook Calendar Home tab has no datepicker control");
  }

  const before = current.hash;
  await api("blocks.actions", {
    actions: JSON.stringify([
      {
        type: "datepicker",
        block_id: picker.blockId,
        action_id: picker.actionId,
        selected_date: targetStr,
      },
    ]),
    container: JSON.stringify({ type: "view", view_id: viewId }),
    service_id: current.bot_id ?? OUTLOOK_CALENDAR,
    service_team_id: teamId,
    client_token: `web-${Date.now()}`,
  });

  try {
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const { view }: { view: View } = await api("views.get", { view_id: viewId });
      const [shown] = epochs(view.blocks.find((b) => b.type === "section")?.text?.text ?? "");
      if (view.hash !== before && shown && sameDay(shown, targetDate)) return view.blocks;
    }
    throw new Error(`Outlook Calendar didn't publish Home tab for ${targetStr} within 20s`);
  } finally {
    // Restore the user's Slack Home tab back to Today so it isn't left parked on a future date.
    await api("apps.home.dispatchOpenEvent", {
      id: channel.id,
      type: "home",
      service_team_id: teamId,
    }).catch(() => {});
  }
}

const hhmm = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function normalizeSourceName(raw: string): string {
  return raw.startsWith("slack/") ? raw.slice("slack/".length) : raw;
}

export type AgendaArgs = {
  dryRun: boolean;
  json: boolean;
  date?: string;
  source?: string;
};

const USAGE =
  "usage: bun src/agenda.ts [--dry-run] [--json] [--date YYYY-MM-DD] [--source <slack-source>]";

export function parseAgendaArgs(args: string[]): AgendaArgs | { error: string } {
  let dryRun = false;
  let json = false;
  let date: string | undefined;
  let source: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--date" || a.startsWith("--date=")) {
      const value = a === "--date" ? args[++i] : a.slice("--date=".length);
      if (!value || !parseIsoDate(value)) {
        return { error: `invalid --date "${value ?? ""}" (expected YYYY-MM-DD)` };
      }
      date = value;
    } else if (a === "--source" || a.startsWith("--source=")) {
      const value = a === "--source" ? args[++i] : a.slice("--source=".length);
      if (!value?.trim()) {
        return { error: "missing value for --source" };
      }
      source = normalizeSourceName(value.trim());
    } else {
      return { error: USAGE };
    }
  }
  return {
    dryRun,
    json,
    ...(date ? { date } : {}),
    ...(source ? { source } : {}),
  };
}

export type AgendaResult = {
  date: string;
  sources: string[];
  meetings: Meeting[];
};

export type FetchAgendaOptions = {
  root?: string;
  date?: string;
  source?: string;
  now?: Date;
  env?: Record<string, string | undefined>;
  fetchBlocks?: (source: string, targetDate: Date) => Promise<Block[] | undefined>;
};

function applyAgendaEgress(
  m: Meeting,
  mode: EgressMode | undefined,
  egress?: RelayEgress,
): Meeting {
  if (mode === "metadata_only") {
    const { calendar: _c, url: _u, joinUrl: _j, ...rest } = m;
    return { ...rest, title: "Meeting" };
  }
  if (mode !== "scrub_local") return m;
  const out: Meeting = { ...m, title: scrubText(m.title, egress).text };
  if (m.calendar) out.calendar = scrubText(m.calendar, egress).text;
  if (m.response) out.response = scrubText(m.response, egress).text;
  return out;
}

/**
 * Fetches Outlook Calendar meetings for `opts.date` (default: today) from one or all configured
 * Slack sources with direct web API enabled. Used by both CLI (`runAgenda`) and `watch-mcp.ts`.
 */
export async function fetchAgenda(opts: FetchAgendaOptions = {}): Promise<AgendaResult> {
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const targetDate = opts.date ? parseIsoDate(opts.date) : now;
  if (!targetDate) {
    throw new Error(`invalid date "${opts.date}" (expected YYYY-MM-DD)`);
  }
  const dateStr = formatLocalDate(targetDate);
  const cfg = loadConfig(root);
  const configured = Object.keys(cfg.collectors.slack);
  const allowed = configured.filter((name) => directWebApiAllowed(name, env));

  let targetSources: string[];
  if (opts.source) {
    const name = normalizeSourceName(opts.source.trim());
    if (!configured.includes(name)) {
      throw new Error(
        `unknown Slack source "${name}" (configured: ${configured.join(", ") || "none"})`,
      );
    }
    if (!allowed.includes(name)) {
      throw new Error(
        `Slack source "${name}" does not have direct web API enabled (available: ${allowed.join(", ") || "none"})`,
      );
    }
    targetSources = [name];
  } else {
    targetSources = allowed;
  }

  const egress = effectiveEgress(cfg.node);
  const modes = new Map<string, EgressMode>();
  if (hasActiveEgress(egress)) {
    targetSources = targetSources.filter((name) => {
      const mode = resolveEgressMode(egress, { kind: "slack", source: name });
      modes.set(name, mode);
      return mode !== "block";
    });
  }

  if (targetSources.length === 0) {
    return { date: dateStr, sources: [], meetings: [] };
  }

  const readBlocks =
    opts.fetchBlocks ?? ((name: string, d: Date) => agendaBlocks(webApi(name, env), d, { now }));

  const installedSources: string[] = [];
  const allMeetings: Meeting[] = [];
  for (const name of targetSources) {
    const blocks = await readBlocks(name, targetDate);
    if (!blocks) continue;
    installedSources.push(name);
    allMeetings.push(
      ...meetings(blocks, name).map((m) => applyAgendaEgress(m, modes.get(name), egress)),
    );
  }
  if (installedSources.length === 0) {
    throw new Error(`Outlook Calendar isn't installed in slack/${targetSources.join(", ")}`);
  }

  allMeetings.sort((a, b) => (a.start?.getTime() ?? 0) - (b.start?.getTime() ?? 0));
  return { date: dateStr, sources: installedSources, meetings: allMeetings };
}

export async function runAgenda(opts: {
  dryRun: boolean;
  json?: boolean;
  date?: string;
  source?: string;
  root?: string;
  now?: Date;
  env?: Record<string, string | undefined>;
  fetchBlocks?: (source: string, targetDate: Date) => Promise<Block[] | undefined>;
  notifyFn?: typeof notify;
}): Promise<number> {
  const { dryRun, json = false } = opts;
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const env = opts.env ?? process.env;
  const cfg = loadConfig(root);
  const now = opts.now ?? new Date();
  const noop = (reason: string) => {
    if (json) console.log("[]");
    else console.log(reason);
    return NOOP;
  };

  // Explicit --date queries bypass work_hours so weekends/off-days can be inspected on demand.
  if (
    !opts.date &&
    cfg.standalone_triage.work_hours &&
    !workDay(cfg.standalone_triage.work_hours, now)
  ) {
    return noop("not a work day; skipping");
  }
  const sources = Object.keys(cfg.collectors.slack);
  if (sources.length === 0 && !opts.source) return noop("no slack source; skipping");

  const allowed = sources.filter((name) => directWebApiAllowed(name, env));
  if (allowed.length === 0 && !opts.source) {
    return noop("no slack source with direct web API enabled; skipping");
  }

  const result = await fetchAgenda({
    root,
    date: opts.date,
    source: opts.source,
    now,
    env,
    fetchBlocks: opts.fetchBlocks,
  });

  const isToday = result.date === formatLocalDate(now);
  const dayLabel = isToday ? "today" : `on ${result.date}`;
  const list = result.meetings;
  if (list.length === 0) return noop(`no meetings ${dayLabel}`);

  const title = `${list.length} meeting${list.length === 1 ? "" : "s"} ${dayLabel}`;
  const body = clip(
    list
      .map((m) => {
        const time = m.start ? `${hhmm(m.start)}${m.end ? `–${hhmm(m.end)}` : ""}` : "all day";
        return `${time} ${clip(m.title, 60)}`;
      })
      .join("\n"),
    900,
  );
  if (json) console.log(JSON.stringify(list, null, 2));
  else console.log(`\n${title}\n${body}\n`);
  const argv = tellArgv(root, cfg.standalone_triage.notify, "low", title, body);
  if (dryRun) {
    if (!json) console.log(`would run: ${argv.slice(0, -1).join(" ")} <agenda>`);
    return 0;
  }
  if (!json && readLease(root, now.getTime())) {
    console.log("agenda: suppressed by active consumer lease");
    return 0;
  }
  const { delivered, detail } = await (opts.notifyFn ?? notify)(argv);
  if (json) console.error(`tell: ${detail}`);
  else console.log(`tell: ${detail}`);
  return delivered ? 0 : 1;
}

if (import.meta.main) {
  const parsed = parseAgendaArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  runAgenda(parsed).then(
    (code) => process.exit(code),
    (e) => {
      console.error(message(e));
      process.exit(1);
    },
  );
}
