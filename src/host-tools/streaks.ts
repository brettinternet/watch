/**
 * Opt-in, macOS-only Streaks.app habit-tracking host tools.
 *
 * Reads habit definitions, daily/weekly completion history, HealthKit/timer progress, and notes
 * strictly read-only from Streaks' local Core Data SQLite store (never launches Streaks.app and
 * never writes to the Core Data/CloudKit store directly).
 *
 * Optional write tools (`allow_writes: true` and `!readOnly`) invoke user-configured macOS
 * Shortcuts via `/usr/bin/shortcuts run` (argv-only, secret-stripped env, hard timeout) so
 * mutations flow through Streaks' native AppIntents and stay CloudKit-synced across Apple devices.
 *
 * Habit titles and notes are untrusted user data; all tools run through core egress scrubbing,
 * output bounding, secret error redaction, and mode-0600 `.state/mcp-audit.jsonl`.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { expand, registerHostToolSchema } from "../core/config";
import type { ToolResult } from "../core/types";
import {
  bunCommandRunner,
  type CommandRunner,
  type HostToolContext,
  runAuditedHostTool,
} from "./runner";

const APPLE_EPOCH_OFFSET_MS = 978_307_200_000;
const DAY_MS = 86_400_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SHORTCUT_NAME_LEN = 200;

export const STREAKS_WRITE_ACTIONS = [
  "complete",
  "miss",
  "note",
  "pause",
  "resume",
  "timer_start",
  "timer_stop",
] as const;
export type StreaksWriteAction = (typeof STREAKS_WRITE_ACTIONS)[number];

export const STREAKS_NOTE_DATE_TYPES = ["today", "pinned", "specificDate"] as const;
export type StreaksNoteDateType = (typeof STREAKS_NOTE_DATE_TYPES)[number];

export const STREAKS_NOTE_WRITE_MODES = ["replace", "append", "onlyIfEmpty"] as const;
export type StreaksNoteWriteMode = (typeof STREAKS_NOTE_WRITE_MODES)[number];

/** Map from Streaks write actions to installed macOS Shortcut names. */
export const StreaksShortcutsSchema = z
  .object({
    complete: z.string().min(1).optional(),
    miss: z.string().min(1).optional(),
    note: z.string().min(1).optional(),
    pause: z.string().min(1).optional(),
    resume: z.string().min(1).optional(),
    timer_start: z.string().min(1).optional(),
    timer_stop: z.string().min(1).optional(),
  })
  .strict();
export type StreaksShortcutsConfig = z.infer<typeof StreaksShortcutsSchema>;

/** Opt-in, macOS-only Streaks.app host tools configuration (fail-closed by default). */
export const StreaksConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Override path to Streaks Core Data SQLite database. */
    db_path: z.string().min(1).transform(expand).optional(),
    /** Enable CloudKit-safe writes through configured macOS Shortcuts wrappers. */
    allow_writes: z.boolean().default(false),
    /** Named macOS Shortcuts invoked via `/usr/bin/shortcuts run` per write action. */
    shortcuts: StreaksShortcutsSchema.default({}),
    /** Optional allowlist of habit titles (case-insensitive) or unique IDs. Empty = all habits. */
    allow_habits: z.array(z.string().min(1)).default([]),
    /** Timeout in ms for `/usr/bin/shortcuts run` invocations. */
    shortcut_timeout_ms: z.number().int().min(1_000).max(60_000).default(15_000),
  })
  .strict();
export type StreaksConfig = z.infer<typeof StreaksConfigSchema>;

declare module "../core/config" {
  interface HostToolConfigMap {
    streaks: StreaksConfig;
  }
}

registerHostToolSchema("streaks", StreaksConfigSchema);

export type StreaksTodayStatus =
  "complete" | "partial" | "incomplete" | "missed" | "skipped" | "paused";

export type StreaksHabitStatus = "active" | "paused" | "archived";

export type StreaksSchedule =
  | { kind: "daily" }
  | { kind: "days_of_week"; days: string[]; mask: number }
  | { kind: "days_per_week"; days_per_week: number }
  | { kind: "times_per_week"; times_per_week: number }
  | { kind: "custom"; days_mode: number };

export type StreaksWindowStats = {
  completed: number;
  missed: number;
  skipped: number;
  rate: number | null;
};

export type StreaksHabitSummary = {
  id: string;
  title: string;
  status: StreaksHabitStatus;
  categories: string[];
  is_negative: boolean;
  is_health_task: boolean;
  health_type: string | null;
  is_timed_task: boolean;
  schedule: StreaksSchedule;
  times_per_day: number;
  completed_segments_today: number;
  today_status: StreaksTodayStatus;
  is_due_today: boolean;
  at_risk_today: boolean;
  active_streak: number;
  best_streak: number;
  last_completed: string | null;
  last_missed: string | null;
  last_skipped: string | null;
  snoozed_until: string | null;
  progress: number | null;
  target: number | null;
  unit: string | null;
  last_7_days: StreaksWindowStats;
  last_30_days: StreaksWindowStats;
  active_timer: { started_at: string } | null;
};

export type StreaksLogEntry = {
  date: string;
  period_from: string | null;
  period_to: string | null;
  period_type: string;
  entry_type: string;
  progress: number | null;
  progress_total: number | null;
};

export type StreaksNote = {
  id: string;
  date: string | null;
  content: string;
  sentiment: string | null;
  status: string | null;
  created_at: string | null;
};

export type StreaksWeekdayBucket = {
  day: string;
  completed: number;
  missed: number;
  skipped: number;
};

export type StreaksHistoryResult = {
  habit: StreaksHabitSummary;
  window_days: number;
  weekday_completion: StreaksWeekdayBucket[];
  entries: StreaksLogEntry[];
  notes: StreaksNote[];
};

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** Default Group Container paths for Streaks' Core Data stores on macOS. */
export function defaultStreaksDbPaths(home = homedir()): string[] {
  const dir = join(home, "Library", "Group Containers", "group.com.streaksapp.streak.today");
  return [join(dir, "Streaks-CloudKit.sqlite"), join(dir, "Streaks-Local.sqlite")];
}

