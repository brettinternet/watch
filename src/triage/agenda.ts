/**
 * Daily agenda: opens the Outlook Calendar app's Home tab in configured Slack sources,
 * reads today's or a target date's events from its blocks, and optionally sends one
 * notification. Exit codes match main.ts: 0 notified/found, 78 (Noon noop) no meetings,
 * 1 failure.
 */
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import {
  buildBriefingInboxEvent,
  isSpoolPushActive,
  relayInboxUrl,
  safeRelayUrl,
} from "../core/relay";
import { serverEnv } from "../core/slack-env";
import { spoolAndDrainEvent } from "../core/spool";
import { readState, writeState } from "../core/types";
import { clip } from "./llm";
import { notify, tellArgv } from "./notify";
import { directWebApiAllowed, type WebApi, webApi } from "../collectors/sources/slack";

const NOOP = 78;
const OUTLOOK_CALENDAR = "AFV5ECLBZ"; // Slack's app ID, the same in every workspace
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^([01]\d|2[0-3]):(00|30)$/;
const OVERFLOW_ID_RE = /^calendar_event_overflow:([^:]+):/;

type TextObject = { type?: string; text?: string; emoji?: boolean };
type SelectOption = { text?: TextObject; value?: string };
type BlockElement = {
  type?: string;
  action_id?: string;
  url?: string;
  value?: string;
  text?: TextObject;
  options?: SelectOption[];
};
export type Block = {
  type: string;
  block_id?: string;
  text?: TextObject;
  accessory?: { type?: string; action_id?: string; options?: SelectOption[] };
  element?: BlockElement;
  elements?: BlockElement[];
};
type View = {
  id?: string;
  hash: string;
  bot_id?: string;
  callback_id?: string;
  title?: TextObject;
  blocks: Block[];
};
export type Meeting = {
  id?: string;
  title: string;
  start?: Date;
  end?: Date;
  calendar?: string;
  response?: string;
  url?: string;
  joinUrl?: string;
  source?: string;
};
export type CreatedCalendarEvent = {
  id: string;
  source: string;
  date: string;
  title: string;
  startTime: string;
  durationMinutes: number;
  url?: string;
  createdAt: string;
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

    const overflowId = b.accessory.action_id
      ? OVERFLOW_ID_RE.exec(b.accessory.action_id)?.[1]
      : undefined;
    const item: Meeting = {
      ...(overflowId ? { id: overflowId } : {}),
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

function findCreateButton(
  blocks: Block[],
): { blockId: string; actionId: string; text: TextObject; value: string } | undefined {
  for (const b of blocks) {
    if (b.type !== "actions" || !b.block_id || !b.elements) continue;
    const btn = b.elements.find(
      (e) => e.type === "button" && e.action_id === "calendar_create_event" && e.value,
    );
    if (btn?.action_id && btn.value) {
      return {
        blockId: b.block_id,
        actionId: btn.action_id,
        text: btn.text ?? { type: "plain_text", text: "Create event", emoji: true },
        value: btn.value,
      };
    }
  }
  return undefined;
}

type OutlookHome = {
  channelId: string;
  viewId: string;
  teamId: string;
  beforeHash?: string;
};

async function resolveOutlookHome(api: WebApi): Promise<OutlookHome | undefined> {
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
  return {
    channelId: channel.id,
    viewId,
    teamId: info.app_home.app_installed_team_id,
    beforeHash: info.home_view?.hash,
  };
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
  const home = await resolveOutlookHome(api);
  if (!home) return undefined;
  const { channelId, viewId, teamId } = home;

  const targetStr = formatLocalDate(targetDate);
  if (sameDay(targetDate, now)) {
    const before = home.beforeHash;
    await api("apps.home.dispatchOpenEvent", {
      id: channelId,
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
      id: channelId,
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
      id: channelId,
      type: "home",
      service_team_id: teamId,
    }).catch(() => {});
  }
}

export function createdEventsPath(root: string): string {
  return join(root, ".state", "calendar-created.json");
}

export function readCreatedEvents(root: string): CreatedCalendarEvent[] {
  const data = readState<{ events?: CreatedCalendarEvent[] }>(createdEventsPath(root));
  return Array.isArray(data.events) ? data.events : [];
}

export function writeCreatedEvents(root: string, events: CreatedCalendarEvent[]): void {
  const path = createdEventsPath(root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeState(path, { events });
}

export type WaitForModalFn = (
  source: string,
  api: WebApi,
  clientToken: string,
  trigger: () => Promise<void>,
) => Promise<string>;

async function defaultWaitForModal(
  source: string,
  api: WebApi,
  env: Record<string, string | undefined>,
  clientToken: string,
  trigger: () => Promise<void>,
): Promise<string> {
  const senv = serverEnv(source, env, "");
  const rtm = await api("rtm.connect", {});
  const ws = new WebSocket(rtm.url, {
    headers: {
      cookie: `d=${senv.SLACK_MCP_XOXD_TOKEN}`,
      "user-agent": senv.SLACK_MCP_USER_AGENT!,
    },
  } as unknown as string[]);

  try {
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("Slack RTM connect timed out")), 10_000);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        res();
      });
      ws.addEventListener("error", () => {
        clearTimeout(t);
        rej(new Error("Slack RTM WebSocket error"));
      });
    });

    const opened = new Promise<string>((res, rej) => {
      const t = setTimeout(
        () => rej(new Error("Outlook Calendar modal did not open within 15s")),
        15_000,
      );
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type?: string;
            client_token?: string;
            view_id?: string;
          };
          if (msg.type === "view_opened" && msg.client_token === clientToken && msg.view_id) {
            clearTimeout(t);
            res(msg.view_id);
          }
        } catch {}
      });
    });

    await trigger();
    return await opened;
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

