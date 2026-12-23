import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  agendaBlocks,
  type Block,
  createCalendarEvent,
  deleteCalendarEvent,
  fetchAgenda,
  meetings,
  parseAgendaArgs,
  parseIsoDate,
  readCreatedEvents,
  runAgenda,
} from "./agenda";
import { leasePath, writeLease } from "../core/lease";
import { openSpool, spoolPath } from "../core/spool";
import type { WebApi } from "../collectors/sources/slack";

const event = (text: string): Block => ({
  type: "section",
  text: { text },
  accessory: { type: "overflow" },
});

test("meetings reads events and details from an Outlook Calendar Home tab render", () => {
  const blocks: Block[] = [
    { type: "section", text: { text: "*<!date^1795503600^{date_long_pretty}|Tuesday>*" } },
    { type: "actions" },
    event(
      " *<https://outlook.office365.com/owa/?itemid=B&amp;path=/calendar/item|Q&amp;A &lt;sync&gt;>* (_me@example.com_)\n<!date^1795546800^{time}|11/24/26>-<!date^1795548600^{time}|11/24/26>\n*Going?* Yes",
    ),
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { text: "Join Zoom Meeting" },
          url: "https://zoom.us/j/1&amp;pwd=ok",
        },
      ],
    },
    { type: "divider" },
    event(
      " *<https://outlook.office365.com/owa/?itemid=A&amp;path=/calendar/item|Busy>* (_me@example.com_)\n<!date^1795543200^{time}|11/24/26>-<!date^1795545000^{time}|11/24/26>",
    ),
    { type: "section", text: { text: "Your schedule for *today* is empty" } },
  ];
  expect(meetings(blocks, "acme")).toEqual([
    {
      title: "Busy",
      start: new Date(1795543200_000),
      end: new Date(1795545000_000),
      calendar: "me@example.com",
      url: "https://outlook.office365.com/owa/?itemid=A&path=/calendar/item",
      source: "acme",
    },
    {
      title: "Q&A <sync>",
      start: new Date(1795546800_000),
      end: new Date(1795548600_000),
      calendar: "me@example.com",
      response: "Yes",
      url: "https://outlook.office365.com/owa/?itemid=B&path=/calendar/item",
      joinUrl: "https://zoom.us/j/1&pwd=ok",
      source: "acme",
    },
  ]);
});

test("parseAgendaArgs and parseIsoDate validate --date and --source flags", () => {
  expect(parseAgendaArgs(["--dry-run", "--json"])).toEqual({ dryRun: true, json: true });
  expect(
    parseAgendaArgs(["--dry-run", "--json", "--date", "2026-12-14", "--source", "slack/acme"]),
  ).toEqual({
    dryRun: true,
    json: true,
    date: "2026-12-14",
    source: "acme",
  });
  expect(parseAgendaArgs(["--date=2026-12-15", "--source=beta"])).toEqual({
    dryRun: false,
    json: false,
    date: "2026-12-15",
    source: "beta",
  });
  expect("error" in parseAgendaArgs(["--date", "2026-02-31"])).toBe(true);
  expect("error" in parseAgendaArgs(["--date", "tomorrow"])).toBe(true);
  expect("error" in parseAgendaArgs(["--source"])).toBe(true);
  expect("error" in parseAgendaArgs(["--bogus"])).toBe(true);
  expect(parseIsoDate("2026-02-29")).toBeUndefined();
  expect(parseIsoDate("2028-02-29")).toBeDefined();
});

