import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { meetings, parseAgendaArgs, runAgenda } from "./agenda";

const event = (text: string) => ({
  type: "section",
  text: { type: "mrkdwn", text },
  accessory: { type: "overflow" },
});

test("meetings reads events from an Outlook Calendar Home tab render", () => {
  const blocks = [
    { type: "section", text: { text: "*<!date^1795503600^{date_long_pretty}|Tuesday>*" } },
    { type: "actions" },
    event(
      " *<https://outlook.office365.com/owa/?itemid=B&amp;path=/calendar/item|Q&amp;A &lt;sync&gt;>* (_me@example.com_)\n<!date^1795546800^{time}|11/24/26>-<!date^1795548600^{time}|11/24/26>",
    ),
    { type: "divider" },
    event(
      " *<https://outlook.office365.com/owa/?itemid=A&amp;path=/calendar/item|Busy>* (_me@example.com_)\n<!date^1795543200^{time}|11/24/26>-<!date^1795545000^{time}|11/24/26>",
    ),
    { type: "section", text: { text: "Your schedule for *today* is empty" } },
  ];
  expect(meetings(blocks)).toEqual([
    { title: "Busy", start: new Date(1795543200_000), end: new Date(1795545000_000) },
    { title: "Q&A <sync>", start: new Date(1795546800_000), end: new Date(1795548600_000) },
  ]);
});

test("runAgenda --dry-run --json emits Meeting[] JSON on stdout", async () => {
  expect(parseAgendaArgs(["--dry-run", "--json"])).toEqual({ dryRun: true, json: true });
  expect("error" in parseAgendaArgs(["--bogus"])).toBe(true);

  const dir = mkdtempSync(join(tmpdir(), "watch-agenda-json-"));
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (m: string) => logs.push(m);
  try {
    copyFileSync(resolve(import.meta.dir, "..", "triage.yaml"), join(dir, "triage.yaml"));
    writeFileSync(join(dir, "triage.local.yaml"), "sources:\n  slack:\n    acme: {}\n");
    const monday = new Date(2026, 10, 30, 8, 0);
    const env = { SLACK_ACME_XOXC_TOKEN: "xoxc-test", SLACK_ACME_XOXD_TOKEN: "xoxd-test" };
    const code = await runAgenda({
      dryRun: true,
      json: true,
      root: dir,
      now: monday,
      env,
      fetchBlocks: async () => [
        event(
          " *<https://outlook.office365.com/owa/?itemid=A|Standup>* (_me@example.com_)\n<!date^1795543200^{time}|11/24/26>-<!date^1795545000^{time}|11/24/26>",
        ),
      ],
    });
    expect(code).toBe(0);
    expect(JSON.parse(logs.join("\n"))).toEqual([
      {
        title: "Standup",
        start: new Date(1795543200_000).toISOString(),
        end: new Date(1795545000_000).toISOString(),
      },
    ]);

    logs.length = 0;
    const noopCode = await runAgenda({
      dryRun: true,
      json: true,
      root: dir,
      now: monday,
      env,
      fetchBlocks: async () => [],
    });
    expect(noopCode).toBe(78);
    expect(JSON.parse(logs.join("\n"))).toEqual([]);
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});