function resolveCalendarWriteSource(
  root: string,
  env: Record<string, string | undefined>,
  requested: string | undefined,
  mcpTool: string,
): { source: string; egress?: RelayEgress; mode?: EgressMode } {
  const cfg = loadConfig(root);
  const configured = Object.keys(cfg.collectors.slack);
  const allowed = configured.filter((name) => directWebApiAllowed(name, env));

  let source: string;
  if (requested) {
    const name = normalizeSourceName(requested.trim());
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
    source = name;
  } else {
    if (allowed.length === 0) {
      throw new Error("no Slack source with direct web API enabled");
    }
    source = allowed[0]!;
  }

  const egress = effectiveEgress(cfg.node);
  let mode: EgressMode | undefined;
  if (hasActiveEgress(egress)) {
    mode = resolveEgressMode(egress, { kind: "slack", source, mcpTool });
    if (mode === "block" || mode === "metadata_only") {
      throw new Error(
        `${mcpTool} targeting slack/${source} is refused under "${mode}" egress policy`,
      );
    }
  }
  return { source, egress, mode };
}

function extractUrlItemId(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).searchParams.get("itemid") ?? undefined;
  } catch {
    return undefined;
  }
}

function matchEventBlock(
  blocks: Block[],
  opts: { id?: string; url?: string; title?: string },
): Block | undefined {
  for (const b of blocks) {
    if (b.type !== "section" || b.accessory?.type !== "overflow" || !b.text?.text) continue;
    const actionId = b.accessory.action_id ?? "";
    const parsedId = OVERFLOW_ID_RE.exec(actionId)?.[1];
    if (opts.id && parsedId === opts.id) return b;
    const linkMatch = b.text.text.match(/<(https?:\/\/[^|>]+)\|/);
    const blockUrl = linkMatch?.[1] ? unescape(linkMatch[1]) : undefined;
    if (opts.url && blockUrl && blockUrl === opts.url) return b;
    const targetItemId = extractUrlItemId(opts.url);
    const blockItemId = extractUrlItemId(blockUrl);
    if (targetItemId && blockItemId && targetItemId === blockItemId) return b;
  }
  if (opts.title) {
    const parsed = meetings(blocks);
    const idx = parsed.findIndex((m) => m.title === opts.title && m.id);
    if (idx >= 0) {
      const targetId = parsed[idx]!.id!;
      return blocks.find(
        (b) =>
          b.type === "section" &&
          b.accessory?.type === "overflow" &&
          b.accessory.action_id?.startsWith(`calendar_event_overflow:${targetId}:`),
      );
    }
  }
  return undefined;
}