test("agendaBlocks drives the Home tab datepicker for future dates and restores Today", async () => {
  const calls: { method: string; args: Record<string, string> }[] = [];
  const today = new Date(2026, 11, 12, 10, 0);
  const target = new Date(2026, 11, 14, 12, 0);
  const targetEpoch = Math.floor(new Date(2026, 11, 14, 0, 0).getTime() / 1000);
  const todayEpoch = Math.floor(new Date(2026, 11, 12, 0, 0).getTime() / 1000);

  let selected = false;
  const api: WebApi = async (method, args = {}) => {
    calls.push({ method, args });
    if (method === "apps.profile.get") {
      return { app_profile: { is_installed: true, bot_user: { id: "U_BOT" } } };
    }
    if (method === "conversations.open") return { channel: { id: "D_BOT" } };
    if (method === "conversations.info") {
      return {
        app_home: { home_view_id: "V_HOME", app_installed_team_id: "T_TEAM" },
        home_view: { hash: "h0" },
      };
    }
    if (method === "blocks.actions") {
      selected = true;
      return { ok: true };
    }
    if (method === "views.get") {
      if (!selected) {
        return {
          view: {
            hash: "h0",
            bot_id: "B_OUTLOOK",
            blocks: [
              { type: "section", text: { text: `*<!date^${todayEpoch}^{date_long_pretty}|Sat>*` } },
              {
                type: "actions",
                block_id: "calendar_controls",
                elements: [{ type: "datepicker", action_id: "calendar_agenda_datepicker" }],
              },
            ],
          },
        };
      }
      return {
        view: {
          hash: "h1",
          bot_id: "B_OUTLOOK",
          blocks: [
            { type: "section", text: { text: `*<!date^${targetEpoch}^{date_long_pretty}|Mon>*` } },
            event(
              ` *<https://outlook.office365.com/owa/?itemid=F|Planning>* (_me@example.com_)\n<!date^${targetEpoch + 36000}^{time}|12/14/26>-<!date^${targetEpoch + 39600}^{time}|12/14/26>`,
            ),
          ],
        },
      };
    }
    return { ok: true };
  };

  const blocks = await agendaBlocks(api, target, { now: today, sleep: async () => {} });
  expect(blocks).toBeDefined();
  expect(meetings(blocks!, "acme").map((m) => m.title)).toEqual(["Planning"]);

  const actionCall = calls.find((c) => c.method === "blocks.actions");
  expect(actionCall).toBeDefined();
  expect(JSON.parse(actionCall!.args.actions!)).toEqual([
    {
      type: "datepicker",
      block_id: "calendar_controls",
      action_id: "calendar_agenda_datepicker",
      selected_date: "2026-12-14",
    },
  ]);
  expect(actionCall!.args.service_id).toBe("B_OUTLOOK");
  expect(actionCall!.args.service_team_id).toBe("T_TEAM");
  // Restores Home tab to Today afterward.
  expect(calls.at(-1)?.method).toBe("apps.home.dispatchOpenEvent");
});

