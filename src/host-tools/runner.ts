/**
 * Shared argv-only subprocess runner and MCP tool wrapper for `src/host-tools`.
 * Never invokes a shell; enforces hard timeouts, bounded stdout/stderr capture,
 * secret-stripped child environments, core egress scrubbing, and mode-0600 audit logging.
 */
import { type Config, effectiveEgress, type EgressMode, isBlockedRelayEnv } from "../core/config";
import { egressBlockedError, resolveEgressMode, scrubToolResult } from "../core/egress";
import { relayTokenEnvName, stripRelayEnv } from "../core/relay";
import type { ToolResult } from "../core/types";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandExecOptions {
  stdin?: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Strip inherited credentials/SSH agent and pin a minimal non-interactive environment. */
  sanitizedEnv?: boolean;
  /** Preserve HOME/PATH when a local CLI (e.g. tell) needs user config. */
  preserveUserEnv?: boolean;
  /** Explicit base env to sanitize instead of `process.env`. */
  env?: Record<string, string | undefined>;
  /** Optional config so configured upstream/forwarder token env vars are stripped. */
  cfg?: Pick<Config, "upstream" | "host_tools">;
}

export interface CommandRunner {
  exec(argv: readonly string[], options?: CommandExecOptions): Promise<CommandResult>;
}

export type HostToolContext = {
  cfg: Config;
  readOnly: boolean;
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  boundResult: (result: ToolResult) => ToolResult;
  recordAudit: (
    tool: string,
    ok: boolean,
    durationMs: number,
    meta: { egress_mode?: EgressMode; redactions?: number },
    error?: string,
  ) => void;
  redactError: (text: string) => string;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const FORCE_KILL_GRACE_MS = 500;

/** Builds a secret-free child environment for host-tool commands. */
export function buildHostCommandEnv(options: CommandExecOptions = {}): Record<string, string> {
  const sourceEnv = options.env ?? process.env;
  if (options.sanitizedEnv) {
    return {
      HOME: options.preserveUserEnv ? (sourceEnv.HOME ?? "/var/empty") : "/var/empty",
      LANG: "C",
      LC_ALL: "C",
      PATH: options.preserveUserEnv
        ? (sourceEnv.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        : "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: "/tmp",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
    };
  }

  const herdr = options.cfg?.host_tools?.herdr as { forward?: { token_env?: string } } | undefined;
  const presence = options.cfg?.host_tools?.presence as { token_env?: string } | undefined;
  const extraBlocked = new Set([
    relayTokenEnvName(options.cfg?.upstream),
    "AGENT_INBOX_TOKEN",
    ...(herdr?.forward?.token_env ? [herdr.forward.token_env] : []),
    ...(presence?.token_env ? [presence.token_env] : []),
  ]);

  const stripped = stripRelayEnv(sourceEnv, options.cfg?.upstream);
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "LOGNAME"]) {
    const val = stripped[key];
    if (val !== undefined && !isBlockedRelayEnv(key, extraBlocked)) out[key] = val;
  }
  if (!out.PATH) out.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  return out;
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
        total += Math.min(value.byteLength, remaining);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Argv-only subprocess runner (never invokes a shell). Enforces hard timeouts
 * and bounded stdout/stderr collection.
 */
export const bunCommandRunner: CommandRunner = {
  async exec(argv, options = {}) {
    if (argv.length === 0) throw new Error("Empty command argv");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const env = buildHostCommandEnv(options);

    const proc = Bun.spawn([...argv], {
      cwd: options.cwd,
      stdin: options.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });

    if (options.stdin !== undefined && proc.stdin) {
      proc.stdin.write(options.stdin);
      proc.stdin.end();
    }

    let timedOut = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, FORCE_KILL_GRACE_MS);
      forceKillTimer.unref?.();
    }, timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readStreamBounded(proc.stdout, maxOutputBytes),
        readStreamBounded(proc.stderr, maxOutputBytes),
        proc.exited,
      ]);
      if (timedOut) {
        throw new Error(`Command timed out after ${timeoutMs}ms: ${argv[0]}`);
      }
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
    }
  },
};

/**
 * Sanitized brokered runner for read-only system and Git tools: pins HOME=/var/empty
 * and minimal PATH, strips all credentials, and disables Git global config/hooks/prompts.
 */
export const brokeredCommandRunner: CommandRunner = {
  exec(argv, options = {}) {
    return bunCommandRunner.exec(argv, { ...options, sanitizedEnv: true });
  },
};

/**
 * Runs a static JXA (JavaScript for Automation) script with structured JSON payload
 * passed strictly as argv after `--` — never interpolated into script source.
 */
export async function runJxa<T>(
  runner: CommandRunner,
  script: string,
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const result = await runner.exec(
    ["/usr/bin/osascript", "-l", "JavaScript", "-e", script, "--", JSON.stringify(payload)],
    { timeoutMs },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().slice(0, 300) || `exit ${result.exitCode}`;
    throw new Error(`macOS automation failed: ${detail}`);
  }
  const output = result.stdout.trim();
  if (!output) return null as T;
  return JSON.parse(output) as T;
}

/**
 * Wraps a host-tool execution with uniform core egress enforcement, scrubbing,
 * output bounding, secret error redaction, and mode-0600 audit logging.
 */
export async function runAuditedHostTool(
  ctx: HostToolContext,
  toolName: string,
  fn: () => Promise<ToolResult>,
  opts: { blockOnMetadataOnly?: boolean } = {},
): Promise<ToolResult> {
  const started = Date.now();
  const egress = effectiveEgress(ctx.cfg.node);
  const mode = resolveEgressMode(egress, { mcpTool: toolName });
  const egressMeta: { egress_mode?: EgressMode; redactions?: number } = egress
    ? { egress_mode: mode }
    : {};

  if (mode === "block" || (opts.blockOnMetadataOnly && mode === "metadata_only")) {
    const msg = egressBlockedError(
      `host tool "${toolName}" is refused under "${mode}" egress policy`,
    );
    const blocked = ctx.boundResult({
      isError: true,
      content: [{ type: "text", text: msg }],
    });
    ctx.recordAudit(toolName, false, Date.now() - started, egressMeta, msg);
    return blocked;
  }

  try {
    let result = await fn();
    if (egress && mode === "scrub_local") {
      const scrubbed = scrubToolResult(result, egress);
      result = scrubbed.result;
      if (scrubbed.redactions > 0) egressMeta.redactions = scrubbed.redactions;
    }
    const bounded = ctx.boundResult(result);
    const isErr = Boolean(bounded.isError);
    const errText = isErr
      ? ctx.redactError(
          bounded.content
            .map((c) => (c.type === "text" ? c.text : ""))
            .join(" ")
            .replace(/\s+/g, " ")
            .trim(),
        )
      : undefined;
    ctx.recordAudit(toolName, !isErr, Date.now() - started, egressMeta, errText?.slice(0, 200));
    return bounded;
  } catch (err) {
    const msg = ctx.redactError(err instanceof Error ? err.message : String(err));
    const bounded = ctx.boundResult({
      isError: true,
      content: [{ type: "text", text: msg }],
    });
    ctx.recordAudit(toolName, false, Date.now() - started, egressMeta, msg.slice(0, 200));
    return bounded;
  }
}