async function openHomeDateView(
  api: WebApi,
  home: OutlookHome,
  targetDate: Date,
  opts: { now: Date; sleep: (ms: number) => Promise<void> },
): Promise<View> {
  const { channelId, viewId, teamId } = home;
  const targetStr = formatLocalDate(targetDate);
  if (sameDay(targetDate, opts.now)) {
    const { view: beforeView }: { view: View } = await api("views.get", { view_id: viewId });
    await api("apps.home.dispatchOpenEvent", {
      id: channelId,
      type: "home",
      service_team_id: teamId,
    });
    for (let i = 0; i < 15; i++) {
      await opts.sleep(800);
      const { view }: { view: View } = await api("views.get", { view_id: viewId });
      const [shown] = epochs(view.blocks.find((b) => b.type === "section")?.text?.text ?? "");
      if (view.hash !== beforeView.hash && shown && sameDay(shown, targetDate)) return view;
    }
    const { view }: { view: View } = await api("views.get", { view_id: viewId });
    return view;
  }

  let { view: current }: { view: View } = await api("views.get", { view_id: viewId });
  let picker = findDatepicker(current.blocks);
  if (!picker) {
    await api("apps.home.dispatchOpenEvent", {
      id: channelId,
      type: "home",
      service_team_id: teamId,
    });
    for (let i = 0; i < 8 && !picker; i++) {
      await opts.sleep(800);
      ({ view: current } = await api("views.get", { view_id: viewId }));
      picker = findDatepicker(current.blocks);
    }
  }
  if (!picker) throw new Error("Outlook Calendar Home tab has no datepicker control");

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

  for (let i = 0; i < 20; i++) {
    await opts.sleep(800);
    const { view }: { view: View } = await api("views.get", { view_id: viewId });
    const [shown] = epochs(view.blocks.find((b) => b.type === "section")?.text?.text ?? "");
    if (view.hash !== before && shown && sameDay(shown, targetDate)) return view;
  }
  throw new Error(`Outlook Calendar didn't publish Home tab for ${targetStr} within 16s`);
}