/** Resolves the Streaks SQLite database path from config or macOS Group Container defaults. */
export function resolveStreaksDbPath(
  config: Pick<StreaksConfig, "db_path"> | undefined,
  home = homedir(),
): string {
  if (config?.db_path) return config.db_path;
  const candidates = defaultStreaksDbPaths(home);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/** Validates an Apple Shortcut name for safe argv-only invocation. */
export function validateShortcutName(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SHORTCUT_NAME_LEN ||
    trimmed.startsWith("-") ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/** Formats a local Date into a Streaks YYYYMMDD integer. */
export function formatLocalYmd(date: Date): number {
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

/** Converts a YYYYMMDD integer to an ISO `YYYY-MM-DD` string, or null when invalid/zero. */
export function ymdToIso(ymd: number | null | undefined): string | null {
  if (!ymd || !Number.isInteger(ymd) || ymd < 19700101 || ymd > 99991231) return null;
  const year = Math.floor(ymd / 10_000);
  const month = Math.floor((ymd % 10_000) / 100);
  const day = ymd % 100;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Converts a YYYYMMDD integer to a UTC midnight epoch ms for calendar day arithmetic. */
function ymdToUtcMs(ymd: number): number {
  const year = Math.floor(ymd / 10_000);
  const month = Math.floor((ymd % 10_000) / 100);
  const day = ymd % 100;
  return Date.UTC(year, month - 1, day);
}

/** Shifts a YYYYMMDD integer by `deltaDays` calendar days. */
export function shiftYmd(ymd: number, deltaDays: number): number {
  const d = new Date(ymdToUtcMs(ymd) + deltaDays * DAY_MS);
  return d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/** Day-of-week index (0=Sun..6=Sat) for a YYYYMMDD integer. */
function ymdWeekday(ymd: number): number {
  return new Date(ymdToUtcMs(ymd)).getUTCDay();
}

/** Converts an Apple Core Data timestamp (seconds since 2001-01-01) to ISO-8601 UTC. */
function coreDataTsToIso(ts: number | null | undefined): string | null {
  if (ts === null || ts === undefined || !Number.isFinite(ts) || ts === 0) return null;
  return new Date(APPLE_EPOCH_OFFSET_MS + Math.round(ts * 1000)).toISOString();
}

/** Maps Streaks `ZTASKLOGENTRY.ZENTRYTYPE` integer codes to descriptive names. */
export function decodeEntryType(code: number): string {
  switch (code) {
    case 1:
      return "completed";
    case 2:
      return "completed_auto";
    case 3:
      return "skipped";
    case 4:
      return "skipped_auto";
    case 5:
      return "missed_auto";
    case 6:
      return "partial";
    case 7:
      return "missed";
    case 11:
      return "progress";
    case 15:
      return "health_update";
    default:
      return `other_${code}`;
  }
}

function isCompletionCode(code: number): boolean {
  return code === 1 || code === 2;
}

function isSkipCode(code: number): boolean {
  return code === 3 || code === 4;
}

function isMissCode(code: number): boolean {
  return code === 5 || code === 7;
}

/** Decodes Streaks `ZTASK` scheduling columns into a structured schedule object. */
export function decodeSchedule(
  daysMode: number,
  daysOfWeekMask: number,
  daysPerWeek: number,
): StreaksSchedule {
  if (daysMode === 0) {
    const mask = daysOfWeekMask > 0 ? daysOfWeekMask & 0x7f : 0x7f;
    if (mask === 0x7f) return { kind: "daily" };
    const days: string[] = [];
    for (let i = 0; i < 7; i++) {
      if ((mask & (1 << i)) !== 0) days.push(WEEKDAY_NAMES[i]!);
    }
    return { kind: "days_of_week", days, mask };
  }
  if (daysMode === 1 && daysPerWeek > 0) {
    return { kind: "days_per_week", days_per_week: daysPerWeek };
  }
  if (daysMode === 6 && daysPerWeek > 0) {
    return { kind: "times_per_week", times_per_week: daysPerWeek };
  }
  return { kind: "custom", days_mode: daysMode };
}

const HEALTH_TYPE_LABELS: Readonly<Record<string, string>> = {
  hk_bedtime: "Sleep",
  hk_breathe: "Mindful Minutes",
  hk_distance: "Walking + Running Distance",
  hk_record_state_of_mind: "State of Mind",
  hk_toothbrushing_brush: "Brush Teeth",
  hk_water: "Drink Water",
  hk_workout_streaks: "Workout",
};

/** Derives a human-readable fallback title when a HealthKit task uses Streaks' default (empty ZTITLE). */
export function fallbackHabitTitle(healthType: string | null, id: string): string {
  if (healthType) {
    const known = HEALTH_TYPE_LABELS[healthType];
    if (known) return known;
    const words = healthType
      .replace(/^hk_/, "")
      .split("_")
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
    if (words.length > 0) return words.join(" ");
  }
  return id;
}

function mapTaskStatus(rawStatus: string | null | undefined): StreaksHabitStatus | "deleted" {
  const s = (rawStatus ?? "N").trim().toUpperCase();
  if (s === "A") return "archived";
  if (s === "P") return "paused";
  if (s === "D") return "deleted";
  return "active";
}

type RawTaskRow = {
  pk: number;
  unique_id: string | null;
  title: string | null;
  status: string | null;
  days_mode: number | null;
  days_of_week: number | null;
  days_per_week: number | null;
  times_per_day: number | null;
  first_day_of_week: number | null;
  is_negative: number | null;
  type_name: string | null;
  type_target: number | null;
  type_unit: string | null;
  snooze_date: number | null;
  display_order: number | null;
  page_number: number | null;
  td_last_completed: number | null;
  td_last_missed: number | null;
  td_last_skipped: number | null;
  td_progress: number | null;
  td_progress_date: number | null;
};

type RawLogRow = {
  task_pk: number;
  entry_date: number;
  period_from: number | null;
  period_to: number | null;
  period_type: string | null;
  entry_type: number;
  progress: number | null;
  progress_total: number | null;
};

type RawNoteRow = {
  unique_id: string | null;
  note_date: number | null;
  content: string | null;
  sentiment: string | null;
  status: string | null;
  created_ts: number | null;
};

type DayOutcome = "complete" | "skip" | "partial" | "miss";

const OUTCOME_RANK: Record<DayOutcome, number> = {
  complete: 4,
  skip: 3,
  partial: 2,
  miss: 1,
};

function mergeDayOutcome(prev: DayOutcome | undefined, code: number): DayOutcome | undefined {
  let next: DayOutcome | undefined;
  if (isCompletionCode(code)) next = "complete";
  else if (isSkipCode(code)) next = "skip";
  else if (code === 6) next = "partial";
  else if (isMissCode(code)) next = "miss";
  if (!next) return prev;
  if (!prev || OUTCOME_RANK[next] > OUTCOME_RANK[prev]) return next;
  return prev;
}

function computeWindowStats(
  outcomesByDate: ReadonlyMap<number, DayOutcome>,
  todayYmd: number,
  windowDays: number,
): StreaksWindowStats {
  const startYmd = shiftYmd(todayYmd, -(windowDays - 1));
  let completed = 0;
  let missed = 0;
  let skipped = 0;
  for (const [ymd, outcome] of outcomesByDate) {
    if (ymd < startYmd || ymd > todayYmd) continue;
    if (outcome === "complete") completed++;
    else if (outcome === "miss") missed++;
    else if (outcome === "skip") skipped++;
  }
  const denom = completed + missed;
  const rate = denom > 0 ? Math.round((completed / denom) * 1000) / 1000 : null;
  return { completed, missed, skipped, rate };
}

/**
 * Pure habit metrics evaluator from Streaks log entries and temporal data.
 * Computes active/best streak, today's status, 7d/30d completion rates, and `at_risk_today`.
 */
export function computeHabitMetrics(opts: {
  entries: readonly RawLogRow[];
  status: StreaksHabitStatus;
  schedule: StreaksSchedule;
  timesPerDay: number;
  firstDayOfWeek: number;
  todayYmd: number;
  snoozeDate: number;
  tdLastCompleted: number;
  tdLastMissed: number;
  tdLastSkipped: number;
}): {
  todayStatus: StreaksTodayStatus;
  completedSegmentsToday: number;
  isDueToday: boolean;
  atRiskToday: boolean;
  activeStreak: number;
  bestStreak: number;
  lastCompleted: string | null;
  lastMissed: string | null;
  lastSkipped: string | null;
  last7Days: StreaksWindowStats;
  last30Days: StreaksWindowStats;
} {
  const { entries, status, schedule, timesPerDay, todayYmd, snoozeDate } = opts;
  const isWeeklyPeriod =
    schedule.kind === "times_per_week" ||
    (entries.length > 0 && entries.every((e) => (e.period_type ?? "d") === "w"));

  const outcomesByDate = new Map<number, DayOutcome>();
  const weeklyOutcomes = new Map<number, DayOutcome>();
  let partialCountToday = 0;
  let hasCompleteToday = false;
  let latestCompletedYmd = opts.tdLastCompleted > 0 ? opts.tdLastCompleted : 0;
  let latestMissedYmd = opts.tdLastMissed > 0 ? opts.tdLastMissed : 0;
  let latestSkippedYmd = opts.tdLastSkipped > 0 ? opts.tdLastSkipped : 0;

  for (const e of entries) {
    if (!e.entry_date || e.entry_date <= 0) continue;
    const pType = (e.period_type ?? "d").toLowerCase();
    if (isCompletionCode(e.entry_type)) {
      if (e.entry_date > latestCompletedYmd) latestCompletedYmd = e.entry_date;
      if (e.entry_date === todayYmd) hasCompleteToday = true;
    } else if (isMissCode(e.entry_type)) {
      if (e.entry_date > latestMissedYmd) latestMissedYmd = e.entry_date;
    } else if (isSkipCode(e.entry_type)) {
      if (e.entry_date > latestSkippedYmd) latestSkippedYmd = e.entry_date;
    } else if (e.entry_type === 6 && e.entry_date === todayYmd) {
      partialCountToday++;
    }

    const mergedDay = mergeDayOutcome(outcomesByDate.get(e.entry_date), e.entry_type);
    if (mergedDay) outcomesByDate.set(e.entry_date, mergedDay);

    if (pType === "w") {
      const periodKey = e.period_to && e.period_to > 0 ? e.period_to : e.entry_date;
      const mergedWeek = mergeDayOutcome(weeklyOutcomes.get(periodKey), e.entry_type);
      if (mergedWeek) weeklyOutcomes.set(periodKey, mergedWeek);
    }
  }

  const completedSegmentsToday = hasCompleteToday
    ? Math.max(timesPerDay, partialCountToday)
    : Math.min(timesPerDay, partialCountToday);

  // Determine active & best streak.
  let activeStreak = 0;
  let bestStreak = 0;

  if (isWeeklyPeriod && weeklyOutcomes.size > 0) {
    const sortedPeriods = [...weeklyOutcomes.entries()].sort((a, b) => a[0] - b[0]);
    let run = 0;
    for (const [, outcome] of sortedPeriods) {
      if (outcome === "complete") {
        run++;
        if (run > bestStreak) bestStreak = run;
      } else if (outcome === "miss") {
        run = 0;
      }
    }
    // Walk backwards from most recent period; if latest period is within the current week or last 7 days.
    const latestPeriod = sortedPeriods.at(-1);
    if (latestPeriod && shiftYmd(todayYmd, -7) <= latestPeriod[0]) {
      let backRun = 0;
      for (let i = sortedPeriods.length - 1; i >= 0; i--) {
        const [, outcome] = sortedPeriods[i]!;
        if (outcome === "complete") backRun++;
        else if (outcome === "skip") continue;
        else break;
      }
      activeStreak = backRun;
    }
  } else if (outcomesByDate.size > 0) {
    const sortedDates = [...outcomesByDate.entries()].sort((a, b) => a[0] - b[0]);
    let run = 0;
    let prevYmd: number | null = null;
    for (const [ymd, outcome] of sortedDates) {
      if (prevYmd !== null && shiftYmd(prevYmd, 1) < ymd) {
        // Unrecorded gap days break daily streak unless we only care about explicit misses;
        // Streaks records explicit missed_auto (5) rows for active daily tasks, so a gap > 1 day
        // indicates an unrecorded pause/inactive period.
        run = 0;
      }
      if (outcome === "complete") {
        run++;
        if (run > bestStreak) bestStreak = run;
      } else if (outcome === "miss") {
        run = 0;
      }
      prevYmd = ymd;
    }

    // Active streak walks backward from today (if completed today) or yesterday (while today is still open).
    const todayOutcome = outcomesByDate.get(todayYmd);
    if (todayOutcome !== "miss") {
      let cursor =
        todayOutcome === "complete" || todayOutcome === "skip" ? todayYmd : shiftYmd(todayYmd, -1);
      for (let i = 0; i < 3650; i++) {
        const outcome = outcomesByDate.get(cursor);
        if (outcome === "complete") {
          activeStreak++;
        } else if (outcome === "skip") {
          // Skips hold the streak without incrementing.
        } else {
          break;
        }
        cursor = shiftYmd(cursor, -1);
      }
    }
  }

  // Determine today's status.
  const isSnoozed = snoozeDate >= todayYmd;
  const todayOutcome = outcomesByDate.get(todayYmd);
  let todayStatus: StreaksTodayStatus;
  if (status === "paused" || isSnoozed) {
    todayStatus = "paused";
  } else if (todayOutcome === "complete" || latestCompletedYmd === todayYmd) {
    todayStatus = "complete";
  } else if (todayOutcome === "miss" || latestMissedYmd === todayYmd) {
    todayStatus = "missed";
  } else if (todayOutcome === "skip" || latestSkippedYmd === todayYmd) {
    todayStatus = "skipped";
  } else if (todayOutcome === "partial" || completedSegmentsToday > 0) {
    todayStatus = "partial";
  } else {
    todayStatus = "incomplete";
  }

  // Determine whether the habit is due today.
  let isDueToday = status === "active" && !isSnoozed;
  if (isDueToday) {
    if (schedule.kind === "days_of_week") {
      isDueToday = (schedule.mask & (1 << ymdWeekday(todayYmd))) !== 0;
    } else if (schedule.kind === "days_per_week" || schedule.kind === "times_per_week") {
      const targetPerWeek =
        schedule.kind === "days_per_week" ? schedule.days_per_week : schedule.times_per_week;
      const firstDow = opts.firstDayOfWeek === 2 ? 1 : 0; // Apple weekday 1=Sun, 2=Mon
      const todayDow = ymdWeekday(todayYmd);
      const offsetFromStart = (todayDow - firstDow + 7) % 7;
      const weekStart = shiftYmd(todayYmd, -offsetFromStart);
      let completedThisWeek = 0;
      for (const [ymd, outcome] of outcomesByDate) {
        if (ymd >= weekStart && ymd <= todayYmd && outcome === "complete") {
          completedThisWeek++;
        }
      }
      isDueToday = completedThisWeek < targetPerWeek;
    }
  }

  const atRiskToday =
    status === "active" &&
    !isSnoozed &&
    (todayStatus === "incomplete" || todayStatus === "partial") &&
    (isDueToday || activeStreak > 0);

  return {
    todayStatus,
    completedSegmentsToday,
    isDueToday,
    atRiskToday,
    activeStreak,
    bestStreak,
    lastCompleted: ymdToIso(latestCompletedYmd),
    lastMissed: ymdToIso(latestMissedYmd),
    lastSkipped: ymdToIso(latestSkippedYmd),
    last7Days: computeWindowStats(outcomesByDate, todayYmd, 7),
    last30Days: computeWindowStats(outcomesByDate, todayYmd, 30),
  };
}

function getTableColumns(db: Database, table: string): Set<string> | null {
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
    )
    .get(table);
  if (!row) return null;
  const cols = db.query<{ name: string }, []>(`PRAGMA table_info("${table}")`).all();
  return new Set(cols.map((c) => c.name));
}

function openStreaksDbReadOnly(dbPath: string): Database {
  if (!existsSync(dbPath)) {
    throw new Error(
      `Streaks database not found at ${dbPath} (ensure Streaks.app is installed and has synced)`,
    );
  }
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/authorization denied|SQLITE_AUTH|EPERM|EACCES|not permitted|unable to open/i.test(msg)) {
      throw new Error(`cannot open ${dbPath} (requires Full Disk Access): ${msg}`);
    }
    throw err;
  }

  const taskCols = getTableColumns(db, "ZTASK");
  const logCols = getTableColumns(db, "ZTASKLOGENTRY");
  if (!taskCols || !logCols) {
    db.close();
    throw new Error(
      `Streaks database schema unsupported at ${dbPath}: expected ZTASK and ZTASKLOGENTRY tables`,
    );
  }
  for (const col of ["Z_PK", "ZTITLE", "ZSTATUS"]) {
    if (!taskCols.has(col)) {
      db.close();
      throw new Error(`Streaks database schema unsupported: ZTASK missing required column ${col}`);
    }
  }
  for (const col of ["ZTASK", "ZENTRYDATE", "ZENTRYTYPE"]) {
    if (!logCols.has(col)) {
      db.close();
      throw new Error(
        `Streaks database schema unsupported: ZTASKLOGENTRY missing required column ${col}`,
      );
    }
  }
  return db;
}

function isHabitAllowed(
  habit: { id: string; title: string },
  allowHabits: readonly string[],
): boolean {
  if (allowHabits.length === 0) return true;
  const idLower = habit.id.toLowerCase();
  const titleLower = habit.title.trim().toLowerCase();
  return allowHabits.some((a) => {
    const norm = a.trim().toLowerCase();
    return norm === idLower || norm === titleLower;
  });
}

/** Reads all habits with computed streak & coaching metrics from Streaks' Core Data SQLite store. */
export function readStreaksHabits(
  dbPath: string,
  opts: {
    now?: Date;
    includeArchived?: boolean;
    allowHabits?: readonly string[];
  } = {},
): { date: string; habits: StreaksHabitSummary[] } {
  const now = opts.now ?? new Date();
  const todayYmd = formatLocalYmd(now);
  const allowHabits = opts.allowHabits ?? [];
  const db = openStreaksDbReadOnly(dbPath);
  try {
    const taskCols = getTableColumns(db, "ZTASK")!;
    const tdCols = getTableColumns(db, "ZTASKTEMPORALDATA");
    const catCols = getTableColumns(db, "ZTASKCATEGORY");
    const joinCols = getTableColumns(db, "Z_4TASKCATEGORIES");
    const timerCols = getTableColumns(db, "ZTASKTIMER");

    const col = (name: string, alias: string) =>
      taskCols.has(name) ? `t.${name} AS ${alias}` : `NULL AS ${alias}`;
    const tdCol = (name: string, alias: string) =>
      tdCols?.has(name) ? `td.${name} AS ${alias}` : `NULL AS ${alias}`;

    const taskSql = `
      SELECT
        t.Z_PK AS pk,
        ${col("ZUNIQUEID", "unique_id")},
        t.ZTITLE AS title,
        t.ZSTATUS AS status,
        ${col("ZDAYSMODE", "days_mode")},
        ${col("ZDAYSOFWEEK", "days_of_week")},
        ${col("ZDAYSPERWEEK", "days_per_week")},
        ${col("ZDAYSTIMESPERDAY", "times_per_day")},
        ${col("ZFIRSTDAYOFWEEKVALUE", "first_day_of_week")},
        ${col("ZISNEGATIVE", "is_negative")},
        ${col("ZTYPENAME", "type_name")},
        ${col("ZTYPETARGET", "type_target")},
        ${col("ZTYPEUNIT", "type_unit")},
        ${col("ZSNOOZEDATE", "snooze_date")},
        ${col("ZDISPLAYORDER", "display_order")},
        ${col("ZPAGENUMBER", "page_number")},
        ${tdCol("ZLASTCOMPLETED", "td_last_completed")},
        ${tdCol("ZLASTMISSED", "td_last_missed")},
        ${tdCol("ZLASTSKIPPED", "td_last_skipped")},
        ${tdCol("ZPROGRESS", "td_progress")},
        ${tdCol("ZPROGRESSDATE", "td_progress_date")}
      FROM ZTASK t
      ${tdCols ? "LEFT JOIN ZTASKTEMPORALDATA td ON td.ZTASK = t.Z_PK" : ""}
      ORDER BY COALESCE(${taskCols.has("ZPAGENUMBER") ? "t.ZPAGENUMBER" : "0"}, 0) ASC,
               COALESCE(${taskCols.has("ZDISPLAYORDER") ? "t.ZDISPLAYORDER" : "t.Z_PK"}, t.Z_PK) ASC,
               t.Z_PK ASC
    `;
    const taskRows = db.query<RawTaskRow, []>(taskSql).all();

    // Categories by task PK.
    const categoriesByTask = new Map<number, string[]>();
    if (catCols?.has("ZTITLE") && joinCols?.has("Z_4TASKS") && joinCols.has("Z_5TASKCATEGORIES")) {
      const catRows = db
        .query<{ task_pk: number; title: string | null }, []>(
          `SELECT j.Z_4TASKS AS task_pk, c.ZTITLE AS title
           FROM Z_4TASKCATEGORIES j
           JOIN ZTASKCATEGORY c ON c.Z_PK = j.Z_5TASKCATEGORIES
           ORDER BY c.ZTITLE ASC`,
        )
        .all();
      for (const r of catRows) {
        const name = r.title?.trim();
        if (!name) continue;
        const list = categoriesByTask.get(r.task_pk);
        if (list) list.push(name);
        else categoriesByTask.set(r.task_pk, [name]);
      }
    }

    // Active timers by task PK.
    const timersByTask = new Map<number, { started_at: string }>();
    if (timerCols?.has("ZTASK") && timerCols.has("ZSTART")) {
      const timerRows = db
        .query<{ task_pk: number; start_ts: number | null; finish_ts: number | null }, []>(
          `SELECT ZTASK AS task_pk, ZSTART AS start_ts, ${timerCols.has("ZFINISH") ? "ZFINISH" : "NULL"} AS finish_ts
           FROM ZTASKTIMER
           WHERE ZSTART IS NOT NULL AND ZSTART != 0`,
        )
        .all();
      for (const r of timerRows) {
        if (r.finish_ts !== null && r.finish_ts !== 0) continue;
        const startedAt = coreDataTsToIso(r.start_ts);
        if (startedAt) timersByTask.set(r.task_pk, { started_at: startedAt });
      }
    }

    // Log entries grouped by task PK.
    const logCols = getTableColumns(db, "ZTASKLOGENTRY")!;
    const logRows = db
      .query<RawLogRow, []>(
        `SELECT
           ZTASK AS task_pk,
           ZENTRYDATE AS entry_date,
           ${logCols.has("ZENTRYPERIODFROM") ? "ZENTRYPERIODFROM" : "NULL"} AS period_from,
           ${logCols.has("ZENTRYPERIODTO") ? "ZENTRYPERIODTO" : "NULL"} AS period_to,
           ${logCols.has("ZENTRYPERIODTYPE") ? "ZENTRYPERIODTYPE" : "'d'"} AS period_type,
           ZENTRYTYPE AS entry_type,
           ${logCols.has("ZPROGRESS") ? "ZPROGRESS" : "NULL"} AS progress,
           ${logCols.has("ZPROGRESSTOTAL") ? "ZPROGRESSTOTAL" : "NULL"} AS progress_total
         FROM ZTASKLOGENTRY
         WHERE ZENTRYDATE IS NOT NULL AND ZENTRYDATE > 0
         ORDER BY ZENTRYDATE ASC, Z_PK ASC`,
      )
      .all();
    const logsByTask = new Map<number, RawLogRow[]>();
    for (const r of logRows) {
      const list = logsByTask.get(r.task_pk);
      if (list) list.push(r);
      else logsByTask.set(r.task_pk, [r]);
    }

    const habits: StreaksHabitSummary[] = [];
    for (const row of taskRows) {
      const mappedStatus = mapTaskStatus(row.status);
      if (mappedStatus === "deleted") continue;
      if (mappedStatus === "archived" && !opts.includeArchived) continue;
      const id = (row.unique_id ?? "").trim() || `task-${row.pk}`;
      const healthType = (row.type_name ?? "").trim() || null;
      const title = (row.title ?? "").trim() || fallbackHabitTitle(healthType, id);
      if (!isHabitAllowed({ id, title }, allowHabits)) continue;

      const schedule = decodeSchedule(
        Number(row.days_mode ?? 0),
        Number(row.days_of_week ?? 127),
        Number(row.days_per_week ?? 0),
      );
      const timesPerDay = Math.max(1, Number(row.times_per_day ?? 1));
      const metrics = computeHabitMetrics({
        entries: logsByTask.get(row.pk) ?? [],
        status: mappedStatus,
        schedule,
        timesPerDay,
        firstDayOfWeek: Number(row.first_day_of_week ?? 1),
        todayYmd,
        snoozeDate: Number(row.snooze_date ?? 0),
        tdLastCompleted: Number(row.td_last_completed ?? 0),
        tdLastMissed: Number(row.td_last_missed ?? 0),
        tdLastSkipped: Number(row.td_last_skipped ?? 0),
      });

      const target =
        row.type_target !== null && row.type_target !== undefined && row.type_target > 0
          ? row.type_target
          : null;
      const progress =
        row.td_progress !== null &&
        row.td_progress !== undefined &&
        Number(row.td_progress_date ?? 0) === todayYmd
          ? row.td_progress
          : null;
      const isTimedTask = healthType === null && target !== null && target > 0;

      habits.push({
        id,
        title,
        status: mappedStatus,
        categories: categoriesByTask.get(row.pk) ?? [],
        is_negative: Boolean(row.is_negative),
        is_health_task: Boolean(healthType),
        health_type: healthType,
        is_timed_task: isTimedTask,
        schedule,
        times_per_day: timesPerDay,
        completed_segments_today: metrics.completedSegmentsToday,
        today_status: metrics.todayStatus,
        is_due_today: metrics.isDueToday,
        at_risk_today: metrics.atRiskToday,
        active_streak: metrics.activeStreak,
        best_streak: metrics.bestStreak,
        last_completed: metrics.lastCompleted,
        last_missed: metrics.lastMissed,
        last_skipped: metrics.lastSkipped,
        snoozed_until:
          row.snooze_date && row.snooze_date >= todayYmd ? ymdToIso(row.snooze_date) : null,
        progress,
        target,
        unit: (row.type_unit ?? "").trim() || null,
        last_7_days: metrics.last7Days,
        last_30_days: metrics.last30Days,
        active_timer: timersByTask.get(row.pk) ?? null,
      });
    }

    return { date: ymdToIso(todayYmd)!, habits };
  } finally {
    db.close();
  }
}

/** Reads recent completion entries, weekday breakdown, and notes for one habit. */
export function readStreaksHistory(
  dbPath: string,
  habitQuery: string,
  opts: {
    now?: Date;
    days?: number;
    includeNotes?: boolean;
    allowHabits?: readonly string[];
  } = {},
): StreaksHistoryResult {
  const now = opts.now ?? new Date();
  const todayYmd = formatLocalYmd(now);
  const windowDays = Math.min(365, Math.max(1, Math.floor(opts.days ?? 30)));
  const startYmd = shiftYmd(todayYmd, -(windowDays - 1));
  const queryNorm = habitQuery.trim().toLowerCase();
  if (!queryNorm) throw new Error("habit must be a non-empty title or unique ID");

  const { habits } = readStreaksHabits(dbPath, {
    now,
    includeArchived: true,
    allowHabits: opts.allowHabits,
  });

  const matched =
    habits.find((h) => h.id.toLowerCase() === queryNorm) ??
    habits.find((h) => h.title.toLowerCase() === queryNorm);
  if (!matched) {
    throw new Error(`Streaks habit "${habitQuery}" not found (or not in allow_habits)`);
  }

  const db = openStreaksDbReadOnly(dbPath);
  try {
    const taskCols = getTableColumns(db, "ZTASK")!;
    const fallbackPkMatch = /^task-(\d+)$/.exec(matched.id);
    const pkRow = fallbackPkMatch
      ? { pk: Number(fallbackPkMatch[1]) }
      : taskCols.has("ZUNIQUEID")
        ? db
            .query<{ pk: number }, [string, string]>(
              `SELECT Z_PK AS pk FROM ZTASK WHERE LOWER(ZUNIQUEID) = ?1 OR LOWER(ZTITLE) = ?2 LIMIT 1`,
            )
            .get(matched.id.toLowerCase(), matched.title.toLowerCase())
        : db
            .query<{ pk: number }, [string]>(
              `SELECT Z_PK AS pk FROM ZTASK WHERE LOWER(ZTITLE) = ?1 LIMIT 1`,
            )
            .get(matched.title.toLowerCase());
    if (!pkRow) throw new Error(`Streaks habit "${habitQuery}" disappeared during read`);

    const logCols = getTableColumns(db, "ZTASKLOGENTRY")!;
    const rawLogs = db
      .query<RawLogRow, [number, number, number]>(
        `SELECT
           ZTASK AS task_pk,
           ZENTRYDATE AS entry_date,
           ${logCols.has("ZENTRYPERIODFROM") ? "ZENTRYPERIODFROM" : "NULL"} AS period_from,
           ${logCols.has("ZENTRYPERIODTO") ? "ZENTRYPERIODTO" : "NULL"} AS period_to,
           ${logCols.has("ZENTRYPERIODTYPE") ? "ZENTRYPERIODTYPE" : "'d'"} AS period_type,
           ZENTRYTYPE AS entry_type,
           ${logCols.has("ZPROGRESS") ? "ZPROGRESS" : "NULL"} AS progress,
           ${logCols.has("ZPROGRESSTOTAL") ? "ZPROGRESSTOTAL" : "NULL"} AS progress_total
         FROM ZTASKLOGENTRY
         WHERE ZTASK = ?1 AND ZENTRYDATE >= ?2 AND ZENTRYDATE <= ?3
         ORDER BY ZENTRYDATE DESC, Z_PK DESC`,
      )
      .all(pkRow.pk, startYmd, todayYmd);

    const dayOutcomes = new Map<number, DayOutcome>();
    const entries: StreaksLogEntry[] = [];
    for (const r of rawLogs) {
      const iso = ymdToIso(r.entry_date);
      if (!iso) continue;
      const merged = mergeDayOutcome(dayOutcomes.get(r.entry_date), r.entry_type);
      if (merged) dayOutcomes.set(r.entry_date, merged);
      entries.push({
        date: iso,
        period_from: ymdToIso(r.period_from),
        period_to: ymdToIso(r.period_to),
        period_type: (r.period_type ?? "d").toLowerCase(),
        entry_type: decodeEntryType(r.entry_type),
        progress:
          r.progress !== null && r.progress !== undefined && r.progress > 0 ? r.progress : null,
        progress_total:
          r.progress_total !== null && r.progress_total !== undefined && r.progress_total > 0
            ? r.progress_total
            : null,
      });
    }

    const buckets: StreaksWeekdayBucket[] = WEEKDAY_NAMES.map((day) => ({
      day,
      completed: 0,
      missed: 0,
      skipped: 0,
    }));
    for (const [ymd, outcome] of dayOutcomes) {
      const bucket = buckets[ymdWeekday(ymd)]!;
      if (outcome === "complete") bucket.completed++;
      else if (outcome === "miss") bucket.missed++;
      else if (outcome === "skip") bucket.skipped++;
    }

    const notes: StreaksNote[] = [];
    if (opts.includeNotes !== false) {
      const noteCols = getTableColumns(db, "ZTASKNOTE");
      if (noteCols?.has("ZTASK") && noteCols.has("ZCONTENT")) {
        const rawNotes = db
          .query<RawNoteRow, [number, number]>(
            `SELECT
               ${noteCols.has("ZUNIQUEID") ? "ZUNIQUEID" : "NULL"} AS unique_id,
               ${noteCols.has("ZNOTEDATE") ? "ZNOTEDATE" : "NULL"} AS note_date,
               ZCONTENT AS content,
               ${noteCols.has("ZSENTIMENT") ? "ZSENTIMENT" : "NULL"} AS sentiment,
               ${noteCols.has("ZSTATUS") ? "ZSTATUS" : "NULL"} AS status,
               ${noteCols.has("ZCREATEDTIMESTAMP") ? "ZCREATEDTIMESTAMP" : "NULL"} AS created_ts
             FROM ZTASKNOTE
             WHERE ZTASK = ?1
               AND (ZNOTEDATE IS NULL OR ZNOTEDATE = 0 OR ZNOTEDATE >= ?2)
             ORDER BY COALESCE(ZNOTEDATE, 0) DESC, Z_PK DESC
             LIMIT 100`,
          )
          .all(pkRow.pk, startYmd);
        for (const n of rawNotes) {
          const text = (n.content ?? "").trim();
          if (!text) continue;
          if ((n.status ?? "").toUpperCase() === "D") continue;
          notes.push({
            id: (n.unique_id ?? "").trim() || `note-${notes.length + 1}`,
            date: ymdToIso(n.note_date),
            content: text,
            sentiment: (n.sentiment ?? "").trim() || null,
            status: (n.status ?? "").trim() || null,
            created_at: coreDataTsToIso(n.created_ts),
          });
        }
      }
    }

    return {
      habit: matched,
      window_days: windowDays,
      weekday_completion: buckets,
      entries,
      notes,
    };
  } finally {
    db.close();
  }
}

/** Resolves and validates a target habit against the Streaks DB and `allow_habits` before writing. */
function resolveWritableHabit(
  dbPath: string,
  habitQuery: string,
  opts: { allowHabits: readonly string[]; allowPaused?: boolean },
): StreaksHabitSummary {
  const queryNorm = habitQuery.trim().toLowerCase();
  if (!queryNorm) throw new Error("habit must be a non-empty title or unique ID");
  const { habits } = readStreaksHabits(dbPath, {
    includeArchived: false,
    allowHabits: opts.allowHabits,
  });
  const matched =
    habits.find((h) => h.id.toLowerCase() === queryNorm) ??
    habits.find((h) => h.title.toLowerCase() === queryNorm);
  if (!matched) {
    throw new Error(`Streaks habit "${habitQuery}" not found (or not in allow_habits)`);
  }
  if (matched.status === "paused" && !opts.allowPaused) {
    throw new Error(`Streaks habit "${matched.title}" is paused; resume it first`);
  }
  return matched;
}

/** Invokes a configured macOS Shortcut argv-only with a mode-0600 JSON payload file. */
export async function runStreaksShortcut(opts: {
  runner: CommandRunner;
  cfg: HostToolContext["cfg"];
  shortcutName: string;
  payload: Record<string, unknown>;
  timeoutMs: number;
}): Promise<{ stdout: string; output: string | null }> {
  const validName = validateShortcutName(opts.shortcutName);
  if (!validName) {
    throw new Error(`Invalid Streaks shortcut name: "${opts.shortcutName}"`);
  }
  const dir = mkdtempSync(join(tmpdir(), "watch-streaks-"));
  const inputPath = join(dir, "input.json");
  const outputPath = join(dir, "output.txt");
  try {
    writeFileSync(inputPath, JSON.stringify(opts.payload), { mode: 0o600 });
    const res = await opts.runner.exec(
      ["/usr/bin/shortcuts", "run", validName, "-i", inputPath, "-o", outputPath],
      { timeoutMs: opts.timeoutMs, cfg: opts.cfg },
    );
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim().slice(0, 300) || `exit ${res.exitCode}`;
      throw new Error(`Streaks shortcut "${validName}" failed: ${detail}`);
    }
    let output: string | null = null;
    if (existsSync(outputPath)) {
      const text = readFileSync(outputPath, "utf8").trim();
      if (text) output = text;
    }
    return { stdout: res.stdout.trim(), output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** Registers Streaks.app MCP read tools (and opt-in Shortcuts write tools) on macOS. */
export function registerStreaksTools(server: McpServer, ctx: HostToolContext): void {
  const platform = ctx.platform ?? process.platform;
  const streaks = ctx.cfg.host_tools.streaks;
  if (platform !== "darwin" || !streaks?.enabled) return;

  const runner = ctx.runner ?? bunCommandRunner;
  const dbPath = resolveStreaksDbPath(streaks);
  const allowHabits = streaks.allow_habits;

  server.registerTool(
    "streaks_list",
    {
      description:
        "List Streaks.app habits with today's status, active/best streaks, 7d/30d completion rates, schedule, and at-risk flags (read-only SQLite; never launches Streaks.app).",
      inputSchema: {
        include_archived: z.boolean().optional(),
        only_due: z.boolean().optional(),
        only_incomplete: z.boolean().optional(),
        category: z.string().min(1).max(120).optional(),
      },
    },
    (args) =>
      runAuditedHostTool(ctx, "streaks_list", async () => {
        const { date, habits } = readStreaksHabits(dbPath, {
          includeArchived: Boolean(args.include_archived),
          allowHabits,
        });
        const catFilter = args.category?.trim().toLowerCase();
        const filtered = habits.filter((h) => {
          if (args.only_due && !h.is_due_today) return false;
          if (
            args.only_incomplete &&
            h.today_status !== "incomplete" &&
            h.today_status !== "partial"
          ) {
            return false;
          }
          if (catFilter && !h.categories.some((c) => c.toLowerCase() === catFilter)) return false;
          return true;
        });

        const summary = {
          total: filtered.length,
          complete: filtered.filter((h) => h.today_status === "complete").length,
          partial: filtered.filter((h) => h.today_status === "partial").length,
          incomplete: filtered.filter((h) => h.today_status === "incomplete").length,
          missed: filtered.filter((h) => h.today_status === "missed").length,
          skipped: filtered.filter((h) => h.today_status === "skipped").length,
          paused: filtered.filter((h) => h.today_status === "paused").length,
          at_risk_today: filtered.filter((h) => h.at_risk_today).length,
        };
        return jsonResult({ date, summary, habits: filtered });
      }),
  );

  server.registerTool(
    "streaks_history",
    {
      description:
        "Inspect completion log entries, weekday completion breakdown, and notes for one Streaks.app habit over a lookback window (read-only SQLite).",
      inputSchema: {
        habit: z.string().min(1).max(200),
        days: z.number().int().min(1).max(365).optional(),
        include_notes: z.boolean().optional(),
      },
    },
    (args) =>
      runAuditedHostTool(ctx, "streaks_history", async () => {
        const data = readStreaksHistory(dbPath, args.habit, {
          days: args.days,
          includeNotes: args.include_notes,
          allowHabits,
        });
        return jsonResult(data);
      }),
  );

  if (ctx.readOnly || !streaks.allow_writes) return;

  const registerSimpleWrite = (
    toolName: string,
    action: Exclude<StreaksWriteAction, "note">,
    description: string,
    allowPaused = false,
  ) => {
    const shortcutName = streaks.shortcuts[action];
    if (!shortcutName) return;
    server.registerTool(
      toolName,
      {
        description,
        inputSchema: {
          habit: z.string().min(1).max(200),
        },
      },
      (args) =>
        runAuditedHostTool(ctx, toolName, async () => {
          const habit = resolveWritableHabit(dbPath, args.habit, { allowHabits, allowPaused });
          const res = await runStreaksShortcut({
            runner,
            cfg: ctx.cfg,
            shortcutName,
            payload: { action, task: habit.title, unique_id: habit.id },
            timeoutMs: streaks.shortcut_timeout_ms,
          });
          return jsonResult({
            ok: true,
            action,
            shortcut: shortcutName,
            habit: { id: habit.id, title: habit.title },
            ...(res.output ? { output: res.output } : {}),
            ...(res.stdout ? { stdout: res.stdout } : {}),
          });
        }),
    );
  };

  registerSimpleWrite(
    "streaks_complete",
    "complete",
    "Mark a Streaks.app habit complete for today via the configured macOS Shortcut (CloudKit-safe).",
  );
  registerSimpleWrite(
    "streaks_miss",
    "miss",
    "Mark a Streaks.app habit missed for today via the configured macOS Shortcut (CloudKit-safe).",
  );
  registerSimpleWrite(
    "streaks_pause",
    "pause",
    "Pause a Streaks.app habit via the configured macOS Shortcut (CloudKit-safe).",
  );
  registerSimpleWrite(
    "streaks_resume",
    "resume",
    "Resume a paused Streaks.app habit via the configured macOS Shortcut (CloudKit-safe).",
    true,
  );
  registerSimpleWrite(
    "streaks_timer_start",
    "timer_start",
    "Start the timer for a timed Streaks.app habit via the configured macOS Shortcut.",
  );
  registerSimpleWrite(
    "streaks_timer_stop",
    "timer_stop",
    "Stop the timer for a timed Streaks.app habit via the configured macOS Shortcut.",
  );

  const noteShortcut = streaks.shortcuts.note;
  if (noteShortcut) {
    server.registerTool(
      "streaks_note_record",
      {
        description:
          "Record or update a coaching/reflection note on a Streaks.app habit via the configured macOS Shortcut (CloudKit-safe).",
        inputSchema: {
          habit: z.string().min(1).max(200),
          content: z.string().min(1).max(4000),
          date_type: z.enum(STREAKS_NOTE_DATE_TYPES).optional(),
          date: z.string().regex(ISO_DATE_RE, "date must be YYYY-MM-DD").optional(),
          write_mode: z.enum(STREAKS_NOTE_WRITE_MODES).optional(),
        },
      },
      (args) =>
        runAuditedHostTool(ctx, "streaks_note_record", async () => {
          const habit = resolveWritableHabit(dbPath, args.habit, {
            allowHabits,
            allowPaused: true,
          });
          const dateType: StreaksNoteDateType =
            args.date_type ?? (args.date ? "specificDate" : "today");
          if (dateType === "specificDate" && !args.date) {
            throw new Error('date ("YYYY-MM-DD") is required when date_type is "specificDate"');
          }
          const writeMode: StreaksNoteWriteMode = args.write_mode ?? "append";
          const res = await runStreaksShortcut({
            runner,
            cfg: ctx.cfg,
            shortcutName: noteShortcut,
            payload: {
              action: "note",
              task: habit.title,
              unique_id: habit.id,
              content: args.content,
              date_type: dateType,
              ...(args.date ? { date: args.date } : {}),
              write_mode: writeMode,
            },
            timeoutMs: streaks.shortcut_timeout_ms,
          });
          return jsonResult({
            ok: true,
            action: "note",
            shortcut: noteShortcut,
            habit: { id: habit.id, title: habit.title },
            date_type: dateType,
            ...(args.date ? { date: args.date } : {}),
            write_mode: writeMode,
            ...(res.output ? { output: res.output } : {}),
            ...(res.stdout ? { stdout: res.stdout } : {}),
          });
        }),
    );
  }
}
