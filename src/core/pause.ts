/**
 * Local pause/resume override persisted in `.state/pause.json` (mode 0o600).
 *
 * - `after_hours` (default): behaves like outside `work_hours`, holding normal/low signals for
 *   summary on resume while letting `after_hours_min_priority` through.
 * - `all`: silences triage completely (exits 78 without advancing cursors, notifying, or acting).
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { Duration } from "./config";
import { writeState } from "./types";

export type PauseMode = "after_hours" | "all";

const PauseSchema = z.object({
  until: z.string().refine((s) => Number.isFinite(Date.parse(s)), "invalid ISO timestamp"),
  mode: z.enum(["after_hours", "all"]),
  reason: z.string().min(1).optional(),
  setAt: z.string().refine((s) => Number.isFinite(Date.parse(s)), "invalid ISO timestamp"),
});

export type PauseState = z.infer<typeof PauseSchema>;

export const pausePath = (root: string) => join(root, ".state", "pause.json");

/**
 * Reads active pause state from `.state/pause.json`. Returns `undefined` when absent, malformed,
 * or expired, removing expired/malformed files unless `cleanup: false` (e.g. read-only checks).
 */
export function readPause(
  root: string,
  now = Date.now(),
  opts: { cleanup?: boolean } = {},
): PauseState | undefined {
  const path = pausePath(root);
  if (!existsSync(path)) return undefined;
  const cleanup = opts.cleanup ?? true;
  try {
    const parsed = PauseSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success || Date.parse(parsed.data.until) <= now) {
      if (cleanup) rmSync(path, { force: true });
      return undefined;
    }
    return parsed.data;
  } catch {
    if (cleanup) rmSync(path, { force: true });
    return undefined;
  }
}

export function writePause(
  root: string,
  opts: { durationMs: number; mode: PauseMode; reason?: string; now?: number },
): PauseState {
  const now = opts.now ?? Date.now();
  const state: PauseState = {
    until: new Date(now + opts.durationMs).toISOString(),
    mode: opts.mode,
    ...(opts.reason ? { reason: opts.reason } : {}),
    setAt: new Date(now).toISOString(),
  };
  mkdirSync(join(root, ".state"), { recursive: true, mode: 0o700 });
  writeState(pausePath(root), state);
  return state;
}

/** Removes `.state/pause.json`. Returns true if a pause file existed. */
export function clearPause(root: string): boolean {
  const path = pausePath(root);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function formatRemaining(ms: number): string {
  if (ms < 60_000) return "<1m";
  const totalMinutes = Math.round(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function formatPause(state: PauseState, now = Date.now()): string {
  const left = formatRemaining(Math.max(0, Date.parse(state.until) - now));
  const suffix = state.reason ? ` — ${state.reason}` : "";
  return `paused (${state.mode}) until ${state.until} (${left} left)${suffix}`;
}

export type PauseCommand =
  | { kind: "status" }
  | { kind: "resume" }
  | { kind: "pause"; durationMs: number; mode: PauseMode; reason?: string }
  | { kind: "error"; message: string };

const USAGE = 'usage: task pause [-- <duration> [--all] [--reason "..."] | --status] | task resume';

export function parseArgs(argv: string[]): PauseCommand {
  if (argv.length === 0) return { kind: "status" };
  if (argv.length === 1 && (argv[0] === "--status" || argv[0] === "status")) {
    return { kind: "status" };
  }
  if (argv.length === 1 && (argv[0] === "--resume" || argv[0] === "resume")) {
    return { kind: "resume" };
  }

  let mode: PauseMode = "after_hours";
  let reason: string | undefined;
  let durationRaw: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--all") {
      mode = "all";
    } else if (arg === "--reason") {
      const val = argv[++i];
      if (!val || !val.trim()) return { kind: "error", message: "missing value for --reason" };
      reason = val.trim();
    } else if (arg.startsWith("--reason=")) {
      const val = arg.slice("--reason=".length).trim();
      if (!val) return { kind: "error", message: "missing value for --reason" };
      reason = val;
    } else if (arg.startsWith("-")) {
      return { kind: "error", message: `unknown option: ${arg}\n${USAGE}` };
    } else if (durationRaw === undefined) {
      durationRaw = arg;
    } else {
      return { kind: "error", message: `unexpected argument: ${arg}\n${USAGE}` };
    }
  }

  if (!durationRaw) return { kind: "error", message: USAGE };
  const parsed = Duration.safeParse(durationRaw);
  if (!parsed.success) {
    return { kind: "error", message: parsed.error.issues[0]!.message };
  }
  if (parsed.data <= 0) {
    return { kind: "error", message: "duration must be greater than 0" };
  }
  return {
    kind: "pause",
    durationMs: parsed.data,
    mode,
    ...(reason ? { reason } : {}),
  };
}

export function cli(
  argv: string[],
  root = resolve(import.meta.dir, "../.."),
  now = Date.now(),
): number {
  const cmd = parseArgs(argv);
  if (cmd.kind === "error") {
    console.error(cmd.message);
    return 2;
  }
  if (cmd.kind === "status") {
    const state = readPause(root, now);
    console.log(state ? formatPause(state, now) : "Not paused.");
    return 0;
  }
  if (cmd.kind === "resume") {
    console.log(clearPause(root) ? "Resumed." : "Not paused.");
    return 0;
  }
  const state = writePause(root, {
    durationMs: cmd.durationMs,
    mode: cmd.mode,
    ...(cmd.reason ? { reason: cmd.reason } : {}),
    now,
  });
  console.log(formatPause(state, now));
  return 0;
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
