/**
 * Opt-in desk presence heartbeat (`ioreg` on macOS, `loginctl` on Linux) pushed through
 * the durable mode-0600 SQLite WAL spool (`src/core/spool.ts`) with deterministic
 * idempotency keys, sending only `active | away` and `idle_seconds`, and logging to
 * mode-0600 `.state/mcp-audit.jsonl` with zero secret leakage.
 */
import { join, resolve } from "node:path";
import { z } from "zod";
import { appendAuditLog, type McpAuditEntry, mcpAuditPath } from "../core/audit";
import {
  type Config,
  Duration,
  EnvVarName,
  loadConfig,
  registerHostToolSchema,
} from "../core/config";
import { normalizeInboxEventsUrl, redactSecret, relayHost } from "../core/relay";
import { type EventSpool, openSpool } from "../core/spool";
import { brokeredCommandRunner, type CommandRunner } from "./runner";

/** Opt-in desk presence heartbeat (`ioreg` on macOS, `loginctl` on Linux) pushed through the spool. */
export const PresenceConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    inbox_url: z
      .url()
      .refine(
        (u) => /^https?:\/\//i.test(u),
        "host_tools.presence.inbox_url must use http:// or https://",
      )
      .optional(),
    token_env: EnvVarName.default("AGENT_INBOX_TOKEN"),
    interval: Duration.optional(),
    interval_seconds: z.number().int().positive().optional(),
    idle_threshold: Duration.prefault("5m"),
    ttl: Duration.prefault("3m"),
    timeout: Duration.prefault("10s"),
  })
  .strict()
  .transform((p) => {
    const interval =
      p.interval ?? (p.interval_seconds !== undefined ? p.interval_seconds * 1_000 : 60_000);
    return {
      enabled: p.enabled,
      ...(p.inbox_url !== undefined ? { inbox_url: p.inbox_url } : {}),
      token_env: p.token_env,
      interval,
      idle_threshold: p.idle_threshold,
      ttl: p.ttl,
      timeout: p.timeout,
    };
  });
export type PresenceConfig = z.infer<typeof PresenceConfigSchema>;

declare module "../core/config" {
  interface HostToolConfigMap {
    presence: PresenceConfig;
  }
}

registerHostToolSchema("presence", PresenceConfigSchema);

const PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_IDLE_THRESHOLD_SECONDS = 300;
const DEFAULT_TTL_SECONDS = 180;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface DeskPresenceSample {
  readonly state: "active" | "away";
  readonly idle_seconds: number;
}

export type PresenceSpoolPayload = {
  readonly kind: "presence";
  readonly node_id: string;
  readonly state: "active" | "away";
  readonly idle_seconds: number;
  readonly ttl_seconds: number;
  readonly tags: string[];
  readonly idempotency_key: string;
};

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/-]+/g, "_").slice(0, 48) || "unknown";
}

/**
 * Probes macOS desk presence using argv-only `ioreg` calls (`HIDIdleTime` + `IOConsoleLocked`).
 * Fails open to `away` if `ioreg` cannot be queried.
 */
export async function probeMacosDeskPresence(
  runner: CommandRunner = brokeredCommandRunner,
  idleThresholdSeconds = DEFAULT_IDLE_THRESHOLD_SECONDS,
): Promise<DeskPresenceSample> {
  const [hidRes, lockRes] = await Promise.all([
    runner
      .exec(["ioreg", "-r", "-c", "IOHIDSystem", "-d", "4", "-k", "HIDIdleTime"], {
        timeoutMs: PROBE_TIMEOUT_MS,
        sanitizedEnv: true,
      })
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
    runner
      .exec(["ioreg", "-n", "Root", "-d1", "-k", "IOConsoleLocked"], {
        timeoutMs: PROBE_TIMEOUT_MS,
        sanitizedEnv: true,
      })
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
  ]);

  const lockedMatch = /"IOConsoleLocked"\s*=\s*(Yes|No)/i.exec(lockRes.stdout);
  const locked = lockedMatch ? lockedMatch[1]?.toLowerCase() === "yes" : false;

  const hidMatch = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hidRes.stdout);
  if (!hidMatch) {
    return { state: "away", idle_seconds: idleThresholdSeconds };
  }
  const idleSeconds = Math.max(0, Math.floor(Number(hidMatch[1]) / 1_000_000_000));
  const state = locked || idleSeconds >= idleThresholdSeconds ? "away" : "active";
  return { state, idle_seconds: idleSeconds };
}

function parseKeyValueProps(output: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const raw of output.split("\n")) {
    const idx = raw.indexOf("=");
    if (idx <= 0) continue;
    const key = raw.slice(0, idx).trim();
    const val = raw.slice(idx + 1).trim();
    if (key) props[key] = val;
  }
  return props;
}