export type CreateCalendarEventOptions = {
  root?: string;
  source?: string;
  title: string;
  date: string;
  startTime: string;
  durationMinutes?: number;
  description?: string;
  attendees?: string[];
  now?: Date;
  env?: Record<string, string | undefined>;
  api?: WebApi;
  waitForModal?: WaitForModalFn;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Creates an Outlook Calendar event via Slack's Outlook Calendar app modal and records the
 * created event in `.state/calendar-created.json` so `deleteCalendarEvent` can safely remove it.
 */
export async function createCalendarEvent(
  opts: CreateCalendarEventOptions,
): Promise<CreatedCalendarEvent> {
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));

  const title = opts.title.trim();
  if (!title) throw new Error("event title must be non-empty");
  const targetDate = parseIsoDate(opts.date);
  if (!targetDate) throw new Error(`invalid date "${opts.date}" (expected YYYY-MM-DD)`);
  const dateStr = formatLocalDate(targetDate);
  const startTime = opts.startTime.trim();
  if (!HHMM_RE.test(startTime)) {
    throw new Error(
      `invalid start_time "${opts.startTime}" (expected HH:MM in 30-minute increments)`,
    );
  }
  const durationMinutes = opts.durationMinutes ?? 30;
  if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
    throw new Error(`invalid duration_minutes "${durationMinutes}"`);
  }

  const { source } = resolveCalendarWriteSource(root, env, opts.source, "calendar_create_event");
  const api = opts.api ?? webApi(source, env);
  const waitForModal: WaitForModalFn =
    opts.waitForModal ?? ((src, a, tok, trig) => defaultWaitForModal(src, a, env, tok, trig));

  const home = await resolveOutlookHome(api);
  if (!home) throw new Error(`Outlook Calendar isn't installed in slack/${source}`);

  let { view: current }: { view: View } = await api("views.get", { view_id: home.viewId });
  let createBtn = findCreateButton(current.blocks);
  if (!createBtn) {
    await api("apps.home.dispatchOpenEvent", {
      id: home.channelId,
      type: "home",
      service_team_id: home.teamId,
    });
    for (let i = 0; i < 8 && !createBtn; i++) {
      await sleep(800);
      ({ view: current } = await api("views.get", { view_id: home.viewId }));
      createBtn = findCreateButton(current.blocks);
    }
  }
  if (!createBtn) {
    throw new Error("Outlook Calendar Home tab has no Create event button");
  }

  const openToken = `web-${now.getTime()}-${Math.floor(Math.random() * 1e6)}`;
  const modalViewId = await waitForModal(source, api, openToken, async () => {
    await api("blocks.actions", {
      actions: JSON.stringify([
        {
          type: "button",
          block_id: createBtn!.blockId,
          action_id: createBtn!.actionId,
          text: createBtn!.text,
          value: createBtn!.value,
        },
      ]),
      container: JSON.stringify({ type: "view", view_id: home.viewId }),
      service_id: current.bot_id ?? OUTLOOK_CALENDAR,
      service_team_id: home.teamId,
      client_token: openToken,
    });
  });

  const { view: modal }: { view: View } = await api("views.get", { view_id: modalViewId });
  const startBlock = modal.blocks.find((b) => b.block_id === "CREATE_EVENT_START_TIME");
  const durBlock = modal.blocks.find((b) => b.block_id === "CREATE_EVENT_DURATION");
  const startOpt = startBlock?.element?.options?.find((o) => o.value === startTime);
  if (!startOpt) {
    throw new Error(
      `unsupported start_time "${startTime}" (expected HH:MM in 30-minute increments)`,
    );
  }
  const durStr = String(durationMinutes);
  const durOpt = durBlock?.element?.options?.find((o) => o.value === durStr);
  if (!durOpt) {
    const valid = (durBlock?.element?.options ?? []).map((o) => o.value).filter(Boolean);
    throw new Error(
      `unsupported duration_minutes ${durationMinutes} (supported: ${valid.join(", ")})`,
    );
  }

  const values: Record<string, unknown> = {
    CREATE_EVENT_TITLE: { title: { type: "plain_text_input", value: title } },
    CREATE_EVENT_DESC: {
      description: { type: "plain_text_input", value: opts.description?.trim() || null },
    },
    CREATE_EVENT_DATE: { date: { type: "datepicker", selected_date: dateStr } },
    CREATE_EVENT_START_TIME: {
      START_TIME: { type: "static_select", selected_option: startOpt },
    },
    CREATE_EVENT_DURATION: {
      DURATION: { type: "static_select", selected_option: durOpt },
    },
    CREATE_EVENT_SELECT_ATTENDEES: {
      attendees: { type: "multi_users_select", selected_users: opts.attendees ?? [] },
    },
  };

  const submitRes = (await api("views.submit", {
    view_id: modal.id ?? modalViewId,
    state: JSON.stringify({ values }),
    hash: modal.hash,
    client_token: `web-${Date.now()}`,
  })) as {
    response_action?: string;
    errors?: Record<string, string>;
    view?: View;
  };

  if (submitRes.response_action === "errors" && submitRes.errors) {
    const details = Object.values(submitRes.errors).join("; ");
    throw new Error(`Outlook Calendar rejected event: ${details}`);
  }
  if (submitRes.view?.title?.text && submitRes.view.title.text.toLowerCase() !== "success") {
    const msg = submitRes.view.blocks
      .map((b) => b.text?.text ?? "")
      .join(" ")
      .trim();
    throw new Error(`Outlook Calendar failed to create event: ${msg || submitRes.view.title.text}`);
  }

  const successText = submitRes.view?.blocks.map((b) => b.text?.text ?? "").join("\n") ?? "";
  const urlMatch = successText.match(/<(https?:\/\/[^|>]+)\|/);
  const url = urlMatch?.[1] ? unescape(urlMatch[1]) : undefined;

  // Locate the newly created event on the target date's Home tab to capture its Slack event ID.
  let eventId: string | undefined;
  try {
    const dateView = await openHomeDateView(api, home, targetDate, { now, sleep });
    const found = matchEventBlock(dateView.blocks, { url, title });
    eventId = found?.accessory?.action_id
      ? OVERFLOW_ID_RE.exec(found.accessory.action_id)?.[1]
      : undefined;
  } catch {
    // Non-fatal: fall back to Outlook itemid below so the created event is still tracked.
  } finally {
    if (!sameDay(targetDate, now)) {
      await api("apps.home.dispatchOpenEvent", {
        id: home.channelId,
        type: "home",
        service_team_id: home.teamId,
      }).catch(() => {});
    }
  }

  const id = eventId ?? extractUrlItemId(url) ?? `created-${now.getTime()}`;
  const record: CreatedCalendarEvent = {
    id,
    source,
    date: dateStr,
    title,
    startTime,
    durationMinutes,
    ...(url ? { url } : {}),
    createdAt: now.toISOString(),
  };

  const existing = readCreatedEvents(root).filter(
    (e) => !(e.id === record.id && e.source === source),
  );
  existing.push(record);
  writeCreatedEvents(root, existing);
  return record;
}

