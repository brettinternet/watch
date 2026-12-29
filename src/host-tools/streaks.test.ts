import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mcpAuditPath } from "../core/audit";
import { createRelayServer } from "../relay-server";
import { buildMacosPermissionTargets, runMacosPermissionProbes } from "./macos-permissions";
import type { CommandRunner } from "./runner";
import {
  formatLocalYmd,
  readStreaksHabits,
  readStreaksHistory,
  shiftYmd,
  validateShortcutName,
} from "./streaks";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function createSyntheticStreaksDb(now: Date): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-streaks-db-"));
  cleanup.push(dir);
  const dbPath = join(dir, "Streaks-CloudKit.sqlite");
  const today = formatLocalYmd(now);
  const d = (offset: number) => shiftYmd(today, offset);

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ZTASK (
      Z_PK INTEGER PRIMARY KEY,
      ZUNIQUEID VARCHAR,
      ZTITLE VARCHAR,
      ZSTATUS VARCHAR,
      ZDAYSMODE INTEGER,
      ZDAYSOFWEEK INTEGER,
      ZDAYSPERWEEK INTEGER,
      ZDAYSTIMESPERDAY INTEGER,
      ZFIRSTDAYOFWEEKVALUE INTEGER,
      ZISNEGATIVE INTEGER,
      ZTYPENAME VARCHAR,
      ZTYPETARGET FLOAT,
      ZTYPEUNIT VARCHAR,
      ZSNOOZEDATE INTEGER,
      ZDISPLAYORDER INTEGER,
      ZPAGENUMBER INTEGER
    );
    CREATE TABLE ZTASKTEMPORALDATA (
      Z_PK INTEGER PRIMARY KEY,
      ZTASK INTEGER,
      ZLASTCOMPLETED INTEGER,
      ZLASTMISSED INTEGER,
      ZLASTSKIPPED INTEGER,
      ZPROGRESS FLOAT,
      ZPROGRESSDATE INTEGER
    );
    CREATE TABLE ZTASKLOGENTRY (
      Z_PK INTEGER PRIMARY KEY,
      ZTASK INTEGER,
      ZENTRYDATE INTEGER,
      ZENTRYPERIODFROM INTEGER,
      ZENTRYPERIODTO INTEGER,
      ZENTRYPERIODTYPE VARCHAR,
      ZENTRYTYPE INTEGER,
      ZPROGRESS FLOAT,
      ZPROGRESSTOTAL FLOAT
    );
    CREATE TABLE ZTASKNOTE (
      Z_PK INTEGER PRIMARY KEY,
      ZTASK INTEGER,
      ZUNIQUEID VARCHAR,
      ZNOTEDATE INTEGER,
      ZCONTENT VARCHAR,
      ZSENTIMENT VARCHAR,
      ZSTATUS VARCHAR,
      ZCREATEDTIMESTAMP TIMESTAMP
    );
    CREATE TABLE ZTASKCATEGORY (
      Z_PK INTEGER PRIMARY KEY,
      ZTITLE VARCHAR
    );
    CREATE TABLE Z_4TASKCATEGORIES (
      Z_4TASKS INTEGER,
      Z_5TASKCATEGORIES INTEGER
    );
    CREATE TABLE ZTASKTIMER (
      Z_PK INTEGER PRIMARY KEY,
      ZTASK INTEGER,
      ZSTART TIMESTAMP,
      ZFINISH TIMESTAMP
    );
  `);

  // Task 1: daily habit, incomplete today, completed yesterday & -2, skipped -3, completed -4, missed -5 -> active_streak=3, best_streak=3, at_risk_today=true
  db.query(
    `INSERT INTO ZTASK VALUES (1, 'habit-read', 'Read 20 pages', 'N', 0, 127, 0, 1, 1, 0, '', 0, '', 0, 1, 0)`,
  ).run();
  db.query(`INSERT INTO ZTASKTEMPORALDATA VALUES (1, 1, ?1, ?2, ?3, 0, 0)`).run(
    d(-1),
    d(-5),
    d(-3),
  );
  for (const [offset, type] of [
    [-5, 5],
    [-4, 1],
    [-3, 3],
    [-2, 1],
    [-1, 1],
  ] as const) {
    const ymd = d(offset);
    db.query(`INSERT INTO ZTASKLOGENTRY VALUES (NULL, 1, ?1, ?1, ?1, 'd', ?2, 0, 0)`).run(
      ymd,
      type,
    );
  }
  db.query(
    `INSERT INTO ZTASKNOTE VALUES (1, 1, 'note-1', ?1, 'Finished chapter 4; email jane@acme.test', 'positive', 'N', 780000000)`,
  ).run(d(-1));

  // Task 2: health habit using Streaks' default (empty ZTITLE), 2x/day, 1 partial today + progress 32/64
  db.query(
    `INSERT INTO ZTASK VALUES (2, 'habit-water', '', 'N', 0, 127, 0, 2, 1, 0, 'hk_water', 64.0, 'fl_oz', 0, 2, 0)`,
  ).run();
  db.query(`INSERT INTO ZTASKTEMPORALDATA VALUES (2, 2, ?1, ?2, 0, 32.0, ?3)`).run(
    d(-1),
    d(-2),
    today,
  );
  db.query(`INSERT INTO ZTASKLOGENTRY VALUES (NULL, 2, ?1, ?1, ?1, 'd', 6, 0, 0)`).run(today);
  db.query(`INSERT INTO ZTASKLOGENTRY VALUES (NULL, 2, ?1, ?1, ?1, 'd', 2, 0, 0)`).run(d(-1));
  db.query(`INSERT INTO ZTASKLOGENTRY VALUES (NULL, 2, ?1, ?1, ?1, 'd', 5, 0, 0)`).run(d(-2));

  // Task 3: paused habit
  db.query(
    `INSERT INTO ZTASK VALUES (3, 'habit-stretch', 'Stretch', 'P', 0, 127, 0, 1, 1, 0, '', 600.0, '', 0, 3, 0)`,
  ).run();

  // Task 4: archived habit
  db.query(
    `INSERT INTO ZTASK VALUES (4, 'habit-old', 'Old Habit', 'A', 0, 127, 0, 1, 1, 0, '', 0, '', 0, 4, 0)`,
  ).run();

  // Categories
  db.query(`INSERT INTO ZTASKCATEGORY VALUES (1, 'Evening')`).run();
  db.query(`INSERT INTO Z_4TASKCATEGORIES VALUES (1, 1)`).run();

  db.close();
  return dbPath;
}

function makeRoot(opts: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-streaks-root-"));
  cleanup.push(dir);
  const { egress, ...host_tools } = opts;
  writeFileSync(
    join(dir, "relay.yaml"),
    JSON.stringify(
      {
        schema_version: 2,
        ...(egress ? { node: { egress } } : {}),
        host_tools,
      },
      null,
      2,
    ),
  );
  return dir;
}

async function openClient(
  primary: string,
  opts: { platform?: NodeJS.Platform; readOnly?: boolean; hostRunner?: CommandRunner } = {},
) {
  const handle = await createRelayServer({
    primary,
    noSlack: true,
    ...opts,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await handle.server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

test("readStreaksHabits computes active/best streaks across skips, partial progress, at-risk flags, and allow_habits", () => {
  const now = new Date(2026, 11, 28, 14, 0, 0);
  const dbPath = createSyntheticStreaksDb(now);

  const { date, habits } = readStreaksHabits(dbPath, { now });
  expect(date).toBe("2026-12-28");
  expect(habits.map((h) => h.title)).toEqual(["Read 20 pages", "Drink Water", "Stretch"]);

  const read = habits[0]!;
  expect(read.today_status).toBe("incomplete");
  expect(read.active_streak).toBe(3); // yesterday, -2, -4 with skip on -3 holding
  expect(read.best_streak).toBe(3);
  expect(read.at_risk_today).toBe(true);
  expect(read.categories).toEqual(["Evening"]);
  expect(read.last_7_days).toEqual({ completed: 3, missed: 1, skipped: 1, rate: 0.75 });

  const water = habits[1]!;
  expect(water.today_status).toBe("partial");
  expect(water.completed_segments_today).toBe(1);
  expect(water.times_per_day).toBe(2);
  expect(water.progress).toBe(32);
  expect(water.target).toBe(64);
  expect(water.is_health_task).toBe(true);
  expect(water.at_risk_today).toBe(true);

  const stretch = habits[2]!;
  expect(stretch.today_status).toBe("paused");
  expect(stretch.at_risk_today).toBe(false);
  expect(stretch.is_timed_task).toBe(true);

  const withArchived = readStreaksHabits(dbPath, { now, includeArchived: true }).habits;
  expect(withArchived.map((h) => h.title)).toContain("Old Habit");

  const allowFiltered = readStreaksHabits(dbPath, { now, allowHabits: ["read 20 pages"] }).habits;
  expect(allowFiltered.map((h) => h.id)).toEqual(["habit-read"]);
});

test("readStreaksHistory returns entries, weekday breakdown, and notes; bad schema fails clearly", () => {
  const now = new Date(2026, 11, 28, 14, 0, 0);
  const dbPath = createSyntheticStreaksDb(now);

  const history = readStreaksHistory(dbPath, "Read 20 pages", { now, days: 14 });
  expect(history.habit.id).toBe("habit-read");
  expect(history.entries.length).toBe(5);
  expect(history.notes.length).toBe(1);
  expect(history.notes[0]!.sentiment).toBe("positive");
  const totalCompleted = history.weekday_completion.reduce((sum, b) => sum + b.completed, 0);
  expect(totalCompleted).toBe(3);

  // Unsupported SQLite schema fails with a clear diagnostic rather than crashing silently.
  const badDir = mkdtempSync(join(tmpdir(), "watch-streaks-bad-"));
  cleanup.push(badDir);
  const badDb = join(badDir, "bad.sqlite");
  const db = new Database(badDb);
  db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);");
  db.close();
  expect(() => readStreaksHabits(badDb, { now })).toThrow(/schema unsupported/i);
});

test("streaks MCP tools fail closed when disabled/non-darwin and gate writes on allow_writes, --read-only, and configured shortcuts", async () => {
  const dbPath = createSyntheticStreaksDb(new Date());

  const disabledRoot = makeRoot({ streaks: { enabled: false, db_path: dbPath } });
  const cOff = await openClient(disabledRoot, { platform: "darwin" });
  expect((await cOff.client.listTools()).tools.map((t) => t.name)).not.toContain("streaks_list");
  await cOff.close();

  const fullRoot = makeRoot({
    streaks: {
      enabled: true,
      db_path: dbPath,
      allow_writes: true,
      shortcuts: {
        complete: "Watch Streaks Complete",
        note: "Watch Streaks Note",
        resume: "Watch Streaks Resume",
      },
    },
  });

  // Non-macOS registers zero Streaks tools.
  const cLinux = await openClient(fullRoot, { platform: "linux" });
  expect((await cLinux.client.listTools()).tools.map((t) => t.name)).not.toContain("streaks_list");
  await cLinux.close();

  // --read-only keeps read tools and omits all write tools.
  const cRo = await openClient(fullRoot, { platform: "darwin", readOnly: true });
  const roNames = (await cRo.client.listTools()).tools.map((t) => t.name);
  expect(roNames).toContain("streaks_list");
  expect(roNames).toContain("streaks_history");
  expect(roNames).not.toContain("streaks_complete");
  expect(roNames).not.toContain("streaks_note_record");
  await cRo.close();

  // Read/write registers only shortcuts that are explicitly configured.
  const cRw = await openClient(fullRoot, { platform: "darwin", readOnly: false });
  const rwNames = (await cRw.client.listTools()).tools.map((t) => t.name);
  expect(rwNames).toContain("streaks_complete");
  expect(rwNames).toContain("streaks_note_record");
  expect(rwNames).toContain("streaks_resume");
  expect(rwNames).not.toContain("streaks_miss");
  expect(rwNames).not.toContain("streaks_pause");
  await cRw.close();
});

test("streaks write tools validate habit, invoke shortcuts argv-only with JSON file, clean up temp dir, scrub egress, and audit", async () => {
  const dbPath = createSyntheticStreaksDb(new Date());
  const calls: Array<{
    argv: readonly string[];
    inputPayload: Record<string, unknown> | null;
    inputPath: string;
  }> = [];

  const runner: CommandRunner = {
    async exec(argv) {
      const iIdx = argv.indexOf("-i");
      const oIdx = argv.indexOf("-o");
      const inputPath = iIdx >= 0 ? argv[iIdx + 1]! : "";
      const outputPath = oIdx >= 0 ? argv[oIdx + 1]! : "";
      const inputPayload =
        inputPath && existsSync(inputPath)
          ? (JSON.parse(readFileSync(inputPath, "utf8")) as Record<string, unknown>)
          : null;
      if (outputPath) writeFileSync(outputPath, "completed");
      calls.push({ argv, inputPayload, inputPath });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const root = makeRoot({
    egress: { default_mode: "scrub_local" },
    streaks: {
      enabled: true,
      db_path: dbPath,
      allow_writes: true,
      allow_habits: ["Read 20 pages", "Stretch"],
      shortcuts: {
        complete: "Watch Streaks Complete",
        note: "Watch Streaks Note",
        resume: "Watch Streaks Resume",
      },
    },
  });

  const c = await openClient(root, { platform: "darwin", readOnly: false, hostRunner: runner });
  try {
    // History scrubs PII in note text under scrub_local egress policy.
    const histRes = await c.client.callTool({
      name: "streaks_history",
      arguments: { habit: "read 20 pages", days: 14 },
    });
    expect(histRes.isError).toBeFalsy();
    const histText = (histRes.content as Array<{ text: string }>)[0]!.text;
    expect(histText).not.toContain("jane@acme.test");

    // Completing an allowed active habit passes canonical title/id JSON to /usr/bin/shortcuts.
    const compRes = await c.client.callTool({
      name: "streaks_complete",
      arguments: { habit: "habit-read" },
    });
    expect(compRes.isError).toBeFalsy();
    expect(calls.length).toBe(1);
    expect(calls[0]!.argv[0]).toBe("/usr/bin/shortcuts");
    expect(calls[0]!.argv[1]).toBe("run");
    expect(calls[0]!.argv[2]).toBe("Watch Streaks Complete");
    expect(calls[0]!.inputPayload).toEqual({
      action: "complete",
      task: "Read 20 pages",
      unique_id: "habit-read",
    });
    // Temp file cleaned up after invocation.
    expect(existsSync(calls[0]!.inputPath)).toBe(false);

    // Unlisted habit is refused before invoking shortcuts.
    const blockedRes = await c.client.callTool({
      name: "streaks_complete",
      arguments: { habit: "Drink Water" },
    });
    expect(blockedRes.isError).toBe(true);
    expect(calls.length).toBe(1);

    // Paused habit is refused by streaks_complete, but accepted by streaks_resume.
    const pausedRes = await c.client.callTool({
      name: "streaks_complete",
      arguments: { habit: "Stretch" },
    });
    expect(pausedRes.isError).toBe(true);

    const resumeRes = await c.client.callTool({
      name: "streaks_resume",
      arguments: { habit: "Stretch" },
    });
    expect(resumeRes.isError).toBeFalsy();
    expect(calls[1]!.argv[2]).toBe("Watch Streaks Resume");

    // Note write validates specificDate requirement and forwards structured JSON payload.
    const badNote = await c.client.callTool({
      name: "streaks_note_record",
      arguments: { habit: "Read 20 pages", content: "hi", date_type: "specificDate" },
    });
    expect(badNote.isError).toBe(true);

    const noteRes = await c.client.callTool({
      name: "streaks_note_record",
      arguments: {
        habit: "Read 20 pages",
        content: "Great session",
        date: "2026-12-28",
        write_mode: "append",
      },
    });
    expect(noteRes.isError).toBeFalsy();
    expect(calls[2]!.inputPayload).toEqual({
      action: "note",
      task: "Read 20 pages",
      unique_id: "habit-read",
      content: "Great session",
      date_type: "specificDate",
      date: "2026-12-28",
      write_mode: "append",
    });

    // Audit log recorded streaks calls.
    const auditLines = readFileSync(mcpAuditPath(join(root, ".state")), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { server: string; tool: string; ok: boolean });
    expect(
      auditLines.some((e) => e.server === "streaks" && e.tool === "streaks_complete" && e.ok),
    ).toBe(true);
    expect(
      auditLines.some((e) => e.server === "streaks" && e.tool === "streaks_note_record" && e.ok),
    ).toBe(true);
  } finally {
    await c.close();
  }
});

test("validateShortcutName rejects flag-like and control-character names", () => {
  expect(validateShortcutName("Watch Streaks Complete")).toBe("Watch Streaks Complete");
  expect(validateShortcutName("-bad-flag")).toBeNull();
  expect(validateShortcutName("bad\nname")).toBeNull();
  expect(validateShortcutName("   ")).toBeNull();
});

test("macos-permissions probes Streaks SQLite DB and configured Shortcuts", async () => {
  const dbPath = createSyntheticStreaksDb(new Date());
  const targets = buildMacosPermissionTargets(undefined, {
    streaks: {
      enabled: true,
      db_path: dbPath,
      allow_writes: true,
      shortcuts: {
        complete: "Watch Streaks Complete",
        note: "Missing Shortcut",
      },
    },
  });
  expect(targets.map((t) => t.id)).toEqual(["streaks_db", "streaks_shortcuts"]);

  const runner: CommandRunner = {
    async exec(argv) {
      expect(argv).toEqual(["/usr/bin/shortcuts", "list"]);
      return { exitCode: 0, stdout: "Watch Streaks Complete\nOther Shortcut\n", stderr: "" };
    },
  };
  const results = await runMacosPermissionProbes(targets, { platform: "darwin", runner });
  expect(results[0]!.status).toBe("granted");
  expect(results[1]!.status).toBe("missing");
  expect(results[1]!.detail).toContain("Missing Shortcut");
});