/**
 * Probes Linux desk presence using argv-only `loginctl` calls.
 * Fails open to `away` if `loginctl` is unavailable or no active unlocked session is found.
 */
export async function probeLinuxDeskPresence(
  runner: CommandRunner = brokeredCommandRunner,
  idleThresholdSeconds = DEFAULT_IDLE_THRESHOLD_SECONDS,
  now: () => number = Date.now,
): Promise<DeskPresenceSample> {
  const listRes = await runner
    .exec(["loginctl", "list-sessions", "--no-legend"], {
      timeoutMs: PROBE_TIMEOUT_MS,
      sanitizedEnv: true,
    })
    .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));

  if (listRes.exitCode !== 0 || !listRes.stdout.trim()) {
    return { state: "away", idle_seconds: idleThresholdSeconds };
  }

  const sessionIds: string[] = [];
  for (const line of listRes.stdout.split("\n")) {
    const first = line.trim().split(/\s+/)[0];
    if (first && SESSION_ID_RE.test(first) && !first.startsWith("-")) {
      sessionIds.push(first);
    }
  }

  if (sessionIds.length === 0) {
    return { state: "away", idle_seconds: idleThresholdSeconds };
  }

  let bestIdle: number | undefined;
  for (const sessionId of sessionIds.slice(0, 8)) {
    const showRes = await runner
      .exec(
        [
          "loginctl",
          "show-session",
          sessionId,
          "-p",
          "Active",
          "-p",
          "IdleHint",
          "-p",
          "IdleSinceHint",
          "-p",
          "LockedHint",
        ],
        { timeoutMs: PROBE_TIMEOUT_MS, sanitizedEnv: true },
      )
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    if (showRes.exitCode !== 0) continue;

    const props = parseKeyValueProps(showRes.stdout);
    if (props.Active?.toLowerCase() !== "yes") continue;

    const locked = props.LockedHint?.toLowerCase() === "yes";
    const idleHint = props.IdleHint?.toLowerCase() === "yes";
    let idleSeconds = 0;
    if (idleHint) {
      const sinceUs = Number(props.IdleSinceHint ?? 0);
      if (Number.isFinite(sinceUs) && sinceUs > 0) {
        idleSeconds = Math.max(0, Math.floor((now() - sinceUs / 1_000) / 1_000));
      } else {
        idleSeconds = idleThresholdSeconds;
      }
    }

    if (!locked && idleSeconds < idleThresholdSeconds) {
      return { state: "active", idle_seconds: idleSeconds };
    }
    bestIdle = bestIdle === undefined ? idleSeconds : Math.min(bestIdle, idleSeconds);
  }

  return { state: "away", idle_seconds: bestIdle ?? idleThresholdSeconds };
}

/** Platform-dispatched desk presence probe (`darwin` -> `ioreg`, `linux` -> `loginctl`). */
export async function probeDeskPresence(
  opts: {
    platform?: NodeJS.Platform;
    runner?: CommandRunner;
    idleThresholdSeconds?: number;
    now?: () => number;
  } = {},
): Promise<DeskPresenceSample> {
  const platform = opts.platform ?? process.platform;
  const runner = opts.runner ?? brokeredCommandRunner;
  const idleThresholdSeconds = opts.idleThresholdSeconds ?? DEFAULT_IDLE_THRESHOLD_SECONDS;
  if (platform === "darwin") {
    return probeMacosDeskPresence(runner, idleThresholdSeconds);
  }
  if (platform === "linux") {
    return probeLinuxDeskPresence(runner, idleThresholdSeconds, opts.now);
  }
  return { state: "away", idle_seconds: idleThresholdSeconds };
}

