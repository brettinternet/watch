/**
 * Upstream agent consumer lease persisted in `.state/consumer-lease.json` (mode 0o600).
 *
 * When an unexpired lease exists, `watch` continues persisting inbox/followups/replies state,
 * suppresses local `tell notify` calls below `passthrough_priority`, and still notifies locally
 * at or above `passthrough_priority`. Once the lease expires, full standalone delivery resumes
 * automatically.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { Duration, PRIORITIES, Priority } from "./config";
import { formatRemaining } from "./pause";
import { writeState } from "./types";

const ConsumerLeaseSchema = z.object({
  version: z.literal(1),
  consumer: z.string().min(1),
  renewed_at: z.string().refine((s) => Number.isFinite(Date.parse(s)), "invalid ISO timestamp"),
  expires_at: z.string().refine((s) => Number.isFinite(Date.parse(s)), "invalid ISO timestamp"),
  passthrough_priority: Priority,
});

export type ConsumerLease = z.infer<typeof ConsumerLeaseSchema>;

export const leasePath = (root: string) => join(root, ".state", "consumer-lease.json");

/**
 * Reads an active consumer lease from `.state/consumer-lease.json`. Returns `undefined` when
 * absent, malformed, or expired, removing expired/malformed files unless `cleanup: false`.
 */
export function readLease(
  root: string,
  now = Date.now(),
  opts: { cleanup?: boolean } = {},
): ConsumerLease | undefined {
  const path = leasePath(root);
  if (!existsSync(path)) return undefined;
  const cleanup = opts.cleanup ?? true;
  try {
    const parsed = ConsumerLeaseSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success || Date.parse(parsed.data.expires_at) <= now) {
      if (cleanup) rmSync(path, { force: true });
      return undefined;
    }
    return parsed.data;
  } catch {
    if (cleanup) rmSync(path, { force: true });
    return undefined;
  }
}

export function writeLease(
  root: string,
  opts: {
    ttlMs: number;
    passthroughPriority?: Priority;
    consumer?: string;
    now?: number;
  },
): ConsumerLease {
  const now = opts.now ?? Date.now();
  const state: ConsumerLease = {
    version: 1,
    consumer: opts.consumer ?? "agent",
    renewed_at: new Date(now).toISOString(),
    expires_at: new Date(now + opts.ttlMs).toISOString(),
    passthrough_priority: opts.passthroughPriority ?? "emergency",
  };
  mkdirSync(join(root, ".state"), { recursive: true, mode: 0o700 });
  writeState(leasePath(root), state);
  return state;
}

/** Removes `.state/consumer-lease.json`. Returns true if a lease file existed. */
export function clearLease(root: string): boolean {
  const path = leasePath(root);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function formatLease(state: ConsumerLease, now = Date.now()): string {
  const left = formatRemaining(Math.max(0, Date.parse(state.expires_at) - now));
  return `lease (${state.consumer}) until ${state.expires_at} (${left} left, passthrough >= ${state.passthrough_priority})`;
}

export type LeaseCommand =
  | { kind: "status" }
  | { kind: "clear" }
  | { kind: "renew"; ttlMs: number; passthroughPriority: Priority; consumer: string }
  | { kind: "error"; message: string };

const USAGE =
  "usage: bun src/lease.ts renew --ttl <duration> [--passthrough <priority>] [--consumer <name>] | status | clear";

export function parseLeaseArgs(argv: string[]): LeaseCommand {
  if (argv.length === 0) return { kind: "status" };
  const [sub, ...rest] = argv;
  if (sub === "status" || sub === "--status") {
    if (rest.length > 0)
      return { kind: "error", message: `unexpected argument: ${rest[0]}\n${USAGE}` };
    return { kind: "status" };
  }
  if (sub === "clear" || sub === "--clear") {
    if (rest.length > 0)
      return { kind: "error", message: `unexpected argument: ${rest[0]}\n${USAGE}` };
    return { kind: "clear" };
  }
  if (sub !== "renew") {
    return { kind: "error", message: `unknown command: ${sub}\n${USAGE}` };
  }

  let ttlRaw: string | undefined;
  let passthroughRaw: string | undefined;
  let consumer = "agent";

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--ttl") {
      const val = rest[++i];
      if (!val || !val.trim()) return { kind: "error", message: "missing value for --ttl" };
      ttlRaw = val.trim();
    } else if (arg.startsWith("--ttl=")) {
      const val = arg.slice("--ttl=".length).trim();
      if (!val) return { kind: "error", message: "missing value for --ttl" };
      ttlRaw = val;
    } else if (arg === "--passthrough") {
      const val = rest[++i];
      if (!val || !val.trim()) return { kind: "error", message: "missing value for --passthrough" };
      passthroughRaw = val.trim();
    } else if (arg.startsWith("--passthrough=")) {
      const val = arg.slice("--passthrough=".length).trim();
      if (!val) return { kind: "error", message: "missing value for --passthrough" };
      passthroughRaw = val;
    } else if (arg === "--consumer") {
      const val = rest[++i];
      if (!val || !val.trim()) return { kind: "error", message: "missing value for --consumer" };
      consumer = val.trim();
    } else if (arg.startsWith("--consumer=")) {
      const val = arg.slice("--consumer=".length).trim();
      if (!val) return { kind: "error", message: "missing value for --consumer" };
      consumer = val;
    } else {
      return { kind: "error", message: `unknown option: ${arg}\n${USAGE}` };
    }
  }

  if (!ttlRaw) return { kind: "error", message: `missing required --ttl\n${USAGE}` };
  const ttlParsed = Duration.safeParse(ttlRaw);
  if (!ttlParsed.success) {
    return { kind: "error", message: ttlParsed.error.issues[0]!.message };
  }
  if (ttlParsed.data <= 0) {
    return { kind: "error", message: "ttl must be greater than 0" };
  }

  let passthroughPriority: Priority = "emergency";
  if (passthroughRaw !== undefined) {
    const parsedPriority = Priority.safeParse(passthroughRaw);
    if (!parsedPriority.success) {
      return {
        kind: "error",
        message: `invalid --passthrough "${passthroughRaw}"; expected one of: ${PRIORITIES.join(", ")}`,
      };
    }
    passthroughPriority = parsedPriority.data;
  }

  return {
    kind: "renew",
    ttlMs: ttlParsed.data,
    passthroughPriority,
    consumer,
  };
}

export function cli(
  argv: string[],
  root = resolve(import.meta.dir, "../.."),
  now = Date.now(),
): number {
  const cmd = parseLeaseArgs(argv);
  if (cmd.kind === "error") {
    console.error(cmd.message);
    return 2;
  }
  if (cmd.kind === "status") {
    const state = readLease(root, now);
    console.log(state ? formatLease(state, now) : "No active consumer lease.");
    return 0;
  }
  if (cmd.kind === "clear") {
    console.log(clearLease(root) ? "Cleared consumer lease." : "No active consumer lease.");
    return 0;
  }
  const state = writeLease(root, {
    ttlMs: cmd.ttlMs,
    passthroughPriority: cmd.passthroughPriority,
    consumer: cmd.consumer,
    now,
  });
  console.log(formatLease(state, now));
  return 0;
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