export type DeleteCalendarEventOptions = {
  root?: string;
  id: string;
  source?: string;
  now?: Date;
  env?: Record<string, string | undefined>;
  api?: WebApi;
  waitForModal?: WaitForModalFn;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Deletes an Outlook Calendar event via Slack's Outlook Calendar app.
 * Fail-closed: only events recorded in `.state/calendar-created.json` (created by watch) can be
 * deleted.
 */
export async function deleteCalendarEvent(
  opts: DeleteCalendarEventOptions,
): Promise<{ deleted: true; event: CreatedCalendarEvent }> {
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));

  const id = opts.id.trim();
  if (!id) throw new Error("event id must be non-empty");
  const requestedSource = opts.source ? normalizeSourceName(opts.source.trim()) : undefined;

  const created = readCreatedEvents(root);
  const record = created.find(
    (e) => e.id === id && (!requestedSource || e.source === requestedSource),
  );
  if (!record) {
    throw new Error(
      `Refusing to delete event "${id}": only events created by watch can be deleted`,
    );
  }

  const { source } = resolveCalendarWriteSource(root, env, record.source, "calendar_delete_event");
  const api = opts.api ?? webApi(source, env);
  const waitForModal: WaitForModalFn =
    opts.waitForModal ?? ((src, a, tok, trig) => defaultWaitForModal(src, a, env, tok, trig));

  const home = await resolveOutlookHome(api);
  if (!home) throw new Error(`Outlook Calendar isn't installed in slack/${source}`);

  const targetDate = parseIsoDate(record.date);
  if (!targetDate) throw new Error(`invalid recorded date "${record.date}"`);

  try {
    const dateView = await openHomeDateView(api, home, targetDate, { now, sleep });
    const block = matchEventBlock(dateView.blocks, {
      id: record.id,
      url: record.url,
      title: record.title,
    });
    if (!block?.block_id || !block.accessory?.action_id) {
      throw new Error(
        `event "${record.id}" ("${record.title}") was not found on ${record.date} in slack/${source}`,
      );
    }
    const delOpt = block.accessory.options?.find((o) => o.value === "OVERFLOW_DELETE_EVENT");
    if (!delOpt) {
      throw new Error(
        `Outlook Calendar does not offer Delete event for "${record.id}" ("${record.title}")`,
      );
    }

    const delToken = `web-${now.getTime()}-${Math.floor(Math.random() * 1e6)}`;
    const confirmViewId = await waitForModal(source, api, delToken, async () => {
      await api("blocks.actions", {
        actions: JSON.stringify([
          {
            type: "overflow",
            block_id: block.block_id,
            action_id: block.accessory!.action_id,
            selected_option: delOpt,
          },
        ]),
        container: JSON.stringify({ type: "view", view_id: home.viewId }),
        service_id: dateView.bot_id ?? OUTLOOK_CALENDAR,
        service_team_id: home.teamId,
        client_token: delToken,
      });
    });

    const { view: confirmModal }: { view: View } = await api("views.get", {
      view_id: confirmViewId,
    });
    if (confirmModal.callback_id && confirmModal.callback_id !== "calendar_delete_event_view") {
      throw new Error(`unexpected delete confirmation modal "${confirmModal.callback_id}"`);
    }

    await api("views.submit", {
      view_id: confirmModal.id ?? confirmViewId,
      state: JSON.stringify({ values: {} }),
      hash: confirmModal.hash,
      client_token: `web-${Date.now()}`,
    });
  } finally {
    if (!sameDay(targetDate, now)) {
      await api("apps.home.dispatchOpenEvent", {
        id: home.channelId,
        type: "home",
        service_team_id: home.teamId,
      }).catch(() => {});
    }
  }

  writeCreatedEvents(
    root,
    created.filter((e) => !(e.id === record.id && e.source === record.source)),
  );
  return { deleted: true, event: record };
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
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<number> {
  const { dryRun, json = false } = opts;
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const env = opts.env ?? process.env;
  const cfg = loadConfig(root);
  const now = opts.now ?? new Date();
  const log = (msg: string) => (json ? console.error(msg) : console.log(msg));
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

  const meetingCount = list.filter((m) => m.start).length;
  const title =
    meetingCount === 0
      ? `no meetings ${dayLabel}`
      : `${meetingCount} meeting${meetingCount === 1 ? "" : "s"} ${dayLabel}`;
  const rawBody = list
    .map((m) => {
      const time = m.start ? `${hhmm(m.start)}${m.end ? `–${hhmm(m.end)}` : ""}` : "all day";
      return `${time} ${clip(m.title, 60)}`;
    })
    .join("\n");
  const body = clip(rawBody, 900);
  if (json) console.log(JSON.stringify(list, null, 2));
  else console.log(`\n${title}\n${body}\n`);
  const lease = readLease(root, now.getTime(), { cleanup: !dryRun });
  const spoolPushActive = isSpoolPushActive(cfg.upstream, lease);
  const endpoint = spoolPushActive ? relayInboxUrl(cfg.upstream) : undefined;
  const argv = tellArgv(root, cfg.standalone_triage.notify, "low", title, body);
  if (dryRun) {
    if (!json) {
      if (spoolPushActive && endpoint) {
        console.log(`would spool agenda to ${safeRelayUrl(endpoint)}`);
      } else {
        console.log(`would run: ${argv.slice(0, -1).join(" ")} <agenda>`);
      }
    }
    return 0;
  }
  if (spoolPushActive) {
    const event = buildBriefingInboxEvent({
      node: cfg.node,
      kind: "agenda",
      dateKey: result.date,
      ...(opts.source ? { source: opts.source } : {}),
      title,
      body: rawBody,
      tags: ["watch", "agenda", "calendar"],
    });
    const res = await spoolAndDrainEvent({
      root,
      upstream: cfg.upstream,
      event,
      env,
      now: now.getTime(),
      ...(opts.fetchFn ? { fetchImpl: opts.fetchFn } : {}),
    });
    if (res.missingToken) {
      console.warn(`agenda: spool push skipped: missing bearer token in env ${res.missingToken}`);
      return 1;
    }
    if (res.delivered > 0 && res.endpoint) {
      log(
        `agenda: delivered ${res.delivered} event(s) to ${safeRelayUrl(res.endpoint)} (${res.pending} pending)`,
      );
    } else if (res.failed && res.error) {
      console.warn(`agenda: ${res.error} (spooled for retry)`);
    } else if (!res.enqueued && res.endpoint) {
      log(`agenda: already spooled for ${safeRelayUrl(res.endpoint)}`);
    }
    return 0;
  }
  if (!json && lease) {
    console.log("agenda: suppressed by active consumer lease");
    return 0;
  }
  const { delivered, detail } = await (opts.notifyFn ?? notify)(argv, {
    upstream: cfg.upstream,
  });
  log(`tell: ${detail}`);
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