/** Builds a minimal, secret-free presence event payload with a deterministic idempotency key. */
export function buildPresencePayload(opts: {
  host: string;
  sample: DeskPresenceSample;
  ttlSeconds?: number;
  intervalMs?: number;
  now?: number;
}): PresenceSpoolPayload {
  const ttlSeconds = Math.max(10, opts.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  const intervalMs = Math.max(1_000, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
  const now = opts.now ?? Date.now();
  const bucket = Math.floor(now / intervalMs);
  return {
    kind: "presence",
    node_id: opts.host,
    state: opts.sample.state,
    idle_seconds: opts.sample.idle_seconds,
    ttl_seconds: ttlSeconds,
    tags: ["presence", `presence_${opts.sample.state}`],
    idempotency_key: `presence:${sanitizeSegment(opts.host)}:${bucket}`,
  };
}

export type PresenceReporterOptions = {
  cfg: Config;
  stateDir: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  inboxUrl?: string;
  token?: string;
  spool?: EventSpool;
  runner?: CommandRunner;
  fetch?: typeof fetch;
  now?: () => number;
  onError?: (message: string) => void;
};

export type PresenceReporterHandle = {
  readonly host: string;
  readonly endpoint: string;
  reportOnce(): Promise<PresenceSpoolPayload>;
  start(): Promise<void>;
  stop(): void;
};

/**
 * Creates an opt-in desk presence reporter that probes idle state and pushes
 * minimal `{ state, idle_seconds }` heartbeats through the durable SQLite spool.
 */
export function createPresenceReporter(opts: PresenceReporterOptions): PresenceReporterHandle {
  const pCfg = opts.cfg.host_tools.presence;
  const env = opts.env ?? process.env;
  const rawUrl =
    opts.inboxUrl ?? pCfg?.inbox_url ?? opts.cfg.upstream.inbox_url ?? opts.cfg.upstream.url;
  if (!rawUrl) {
    throw new Error(
      "Agent Inbox URL is required for desk presence (host_tools.presence.inbox_url or upstream.inbox_url)",
    );
  }
  const endpoint = normalizeInboxEventsUrl(rawUrl);
  const tokenEnvName = pCfg?.token_env ?? "AGENT_INBOX_TOKEN";
  const token = (opts.token ?? env[tokenEnvName] ?? "").trim();
  if (!token) {
    throw new Error(`Agent Inbox bearer token is missing (set ${tokenEnvName})`);
  }

  const host = relayHost(opts.cfg.node);
  const intervalMs = Math.max(1_000, pCfg?.interval ?? DEFAULT_INTERVAL_MS);
  const idleThresholdSeconds = Math.max(
    1,
    Math.floor((pCfg?.idle_threshold ?? DEFAULT_IDLE_THRESHOLD_SECONDS * 1_000) / 1_000),
  );
  const ttlSeconds = Math.max(10, Math.floor((pCfg?.ttl ?? DEFAULT_TTL_SECONDS * 1_000) / 1_000));
  const timeoutMs = Math.max(1_000, pCfg?.timeout ?? DEFAULT_HTTP_TIMEOUT_MS);
  const platform = opts.platform ?? process.platform;
  const runner = opts.runner ?? brokeredCommandRunner;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const onError = opts.onError ?? ((msg: string) => process.stderr.write(`[presence] ${msg}\n`));
  const auditFile = mcpAuditPath(opts.stateDir);

  const ownedSpool = opts.spool
    ? undefined
    : openSpool(join(opts.stateDir, "spool.sqlite"), {
        maxEvents: opts.cfg.upstream.spool_max_events,
      });
  const spool = opts.spool ?? ownedSpool!;

  let stopped = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  const audit = (ok: boolean, durationMs: number, error?: string): void => {
    const entry: McpAuditEntry = {
      at: new Date(now()).toISOString(),
      server: "presence",
      tool: "presence_heartbeat",
      kind: "presence",
      ok,
      duration_ms: durationMs,
      ...(error ? { error: redactSecret(error, token).slice(0, 240) } : {}),
    };
    try {
      appendAuditLog(auditFile, entry, { now: now() });
    } catch {
      // Audit failure must never crash presence heartbeats.
    }
  };

  const reportOnce = async (): Promise<PresenceSpoolPayload> => {
    const started = now();
    const sample = await probeDeskPresence({
      platform,
      runner,
      idleThresholdSeconds,
      now,
    });
    const payload = buildPresencePayload({
      host,
      sample,
      ttlSeconds,
      intervalMs,
      now: started,
    });
    spool.enqueue(payload, started);
    const res = await spool.drain({
      endpoint,
      token,
      timeoutMs,
      now: started,
      fetchImpl: fetchImpl as (input: string, init?: RequestInit) => Promise<Response>,
    });
    if (res.failed) {
      const msg = redactSecret(res.error ?? "presence spool drain failed", token);
      audit(false, now() - started, msg);
      onError(msg);
    } else {
      audit(true, now() - started);
    }
    return payload;
  };

  return {
    host,
    endpoint,
    reportOnce,
    async start() {
      if (!stopped) return;
      stopped = false;
      await reportOnce();
      if (!stopped) {
        timer = setInterval(() => {
          void reportOnce();
        }, intervalMs);
        timer.unref?.();
      }
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      ownedSpool?.close();
    },
  };
}

if (import.meta.main) {
  const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
  const cfg = loadConfig(root);
  const reporter = createPresenceReporter({
    cfg,
    stateDir: join(root, ".state"),
  });
  const shutdown = () => {
    reporter.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await reporter.start();
  await new Promise(() => {});
}