test("runAgenda --dry-run --json supports --date (bypassing work_hours), --source, and multi-source merging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-agenda-json-"));
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (m: string) => logs.push(m);
  try {
    copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
    writeFileSync(
      join(dir, "relay.local.yaml"),
      [
        "standalone_triage:",
        "  work_hours:",
        "    days: [mon, tue, wed, thu, fri]",
        "    start: 8",
        "    end: 18",
        "collectors:",
        "  slack:",
        "    acme: {}",
        "    beta: {}",
      ].join("\n"),
    );
    const saturday = new Date(2026, 11, 12, 9, 0);
    const env = {
      SLACK_ACME_XOXC_TOKEN: "xoxc-test",
      SLACK_ACME_XOXD_TOKEN: "xoxd-test",
      SLACK_BETA_XOXC_TOKEN: "xoxc-test2",
      SLACK_BETA_XOXD_TOKEN: "xoxd-test2",
    };

    // Without --date on a weekend, work_hours skips cleanly with exit 78.
    const weekendNoop = await runAgenda({
      dryRun: true,
      json: true,
      root: dir,
      now: saturday,
      env,
      fetchBlocks: async () => [],
    });
    expect(weekendNoop).toBe(78);
    expect(JSON.parse(logs.join("\n"))).toEqual([]);

    // With explicit --date on a weekend, merges all installed sources chronologically.
    logs.length = 0;
    const seenDates: Record<string, string> = {};
    const code = await runAgenda({
      dryRun: true,
      json: true,
      date: "2026-12-14",
      root: dir,
      now: saturday,
      env,
      fetchBlocks: async (source, d) => {
        seenDates[source] = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
        if (source === "acme") {
          return [
            event(
              " *<https://outlook.office365.com/owa/?itemid=2|Sync>* (_acme@example.com_)\n<!date^1795546800^{time}|11/24/26>-<!date^1795548600^{time}|11/24/26>",
            ),
          ];
        }
        return [
          event(
            " *<https://outlook.office365.com/owa/?itemid=1|Standup>* (_beta@example.com_)\n<!date^1795543200^{time}|11/24/26>-<!date^1795545000^{time}|11/24/26>",
          ),
        ];
      },
    });
    expect(code).toBe(0);
    expect(seenDates).toEqual({ acme: "2026-12-14", beta: "2026-12-14" });
    expect(JSON.parse(logs.join("\n"))).toEqual([
      {
        title: "Standup",
        start: new Date(1795543200_000).toISOString(),
        end: new Date(1795545000_000).toISOString(),
        calendar: "beta@example.com",
        url: "https://outlook.office365.com/owa/?itemid=1",
        source: "beta",
      },
      {
        title: "Sync",
        start: new Date(1795546800_000).toISOString(),
        end: new Date(1795548600_000).toISOString(),
        calendar: "acme@example.com",
        url: "https://outlook.office365.com/owa/?itemid=2",
        source: "acme",
      },
    ]);

    // With --source, queries only that source.
    logs.length = 0;
    const queried: string[] = [];
    const filteredCode = await runAgenda({
      dryRun: true,
      json: true,
      date: "2026-12-14",
      source: "acme",
      root: dir,
      now: saturday,
      env,
      fetchBlocks: async (source) => {
        queried.push(source);
        return [];
      },
    });
    expect(filteredCode).toBe(78);
    expect(queried).toEqual(["acme"]);
    expect(JSON.parse(logs.join("\n"))).toEqual([]);
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

const LOCAL_CONFIG = (extra: string[] = []) =>
  ["collectors:", "  slack:", "    acme: {}", "    beta: {}", "    gamma: {}", ...extra].join("\n");
const SLACK_ENV = Object.fromEntries(
  ["ACME", "BETA", "GAMMA"].flatMap((n) => [
    [`SLACK_${n}_XOXC_TOKEN`, "xoxc-test"],
    [`SLACK_${n}_XOXD_TOKEN`, "xoxd-test"],
  ]),
);
const BLOCKS: Block[] = [
  event(
    " *<https://outlook.example.com/item|Call jane.doe@example.com>* (_me@example.com_)\n<!date^1795543200^{time}|x>-<!date^1795545000^{time}|x>\n*Going?* Yes",
  ),
  {
    type: "actions",
    elements: [{ type: "button", text: { text: "Join" }, url: "https://zoom.example.com/j/1" }],
  },
];

function tempRoot(local: string): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-agenda-egress-"));
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(join(dir, "relay.local.yaml"), local);
  return dir;
}

