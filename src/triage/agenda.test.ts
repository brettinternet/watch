import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  agendaBlocks,
  type Block,
  fetchAgenda,
  meetings,
  parseAgendaArgs,
  parseIsoDate,
  runAgenda,
} from "./agenda";
import { leasePath, writeLease } from "../core/lease";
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