test("fetchAgenda applies per-source egress: block skips, metadata_only drops details, scrub_local redacts", async () => {
  const dir = tempRoot(
    LOCAL_CONFIG([
      "node:",
      "  egress:",
      "    rules:",
      "      - { sources: [slack/acme], mode: block }",
      "      - { sources: [slack/beta], mode: metadata_only }",
      "      - { sources: [slack/gamma], mode: scrub_local }",
    ]),
  );
  try {
    const queried: string[] = [];
    const result = await fetchAgenda({
      root: dir,
      date: "2026-11-24",
      env: SLACK_ENV,
      fetchBlocks: async (source) => {
        queried.push(source);
        return BLOCKS;
      },
    });
    expect(queried).toEqual(["beta", "gamma"]);
    expect(result.sources).toEqual(["beta", "gamma"]);
    const [a, b] = [...result.meetings].sort((x, y) => x.source!.localeCompare(y.source!));
    expect(a).toMatchObject({ source: "beta", title: "Meeting", response: "Yes" });
    expect(a).not.toHaveProperty("calendar");
    expect(a).not.toHaveProperty("url");
    expect(a).not.toHaveProperty("joinUrl");
    expect(b!.title).not.toContain("jane.doe@example.com");
    expect(b!.calendar).not.toContain("me@example.com");
    expect(b!.url).toBe("https://outlook.example.com/item");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAgenda is unchanged without active egress", async () => {
  const dir = tempRoot(LOCAL_CONFIG());
  try {
    const result = await fetchAgenda({
      root: dir,
      date: "2026-11-24",
      source: "acme",
      env: SLACK_ENV,
      fetchBlocks: async () => BLOCKS,
    });
    expect(result.meetings[0]).toMatchObject({
      title: "Call jane.doe@example.com",
      calendar: "me@example.com",
      joinUrl: "https://zoom.example.com/j/1",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runAgenda skips tell under an active consumer lease and notifies without one (fail-open)", async () => {
  const dir = tempRoot(LOCAL_CONFIG());
  const origLog = console.log;
  const logs: string[] = [];
  console.log = (m: string) => logs.push(String(m));
  try {
    const sent: string[][] = [];
    const at = new Date(2026, 10, 24, 9, 0);
    const run = () =>
      runAgenda({
        dryRun: false,
        date: "2026-11-24",
        source: "acme",
        root: dir,
        now: at,
        env: SLACK_ENV,
        fetchBlocks: async () => BLOCKS,
        notifyFn: async (argv) => {
          sent.push(argv);
          return { delivered: true, detail: "ok" };
        },
      });

    expect(await run()).toBe(0);
    expect(sent).toHaveLength(1);

    writeLease(dir, { ttlMs: 3_600_000, now: at.getTime() });
    expect(await run()).toBe(0);
    expect(sent).toHaveLength(1);
    expect(logs.join("\n")).toContain("agenda: suppressed by active consumer lease");

    // Malformed lease file fails open.
    writeFileSync(leasePath(dir), "{not json");
    expect(await run()).toBe(0);
    expect(sent).toHaveLength(2);
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createCalendarEvent records created events and deleteCalendarEvent only deletes events we created", async () => {
  const dir = tempRoot(LOCAL_CONFIG());
  try {
    const targetEpoch = Math.floor(new Date(2026, 11, 22, 12, 0, 0).getTime() / 1000);
    const todayEpoch = Math.floor(new Date(2026, 11, 20, 12, 0, 0).getTime() / 1000);
    const createdUrl =
      "https://outlook.office365.com/owa/?itemid=ITEM123&exvsurl=1&path=/calendar/item";
    const calls: Array<{ method: string; args: Record<string, string> }> = [];
    let currentHash = "h0";
    let showingDate = "2026-12-20";
    let eventExists = false;

    const api: WebApi = async (method, args = {}) => {
      calls.push({ method, args });
      if (method === "apps.profile.get") {
        return { app_profile: { is_installed: true, bot_user: { id: "U_BOT" } } };
      }
      if (method === "conversations.open") return { channel: { id: "D_BOT" } };
      if (method === "conversations.info") {
        return {
          app_home: { home_view_id: "V_HOME", app_installed_team_id: "T_TEAM" },
          home_view: { hash: currentHash },
        };
      }
      if (method === "apps.home.dispatchOpenEvent") {
        showingDate = "2026-12-20";
        currentHash = `h-today-${calls.length}`;
        return { ok: true };
      }
      if (method === "blocks.actions") {
        const action = JSON.parse(args.actions!)[0];
        if (action.type === "datepicker") {
          showingDate = action.selected_date;
          currentHash = `h-date-${calls.length}`;
        }
        return { ok: true };
      }
      if (method === "views.get") {
        if (args.view_id === "V_CREATE_MODAL") {
          return {
            view: {
              id: "V_CREATE_MODAL",
              hash: "mhash1",
              callback_id: "calendar_create_event_view",
              blocks: [
                {
                  type: "input",
                  block_id: "CREATE_EVENT_START_TIME",
                  element: {
                    type: "static_select",
                    action_id: "START_TIME",
                    options: [{ text: { type: "plain_text", text: "10:00 AM" }, value: "10:00" }],
                  },
                },
                {
                  type: "input",
                  block_id: "CREATE_EVENT_DURATION",
                  element: {
                    type: "static_select",
                    action_id: "DURATION",
                    options: [
                      { text: { type: "plain_text", text: "30 minutes" }, value: "30" },
                      { text: { type: "plain_text", text: "1 hour" }, value: "60" },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (args.view_id === "V_DELETE_MODAL") {
          return {
            view: {
              id: "V_DELETE_MODAL",
              hash: "dhash1",
              callback_id: "calendar_delete_event_view",
              title: { text: "Delete event" },
              blocks: [],
            },
          };
        }
        const blocks: Block[] = [
          {
            type: "section",
            text: {
              text: `*<!date^${showingDate === "2026-12-22" ? targetEpoch : todayEpoch}^{date_long_pretty}|Day>*`,
            },
          },
          {
            type: "actions",
            block_id: "calendar_agenda_controls",
            elements: [
              { type: "datepicker", action_id: "calendar_agenda_datepicker" },
              {
                type: "button",
                action_id: "calendar_create_event",
                text: { type: "plain_text", text: "Create event" },
                value: "AFV5ECLBZ_CREATE_EVENT:2026-12-20",
              },
            ],
          },
        ];
        if (showingDate === "2026-12-22" && eventExists) {
          blocks.push({
            type: "section",
            block_id: "ev_blk",
            text: {
              text: ` *<${createdUrl.replace(/&/g, "&amp;")}|Design sync>* (_me@example.com_)\n<!date^${targetEpoch}^{time}|x>-<!date^${targetEpoch + 1800}^{time}|x>`,
            },
            accessory: {
              type: "overflow",
              action_id: "calendar_event_overflow:EVT_SLACK_1:RSVP_NONE",
              options: [
                {
                  text: { type: "plain_text", text: "View event details" },
                  value: "OVERFLOW_EVENT_DETAILS",
                },
                {
                  text: { type: "plain_text", text: "Delete event" },
                  value: "OVERFLOW_DELETE_EVENT",
                },
              ],
            },
          });
        }
        return { view: { id: "V_HOME", hash: currentHash, bot_id: "B_OUTLOOK", blocks } };
      }
      if (method === "views.submit") {
        if (args.view_id === "V_CREATE_MODAL") {
          eventExists = true;
          return {
            ok: true,
            response_action: "update",
            view: {
              title: { text: "Success" },
              blocks: [
                {
                  type: "section",
                  text: {
                    text: `*Design sync* has been added to <${createdUrl.replace(/&/g, "&amp;")}|your calendar>.`,
                  },
                },
              ],
            },
          };
        }
        if (args.view_id === "V_DELETE_MODAL") {
          eventExists = false;
          return { ok: true, view: null, response_action: null };
        }
      }
      throw new Error(`unexpected api call: ${method}`);
    };

    // Refuse deleting an unknown event ID before touching Slack.
    const callsBefore = calls.length;
    await expect(
      deleteCalendarEvent({
        root: dir,
        id: "EVT_NOT_OURS",
        source: "acme",
        env: SLACK_ENV,
        api,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/only events created by watch can be deleted/);
    expect(calls.length).toBe(callsBefore);

    // Create event -> tracked in .state/calendar-created.json with Slack event ID.
    const created = await createCalendarEvent({
      root: dir,
      source: "acme",
      title: "Design sync",
      date: "2026-12-22",
      startTime: "10:00",
      durationMinutes: 60,
      description: "Review API",
      attendees: ["U123"],
      now: new Date(2026, 11, 20, 9, 0, 0),
      env: SLACK_ENV,
      api,
      sleep: async () => {},
      waitForModal: async (_src, _api, _tok, trigger) => {
        await trigger();
        return "V_CREATE_MODAL";
      },
    });
    expect(created).toMatchObject({
      id: "EVT_SLACK_1",
      source: "acme",
      date: "2026-12-22",
      title: "Design sync",
      startTime: "10:00",
      durationMinutes: 60,
      url: createdUrl,
    });
    expect(readCreatedEvents(dir)).toHaveLength(1);

    // Delete that created event -> removes from Slack and from ledger.
    const deleted = await deleteCalendarEvent({
      root: dir,
      id: "EVT_SLACK_1",
      now: new Date(2026, 11, 20, 9, 5, 0),
      env: SLACK_ENV,
      api,
      sleep: async () => {},
      waitForModal: async (_src, _api, _tok, trigger) => {
        await trigger();
        return "V_DELETE_MODAL";
      },
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.event.id).toBe("EVT_SLACK_1");
    expect(readCreatedEvents(dir)).toHaveLength(0);
    expect(eventExists).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runAgenda pushes to Agent Inbox via spool instead of tell when upstream.mode is push", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-agenda-push-"));
  const origLog = console.log;
  const origWarn = console.warn;
  const logs: string[] = [];
  const warns: string[] = [];
  console.log = (m: string) => logs.push(String(m));
  console.warn = (m: string) => warns.push(String(m));
  try {
    copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
    writeFileSync(
      join(dir, "relay.local.yaml"),
      [
        "node:",
        "  id: work-mac",
        "upstream:",
        "  mode: push",
        "  inbox_url: https://agent.example.test",
        "  token_env: AGENT_INBOX_TOKEN",
        "standalone_triage:",
        "  enabled: true",
        "collectors:",
        "  slack:",
        "    acme: {}",
      ].join("\n"),
    );
    const monday = new Date(2026, 10, 30, 7, 32);
    const env = {
      ...SLACK_ENV,
      AGENT_INBOX_TOKEN: "inbox-secret",
    };
    const tellCalls: string[][] = [];
    const posted: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];

    // --dry-run previews spool push without posting or calling tell.
    expect(
      await runAgenda({
        dryRun: true,
        root: dir,
        now: monday,
        env,
        fetchBlocks: async () => BLOCKS,
        notifyFn: async (argv) => {
          tellCalls.push(argv);
          return { delivered: true, detail: "ok" };
        },
        fetchFn: async (url, init) => {
          posted.push({
            url,
            auth: new Headers(init?.headers).get("Authorization"),
            body: JSON.parse(String(init?.body)),
          });
          return new Response("{}", { status: 200 });
        },
      }),
    ).toBe(0);
    expect(tellCalls).toHaveLength(0);
    expect(posted).toHaveLength(0);
    expect(logs.join("\n")).toContain("would spool agenda to https://agent.example.test/v1/events");

    // Live run delivers via Agent Inbox spool and suppresses local tell.
    expect(
      await runAgenda({
        dryRun: false,
        root: dir,
        now: monday,
        env,
        fetchBlocks: async () => BLOCKS,
        notifyFn: async (argv) => {
          tellCalls.push(argv);
          return { delivered: true, detail: "ok" };
        },
        fetchFn: async (url, init) => {
          posted.push({
            url,
            auth: new Headers(init?.headers).get("Authorization"),
            body: JSON.parse(String(init?.body)),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    ).toBe(0);
    expect(tellCalls).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      url: "https://agent.example.test/v1/events",
      auth: "Bearer inbox-secret",
      body: {
        kind: "update",
        node_id: "work-mac",
        tags: ["watch", "agenda", "calendar"],
        urgency: "normal",
        project: "agenda",
        idempotency_key: "agenda:work-mac:2026-11-30",
      },
    });
    expect(String(posted[0]!.body.summary)).toContain("meeting");
    expect(String(posted[0]!.body.details).length).toBeGreaterThan(0);

    // Transient upstream 503 spools for retry without falling back to tell.
    expect(
      await runAgenda({
        dryRun: false,
        date: "2026-12-01",
        root: dir,
        now: monday,
        env,
        fetchBlocks: async () => BLOCKS,
        notifyFn: async (argv) => {
          tellCalls.push(argv);
          return { delivered: true, detail: "ok" };
        },
        fetchFn: async () => new Response("unavailable", { status: 503 }),
      }),
    ).toBe(0);
    expect(tellCalls).toHaveLength(0);
    expect(warns.join("\n")).toContain("spooled for retry");
    const spool = openSpool(spoolPath(dir));
    try {
      expect(spool.stats().pending).toBe(1);
    } finally {
      spool.close();
    }
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runAgenda excludes all-day events from the meeting count in title/summary", async () => {
  const dir = tempRoot(LOCAL_CONFIG());
  const origLog = console.log;
  console.log = () => {};
  try {
    const monday = new Date(2026, 10, 30, 8, 0);
    const allDay = event(
      " *<https://outlook.example.com/allday|Company Holiday>* (_me@example.com_)\nAll day",
    );
    const sent: string[][] = [];
    const run = (blocks: Block[]) =>
      runAgenda({
        dryRun: false,
        source: "acme",
        root: dir,
        now: monday,
        env: SLACK_ENV,
        fetchBlocks: async () => blocks,
        notifyFn: async (argv) => {
          sent.push(argv);
          return { delivered: true, detail: "ok" };
        },
      });

    const titleArg = (argv: string[]) => argv[argv.indexOf("--title") + 1];

    // 1 timed meeting + 1 all-day event -> "1 meeting today", both in body.
    expect(await run([allDay, ...BLOCKS])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(titleArg(sent[0]!)).toEndWith("1 meeting today");
    expect(sent[0]!.at(-1)).toContain("all day Company Holiday");
    expect(sent[0]!.at(-1)).toContain("Call jane.doe@example.com");

    // Only all-day event -> "no meetings today", still includes the all-day event.
    expect(await run([allDay])).toBe(0);
    expect(sent).toHaveLength(2);
    expect(titleArg(sent[1]!)).toEndWith("no meetings today");
    expect(sent[1]!.at(-1)).toContain("all day Company Holiday");
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});
