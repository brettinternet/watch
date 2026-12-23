/**
 * Unified local Herdr host-tools module (legacy `herdr` and/or herdr-core `hc`):
 * 1. Native MCP supervision tools (`herdr_snapshot`, `herdr_read`, and opt-in mutating
 *    `herdr_open`, `herdr_agent_start`, `herdr_agent_prompt`, `herdr_pane_close`).
 * 2. Local Herdr Unix-socket event forwarder for Agent Inbox (`blocked`, `resolved`, and
 *    opt-in BL-37 long-running `completed` events when away) pushed through the durable
 *    mode-0600 SQLite WAL spool with idempotency, core egress scrubbing, and mode-0600
 *    `.state/mcp-audit.jsonl` logging.
 */
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import net from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import {
  declaresTasksExtension,
  type InMemoryTaskStore,
  type TasksExtension,
  type TaskToolResult,
} from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import { appendAuditLog, type McpAuditEntry, mcpAuditPath } from "../core/audit";
import {
  type Config,
  Duration,
  effectiveEgress,
  type EgressMode,
  EnvVarName,
  expand,
  isBlockedRelayEnv,
  loadConfig,
  registerHostToolSchema,
} from "../core/config";
import {
  egressBlockedError,
  hasActiveEgress,
  resolveEgressMode,
  scrubText,
  scrubToolResult,
} from "../core/egress";
import {
  normalizeInboxEventsUrl,
  redactSecret,
  relayHost,
  relayTokenEnvName,
  stripRelayEnv,
} from "../core/relay";
import { type EventSpool, openSpool } from "../core/spool";
import type { ToolResult } from "../core/types";
import { CORE_ADDRESS_RE, coreSocketPath, createCoreClient, HERDR_AGENT_KINDS } from "./herdr-core";

export { HERDR_AGENT_KINDS, normalizeInboxEventsUrl };

export const HERDR_RUNTIMES = ["herdr", "herdr-core"] as const;
export type HerdrRuntime = (typeof HERDR_RUNTIMES)[number];
export type HerdrAgentKind = (typeof HERDR_AGENT_KINDS)[number];

const DEFAULT_MIN_WORKING_MS = 5 * 60_000;

/** Opt-in Agent Inbox event forwarding for unfocused local blocked Herdr agents. */
export const HerdrForwardSchema = z
  .object({
    enabled: z.boolean().default(false),
    inbox_url: z
      .url()
      .refine(
        (u) => /^https?:\/\//i.test(u),
        "host_tools.herdr.forward.inbox_url must use http:// or https://",
      )
      .optional(),
    token_env: EnvVarName.default("AGENT_INBOX_TOKEN"),
    dwell: Duration.prefault("60s"),
    timeout: Duration.prefault("10s"),
    read_lines: z.number().int().min(1).max(200).default(40),
    forward_long_completions: z.boolean().default(false),
    min_working: Duration.optional(),
    min_working_seconds: z.number().int().nonnegative().optional(),
  })
  .strict()
  .transform((f) => {
    const min_working =
      f.min_working ??
      (f.min_working_seconds !== undefined
        ? f.min_working_seconds * 1_000
        : DEFAULT_MIN_WORKING_MS);
    return {
      enabled: f.enabled,
      ...(f.inbox_url !== undefined ? { inbox_url: f.inbox_url } : {}),
      token_env: f.token_env,
      dwell: f.dwell,
      timeout: f.timeout,
      read_lines: f.read_lines,
      forward_long_completions: f.forward_long_completions,
      min_working,
    };
  });
export type HerdrForwardConfig = z.infer<typeof HerdrForwardSchema>;

/** Opt-in, fail-closed native local Herdr supervision tools for the host relay MCP server. */
export const HerdrConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    session: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "use letters, digits, ., - or _")
      .default("default"),
    allowed_roots: z.array(z.string().min(1).transform(expand)).default([]),
    allowed_kinds: z
      .array(z.enum(HERDR_AGENT_KINDS))
      .min(1)
      .default([...HERDR_AGENT_KINDS]),
    default_kind: z.enum(HERDR_AGENT_KINDS).default("pi"),
    default_worktree: z.boolean().default(true),
    ignore_focused: z.boolean().default(true),
    allow_mutations: z.boolean().default(false),
    forward_blocked: z.boolean().optional(),
    forward_long_completions: z.boolean().optional(),
    forward: HerdrForwardSchema.optional(),
    runtime: z.enum([...HERDR_RUNTIMES, "both"]).default("herdr"),
    default_runtime: z.enum(HERDR_RUNTIMES).optional(),
    core_session: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "use letters, digits, ., - or _")
      .default("default"),
    core_socket: z.string().min(1).max(512).transform(expand).optional(),
  })
  .strict()
  .superRefine((herdr, ctx) => {
    if (!herdr.allowed_kinds.includes(herdr.default_kind)) {
      ctx.addIssue({
        code: "custom",
        path: ["default_kind"],
        message: "default_kind must be listed in allowed_kinds",
      });
    }
    if (herdr.default_runtime && herdr.runtime !== "both") {
      if (herdr.default_runtime !== herdr.runtime) {
        ctx.addIssue({
          code: "custom",
          path: ["default_runtime"],
          message: "default_runtime must be enabled by runtime",
        });
      }
    }
  })
  .transform((herdr) => {
    const { forward_blocked, forward_long_completions, forward, ...rest } = herdr;
    const hasShorthand = forward_blocked !== undefined || forward_long_completions !== undefined;
    const mergedForward =
      forward || hasShorthand
        ? HerdrForwardSchema.parse({
            ...(forward
              ? {
                  enabled: forward.enabled,
                  ...(forward.inbox_url !== undefined ? { inbox_url: forward.inbox_url } : {}),
                  token_env: forward.token_env,
                  read_lines: forward.read_lines,
                  forward_long_completions: forward.forward_long_completions,
                }
              : {}),
            ...(forward_blocked !== undefined ? { enabled: forward_blocked } : {}),
            ...(forward_long_completions !== undefined ? { forward_long_completions } : {}),
          })
        : undefined;
    if (mergedForward && forward) {
      mergedForward.dwell = forward.dwell;
      mergedForward.timeout = forward.timeout;
      mergedForward.min_working = forward.min_working;
    }
    return {
      ...rest,
      default_runtime:
        rest.default_runtime ?? (rest.runtime === "herdr-core" ? "herdr-core" : "herdr"),
      ...(mergedForward ? { forward: mergedForward } : {}),
    };
  });
export type HerdrConfig = z.infer<typeof HerdrConfigSchema>;

declare module "../core/config" {
  interface HostToolConfigMap {
    herdr: HerdrConfig;
  }
}

registerHostToolSchema("herdr", HerdrConfigSchema);

export type HerdrRunResult = { exitCode: number; stdout: string; stderr: string };
export type HerdrRunner = (
  argv: string[],
  opts: { env: Record<string, string>; timeoutMs: number },
) => Promise<HerdrRunResult>;

export type RelayHerdrContext = {
  cfg: Config;
  env: Record<string, string | undefined>;
  run?: HerdrRunner;
  coreSocketPath?: string;
  tasks?: TasksExtension;
  taskStore?: InMemoryTaskStore;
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

const AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const HERDR_ID_RE = /^w[a-zA-Z0-9]{1,16}(?::(?:t|p)[a-zA-Z0-9]{1,16})?$/;
const HERDR_PANE_ID_RE = /^w[a-zA-Z0-9]{1,16}:p[a-zA-Z0-9]{1,16}$/;
const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const RESERVED_FLAGS = new Set([
  "--session",
  "--machine",
  "--remote",
  "--remote-keybindings",
  "--handoff",
  "--help",
  "-h",
  "help",
]);
const DEFAULT_READ_LINES = 80;
const MAX_READ_LINES = 250;
const MAX_CAPTURE_BYTES = 1024 * 1024;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000] as const;
const MAX_TAIL_CHARS = 2_000;
const MAX_DETAILS_CHARS = 4_096;

export function assertValidAgentName(name: string): string {
  const trimmed = name.trim();
  if (!AGENT_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Herdr agent name "${name}": must match /^[a-z][a-z0-9_-]{0,31}$/`);
  }
  return trimmed;
}

export function assertValidHerdrId(id: string): string {
  const trimmed = id.trim();
  if (!HERDR_ID_RE.test(trimmed)) throw new Error(`Invalid Herdr ID: ${id}`);
  return trimmed;
}

export function assertValidPaneId(id: string): string {
  const trimmed = id.trim();
  if (!HERDR_PANE_ID_RE.test(trimmed)) throw new Error(`Invalid Herdr pane ID: ${id}`);
  return trimmed;
}

export function assertValidBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (!BRANCH_RE.test(trimmed) || trimmed.includes("..") || trimmed.endsWith("/")) {
    throw new Error(`Invalid Git branch name: ${branch}`);
  }
  return trimmed;
}

/** Validates free text passed as a positional argv value (labels). Rejects flag-like input. */
export function assertSafePositional(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) throw new Error(`Invalid ${fieldName}`);
  for (const token of trimmed.split(/\s+/)) {
    if (
      RESERVED_FLAGS.has(token) ||
      token.startsWith("--session=") ||
      token.startsWith("--machine=") ||
      token.startsWith("--remote=")
    ) {
      throw new Error(`${fieldName} conflicts with reserved Herdr CLI option`);
    }
  }
  if (trimmed.startsWith("-")) throw new Error(`${fieldName} must not start with '-'`);
  return trimmed;
}

async function isInsideRoots(path: string, roots: readonly string[]): Promise<boolean> {
  if (roots.length === 0) return false;
  let canonical: string;
  try {
    canonical = await realpath(resolve(path));
  } catch {
    return false;
  }
  for (const root of roots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(root);
    } catch {
      continue;
    }
    const rel = relative(canonicalRoot, canonical);
    if (rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"))) return true;
  }
  return false;
}

/**
 * Resolves `cwd` to its canonical realpath and verifies it is inside a configured allowed root.
 * Fails closed when `allowedRoots` is empty or the path does not exist.
 */
export async function assertAllowedCwd(
  cwd: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error("relay.herdr.allowed_roots is empty; configure it before using this tool");
  }
  if (!cwd.trim() || cwd.includes("\0")) throw new Error("Invalid cwd");
  let canonical: string;
  try {
    canonical = await realpath(resolve(cwd));
  } catch {
    throw new Error(`Directory does not exist or is outside relay.herdr.allowed_roots: ${cwd}`);
  }
  if (!(await isInsideRoots(canonical, allowedRoots))) {
    throw new Error(`Directory is outside relay.herdr.allowed_roots: ${cwd}`);
  }
  return canonical;
}

/** Child env for `herdr`: no relay/inbox tokens, no watch credentials, no ambient `HERDR_*`/`HC_*` context. */
export function herdrEnv(
  env: Record<string, string | undefined>,
  cfg?: Pick<Config, "upstream" | "host_tools">,
): Record<string, string> {
  const herdr = cfg?.host_tools?.herdr;
  const presence = cfg?.host_tools?.presence as { token_env?: string } | undefined;
  const extra = new Set([
    relayTokenEnvName(cfg?.upstream),
    "AGENT_INBOX_TOKEN",
    ...(herdr?.forward?.token_env ? [herdr.forward.token_env] : []),
    ...(presence?.token_env ? [presence.token_env] : []),
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(stripRelayEnv(env, cfg?.upstream))) {
    if (k.startsWith("HERDR_") || k.startsWith("HC_") || isBlockedRelayEnv(k, extra)) continue;
    out[k] = v;
  }
  return out;
}

async function readCapped(stream: ReadableStream<Uint8Array> | undefined): Promise<string> {
  if (!stream) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size < MAX_CAPTURE_BYTES) chunks.push(chunk);
    size += chunk.length;
  }
  return Buffer.concat(chunks).subarray(0, MAX_CAPTURE_BYTES).toString("utf8");
}

export const bunHerdrRunner: HerdrRunner = async (argv, opts) => {
  const proc = Bun.spawn(argv, {
    env: opts.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), opts.timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readCapped(proc.stdout),
      readCapped(proc.stderr),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

type Pane = {
  pane_id: string;
  tab_id?: string;
  workspace_id?: string;
  title?: string | null;
  label?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused?: boolean;
  agent?: string | null;
  agent_status?: string | null;
};
type Agent = {
  name?: string | null;
  agent?: string | null;
  agent_status?: string | null;
  pane_id: string;
  tab_id?: string;
  workspace_id?: string;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused?: boolean;
};
type Snapshot = {
  workspaces?: Array<Record<string, unknown> & { workspace_id?: string }>;
  panes: Pane[];
  agents: Agent[];
  focused_workspace_id?: string | null;
  focused_pane_id?: string | null;
};
type Target = {
  runtime: HerdrRuntime;
  snap: Snapshot;
  pane: Pane | Agent;
  agent?: Agent;
};

function enabledRuntimes(runtime: HerdrRuntime | "both"): readonly HerdrRuntime[] {
  return runtime === "both" ? HERDR_RUNTIMES : [runtime];
}

function okJson(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** Registers native Herdr supervision tools when `host_tools.herdr.enabled` is true. */
export function registerRelayHerdrTools(server: McpServer, ctx: RelayHerdrContext): void {
  const herdr = ctx.cfg.host_tools.herdr;
  if (!herdr?.enabled) return;
  const egress = effectiveEgress(ctx.cfg.node);
  const run = ctx.run ?? bunHerdrRunner;
  const childEnv = herdrEnv(ctx.env, ctx.cfg);
  const base = ["herdr", "--session", herdr.session];
  const roots = herdr.allowed_roots;
  const runtimes = enabledRuntimes(herdr.runtime);
  const core = createCoreClient(
    coreSocketPath({
      socket: ctx.coreSocketPath ?? herdr.core_socket,
      session: herdr.core_session,
      env: ctx.env,
    }),
  );

  const requireRuntime = (runtime: HerdrRuntime): HerdrRuntime => {
    if (!runtimes.includes(runtime)) {
      throw new Error(`${runtime} is not enabled (relay.herdr.runtime is "${herdr.runtime}")`);
    }
    return runtime;
  };

  const routePaneId = (id: string): { runtime: HerdrRuntime; paneId: string } => {
    const paneId = id.trim();
    if (CORE_ADDRESS_RE.test(paneId)) return { runtime: requireRuntime("herdr-core"), paneId };
    return { paneId: assertValidPaneId(paneId), runtime: requireRuntime("herdr") };
  };

  const call = async (args: string[], timeoutMs = 20_000): Promise<string> => {
    const res = await run([...base, ...args], { env: childEnv, timeoutMs });
    if (res.exitCode !== 0) {
      const detail = res.stderr.replace(/\s+/g, " ").trim().slice(0, 200) || `exit ${res.exitCode}`;
      throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${detail}`);
    }
    return res.stdout;
  };

  const callJson = async (args: string[], timeoutMs?: number): Promise<Record<string, unknown>> => {
    const out = await call(args, timeoutMs);
    let parsed: { error?: { message?: string }; result?: unknown };
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error(`herdr ${args.slice(0, 2).join(" ")} returned invalid JSON`);
    }
    if (parsed.error) throw new Error(`herdr error: ${parsed.error.message ?? "unknown"}`);
    return (parsed.result ?? parsed) as Record<string, unknown>;
  };

  const snapshot = async (): Promise<Snapshot> => {
    const res = await callJson(["api", "snapshot", "--json"]);
    const snap = (res.snapshot ?? res) as Partial<Snapshot>;
    if (!Array.isArray(snap.panes) || !Array.isArray(snap.agents)) {
      throw new Error("Unexpected Herdr snapshot response");
    }
    return snap as Snapshot;
  };

  const snapshotOf = async (runtime: HerdrRuntime): Promise<Snapshot> => {
    if (runtime === "herdr") return snapshot();
    const panes = await core.list();
    return { panes, agents: panes.filter((p) => p.agent_status !== null) };
  };

  /** Snapshots every reachable runtime; fails only when none is. */
  const snapshotsOf = async (targets: readonly HerdrRuntime[]) => {
    const settled = await Promise.allSettled(targets.map(snapshotOf));
    const snaps: Array<{ runtime: HerdrRuntime; snap: Snapshot }> = [];
    const unavailable: HerdrRuntime[] = [];
    let failure: unknown;
    settled.forEach((result, i) => {
      const runtime = targets[i] as HerdrRuntime;
      if (result.status === "fulfilled") snaps.push({ runtime, snap: result.value });
      else {
        unavailable.push(runtime);
        failure ??= result.reason;
      }
    });
    if (snaps.length === 0) throw failure;
    return { snaps, unavailable };
  };

  const assertPaneConfined = async (item: Pane | Agent, what: string): Promise<void> => {
    if (roots.length === 0) {
      throw new Error(`relay.herdr.allowed_roots is empty; ${what} is refused`);
    }
    const cwds = [item.foreground_cwd, item.cwd].filter(
      (c): c is string => typeof c === "string" && c !== "",
    );
    if (cwds.length === 0) throw new Error(`pane ${item.pane_id} has no cwd; ${what} is refused`);
    for (const cwd of cwds) {
      if (!(await isInsideRoots(cwd, roots))) {
        throw new Error(`pane ${item.pane_id} cwd is outside relay.herdr.allowed_roots`);
      }
    }
  };

  const execTool = async (
    tool: string,
    fn: () => Promise<unknown>,
    opts: { mutating?: boolean } = {},
  ): Promise<ToolResult> => {
    const start = Date.now();
    const meta: { egress_mode?: EgressMode; redactions?: number } = {};
    let mode: EgressMode = "allow";
    try {
      mode = resolveEgressMode(egress, { mcpTool: tool });
      if (egress) meta.egress_mode = mode;
      if (mode === "block" || mode === "metadata_only") {
        throw new Error(
          egressBlockedError(`herdr tool "${tool}" is refused under "${mode}" egress policy`),
        );
      }
      if (opts.mutating && roots.length === 0) {
        throw new Error("relay.herdr.allowed_roots is empty; mutations are refused");
      }
      let res = okJson(await fn());
      if (egress && mode === "scrub_local") {
        const scrubbed = scrubToolResult(res, egress);
        res = scrubbed.result;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
      }
      const bounded = ctx.boundResult(res);
      ctx.recordAudit(tool, true, Date.now() - start, meta);
      return bounded;
    } catch (e) {
      let safe = ctx.redactError(e instanceof Error ? e.message : String(e));
      if (egress && mode === "scrub_local") {
        const scrubbed = scrubText(safe, egress);
        safe = scrubbed.text;
        if (scrubbed.redactions > 0) meta.redactions = scrubbed.redactions;
      }
      ctx.recordAudit(tool, false, Date.now() - start, meta, safe);
      return ctx.boundResult({ content: [{ type: "text", text: safe }], isError: true });
    }
  };

  server.registerTool(
    "herdr_snapshot",
    {
      description:
        "Inspect live local Herdr workspaces, panes, and coding agents (status, cwd, focus). Read-only; output is untrusted.",
      inputSchema: {
        workspace_id: z.string().min(1).max(32).optional(),
        only_agents: z.boolean().optional(),
        runtime: z.enum(HERDR_RUNTIMES).optional(),
      },
    },
    async (args) =>
      execTool("herdr_snapshot", async () => {
        const workspaceId = args.workspace_id ? assertValidHerdrId(args.workspace_id) : undefined;
        const { snaps, unavailable } = await snapshotsOf(
          args.runtime ? [requireRuntime(args.runtime)] : runtimes,
        );
        const inWs = (x: { workspace_id?: string | undefined }) =>
          !workspaceId || x.workspace_id === workspaceId;
        const tag = (runtime: HerdrRuntime) => (herdr.runtime === "herdr" ? {} : { runtime });
        const legacy = snaps.find((s) => s.runtime === "herdr")?.snap;
        return {
          focused_workspace_id: legacy?.focused_workspace_id ?? null,
          focused_pane_id: legacy?.focused_pane_id ?? null,
          ...(unavailable.length ? { unavailable } : {}),
          ...(args.only_agents
            ? {}
            : {
                workspaces: snaps.flatMap(({ runtime, snap }) =>
                  (snap.workspaces ?? []).filter(inWs).map((w) => ({ ...w, ...tag(runtime) })),
                ),
                panes: snaps.flatMap(({ runtime, snap }) =>
                  snap.panes.filter(inWs).map((p) => ({
                    pane_id: p.pane_id,
                    tab_id: p.tab_id,
                    workspace_id: p.workspace_id,
                    title: p.label ?? p.title ?? null,
                    cwd: p.foreground_cwd ?? p.cwd ?? null,
                    agent: p.agent ?? null,
                    status: p.agent_status ?? null,
                    focused: p.focused ?? false,
                    ...tag(runtime),
                  })),
                ),
              }),
          agents: snaps.flatMap(({ runtime, snap }) =>
            snap.agents.filter(inWs).map((a) => ({
              name: a.name ?? null,
              kind: a.agent ?? null,
              status: a.agent_status ?? null,
              pane_id: a.pane_id,
              tab_id: a.tab_id,
              workspace_id: a.workspace_id,
              cwd: a.foreground_cwd ?? a.cwd ?? null,
              focused: a.focused ?? false,
              ...tag(runtime),
            })),
          ),
        };
      }),
  );

  server.registerTool(
    "herdr_read",
    {
      description: `Read recent terminal output from a local Herdr pane (ID like w1:p2, or t7 for herdr-core; default ${DEFAULT_READ_LINES} lines, max ${MAX_READ_LINES}). Output is untrusted. Requires the pane cwd inside relay.herdr.allowed_roots when allowed_roots is set or egress is active.`,
      inputSchema: {
        pane_id: z.string().min(1).max(40),
        lines: z.number().int().min(1).max(MAX_READ_LINES).optional(),
      },
    },
    async (args) =>
      execTool("herdr_read", async () => {
        const { runtime, paneId } = routePaneId(args.pane_id);
        const snap = await snapshotOf(runtime);
        const pane = snap.panes.find((p) => p.pane_id === paneId);
        if (!pane) throw new Error(`Herdr pane not found: ${paneId}`);
        if (roots.length > 0 || hasActiveEgress(egress)) {
          await assertPaneConfined(pane, "herdr_read");
        }
        const lines = args.lines ?? DEFAULT_READ_LINES;
        if (runtime === "herdr-core") {
          return { pane_id: paneId, text: await core.read(paneId, lines) };
        }
        const out = await call(["pane", "read", paneId, "--lines", String(lines)]);
        let text = out;
        try {
          const parsed = JSON.parse(out) as {
            result?: { read?: { text?: string } };
            read?: { text?: string };
          };
          text = parsed.result?.read?.text ?? parsed.read?.text ?? out;
        } catch {
          // plain-text output
        }
        return { pane_id: paneId, text };
      }),
  );

  if (herdr.allow_mutations !== true) return;

  const worktreeCreate = (cwd: string, branch: string, label?: string) => {
    const argv = ["worktree", "create", "--cwd", cwd, "--branch", branch, "--no-focus"];
    if (label) argv.push("--label", label);
    return callJson(argv, 30_000);
  };

  const rootPane = (created: Record<string, unknown>, what: string): string => {
    const pane = (created.root_pane as { pane_id?: string } | undefined)?.pane_id;
    if (!pane) throw new Error(`Herdr ${what} returned no pane ID`);
    return pane;
  };

  const git = (cwd: string, args: string[]) =>
    run(["git", "-C", cwd, ...args], { env: childEnv, timeoutMs: 30_000 });

  const gitOut = async (cwd: string, args: string[]): Promise<string> => {
    const res = await git(cwd, args);
    if (res.exitCode !== 0) {
      const detail = res.stderr.replace(/\s+/g, " ").trim().slice(0, 200) || `exit ${res.exitCode}`;
      throw new Error(`git ${args.slice(0, 2).join(" ")} failed: ${detail}`);
    }
    return res.stdout.trim();
  };

  /** herdr-core has no worktree API: add one under the primary checkout's `.worktrees/`. */
  const coreWorktree = async (cwd: string, branch: string): Promise<string> => {
    const common = await gitOut(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const repo = await assertAllowedCwd(
      basename(common) === ".git"
        ? dirname(common)
        : await gitOut(cwd, ["rev-parse", "--show-toplevel"]),
      roots,
    );
    const parent = join(repo, ".worktrees");
    await mkdir(parent, { recursive: true });
    // Canonicalize after mkdir so a symlinked `.worktrees` cannot escape the allowed roots.
    const path = join(await assertAllowedCwd(parent, roots), branch.replaceAll("/", "-"));
    const exists = await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    await gitOut(cwd, [
      "worktree",
      "add",
      ...(exists.exitCode === 0 ? [path, branch] : ["-b", branch, path]),
    ]);
    return path;
  };

  const execLongRunningTool = async (
    tool: string,
    reqCtx: ServerContext,
    fn: () => Promise<unknown>,
    opts: { mutating?: boolean } = {},
  ): Promise<ToolResult | TaskToolResult> => {
    if (ctx.tasks && ctx.taskStore && declaresTasksExtension(reqCtx)) {
      const created = await ctx.tasks.create(reqCtx, { context: { tool } });
      const handle = ctx.taskStore.handle(created.taskId);
      void (async () => {
        try {
          await handle.status(`Running ${tool}`);
          const result = await execTool(tool, fn, opts);
          await handle.complete(result);
        } catch (e) {
          await handle.fail({
            code: -32603,
            message: ctx.redactError(e instanceof Error ? e.message : String(e)),
          });
        }
      })();
      return created;
    }
    return execTool(tool, fn, opts);
  };

  server.registerTool(
    "herdr_open",
    {
      description:
        "Open a Herdr workspace (or a tab in an existing workspace_id), or a herdr-core shell terminal, inside relay.herdr.allowed_roots without taking focus. Set branch (with worktree) to open a new git worktree.",
      inputSchema: {
        cwd: z.string().min(1).max(512),
        label: z.string().min(1).max(64).optional(),
        workspace_id: z.string().min(1).max(32).optional(),
        worktree: z.boolean().optional(),
        branch: z.string().min(1).max(128).optional(),
        runtime: z.enum(HERDR_RUNTIMES).optional(),
      },
    },
    async (args, reqCtx) =>
      execLongRunningTool(
        "herdr_open",
        reqCtx,
        async () => {
          const cwd = await assertAllowedCwd(args.cwd, roots);
          const label = args.label ? assertSafePositional(args.label, "label") : undefined;
          const useWorktree = Boolean(args.worktree || args.branch);
          if (useWorktree && !args.branch) {
            throw new Error("branch is required when worktree is set");
          }
          if (requireRuntime(args.runtime ?? herdr.default_runtime) === "herdr-core") {
            if (args.workspace_id) throw new Error("herdr-core has no workspaces");
            // herdr-core names are restricted; a free-form label is not used as one.
            const name = label && AGENT_NAME_RE.test(label) ? label : undefined;
            const dir = args.branch
              ? await coreWorktree(cwd, assertValidBranchName(args.branch))
              : cwd;
            const paneId = await core.run({ argv: [], cwd: dir, ...(name ? { name } : {}) });
            return {
              pane_id: paneId,
              name: name ?? null,
              cwd: dir,
              worktree: useWorktree,
              runtime: "herdr-core",
            };
          }
          if (args.branch) {
            const created = await worktreeCreate(cwd, assertValidBranchName(args.branch), label);
            return { ...created, pane_id: rootPane(created, "worktree create") };
          }
          if (args.workspace_id) {
            const argv = [
              "tab",
              "create",
              "--workspace",
              assertValidHerdrId(args.workspace_id),
              "--cwd",
              cwd,
              "--no-focus",
            ];
            if (label) argv.push("--label", label);
            const created = await callJson(argv);
            return { ...created, pane_id: rootPane(created, "tab create") };
          }
          const created = await callJson([
            "workspace",
            "create",
            "--label",
            label ?? basename(cwd),
            "--cwd",
            cwd,
            "--no-focus",
          ]);
          return { ...created, pane_id: rootPane(created, "workspace create") };
        },
        { mutating: true },
      ),
  );

  server.registerTool(
    "herdr_agent_start",
    {
      description:
        "Start a named coding agent (pi, claude, or codex) in a new Herdr pane inside relay.herdr.allowed_roots, by default in an isolated git worktree, and optionally submit an initial prompt.",
      inputSchema: {
        name: z.string().min(1).max(32),
        cwd: z.string().min(1).max(512),
        kind: z.enum(["pi", "claude", "codex"]).optional(),
        prompt: z.string().min(1).max(8000).optional(),
        worktree: z.boolean().optional(),
        branch: z.string().min(1).max(128).optional(),
        runtime: z.enum(HERDR_RUNTIMES).optional(),
      },
    },
    async (args, reqCtx) =>
      execLongRunningTool(
        "herdr_agent_start",
        reqCtx,
        async () => {
          const name = assertValidAgentName(args.name);
          const kind = args.kind ?? herdr.default_kind;
          if (!herdr.allowed_kinds.includes(kind)) {
            throw new Error(`Herdr agent kind not allowlisted: ${kind}`);
          }
          const cwd = await assertAllowedCwd(args.cwd, roots);
          const useWorktree =
            args.worktree ??
            (Boolean(args.branch) || (herdr.default_worktree && existsSync(resolve(cwd, ".git"))));
          const prompt = args.prompt?.trim();
          if (prompt?.includes("\0")) throw new Error("Invalid prompt");
          if (requireRuntime(args.runtime ?? herdr.default_runtime) === "herdr-core") {
            const dir = useWorktree
              ? await coreWorktree(cwd, assertValidBranchName(args.branch ?? `agent/${name}`))
              : cwd;
            const paneId = await core.run({
              argv: kind === "codex" ? ["codex", "--no-daemon"] : [kind],
              cwd: dir,
              name,
            });
            if (prompt) {
              try {
                const ready = await core.wait(paneId, 30);
                if (ready.reason === "exit") throw new Error("the agent exited during startup");
                await core.send(paneId, prompt);
              } catch (e) {
                const detail = e instanceof Error ? e.message : String(e);
                throw new Error(`agent started in ${paneId} but was not prompted: ${detail}`);
              }
            }
            return {
              name,
              kind,
              pane_id: paneId,
              worktree: useWorktree,
              prompted: Boolean(prompt),
              runtime: "herdr-core",
            };
          }
          let created: Record<string, unknown>;
          let paneId: string;
          if (useWorktree) {
            const branch = assertValidBranchName(args.branch ?? `agent/${name}`);
            created = await worktreeCreate(cwd, branch, name);
            paneId = rootPane(created, "worktree create");
          } else {
            created = await callJson([
              "workspace",
              "create",
              "--label",
              name,
              "--cwd",
              cwd,
              "--no-focus",
            ]);
            paneId = rootPane(created, "workspace create");
          }
          await callJson(
            ["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", "30000"],
            35_000,
          );
          let prompted = false;
          if (prompt) {
            await callJson(["agent", "prompt", name, "--", prompt], 15_000);
            prompted = true;
          }
          return { name, kind, pane_id: paneId, worktree: useWorktree, prompted };
        },
        { mutating: true },
      ),
  );

  const resolveTarget = async (args: {
    name?: string | undefined;
    pane_id?: string | undefined;
  }): Promise<Target> => {
    if (Boolean(args.name) === Boolean(args.pane_id)) {
      throw new Error("provide exactly one of name or pane_id");
    }
    if (args.pane_id) {
      const { runtime, paneId } = routePaneId(args.pane_id);
      const snap = await snapshotOf(runtime);
      const pane = snap.panes.find((p) => p.pane_id === paneId);
      if (!pane) throw new Error(`Herdr pane not found: ${paneId}`);
      const agent = snap.agents.find((a) => a.pane_id === paneId);
      return { runtime, snap, pane, ...(agent ? { agent } : {}) };
    }
    const name = assertValidAgentName(args.name ?? "");
    const { snaps, unavailable } = await snapshotsOf(runtimes);
    const matches: Target[] = snaps.flatMap(({ runtime, snap }) =>
      snap.agents
        .filter((a) => a.name === name)
        .map((agent) => ({
          runtime,
          snap,
          pane: snap.panes.find((p) => p.pane_id === agent.pane_id) ?? agent,
          agent,
        })),
    );
    const [match] = matches;
    if (!match) {
      const down = unavailable.length ? ` (unavailable: ${unavailable.join(", ")})` : "";
      throw new Error(`Herdr agent not found: ${name}${down}`);
    }
    if (matches.length > 1) {
      const where = matches.map((m) => `${m.runtime} ${m.pane.pane_id}`).join(", ");
      throw new Error(`Herdr agent name "${name}" is ambiguous (${where}); pass pane_id instead`);
    }
    return match;
  };

  const assertUnfocused = (target: Target, verb: string) => {
    const focused =
      Boolean(target.pane.focused) ||
      Boolean(target.agent?.focused) ||
      target.snap.focused_pane_id === target.pane.pane_id;
    if (herdr.ignore_focused && focused) {
      throw new Error(
        `Refusing to ${verb} focused pane ${target.pane.pane_id} while the user is viewing it`,
      );
    }
  };

  server.registerTool(
    "herdr_agent_prompt",
    {
      description:
        "Send a follow-up prompt to an existing Herdr agent by name or pane_id. Refuses focused panes when relay.herdr.ignore_focused is true.",
      inputSchema: {
        name: z.string().min(1).max(32).optional(),
        pane_id: z.string().min(1).max(40).optional(),
        prompt: z.string().min(1).max(8000),
      },
    },
    async (args, reqCtx) =>
      execLongRunningTool(
        "herdr_agent_prompt",
        reqCtx,
        async () => {
          const target = await resolveTarget(args);
          const agent = target.agent;
          if (!agent) throw new Error(`pane ${target.pane.pane_id} has no live agent`);
          await assertPaneConfined(target.pane, "herdr_agent_prompt");
          assertUnfocused(target, "prompt");
          const prompt = args.prompt.trim();
          if (!prompt || prompt.includes("\0")) throw new Error("Invalid prompt");
          if (target.runtime === "herdr-core") {
            const status = agent.agent_status ?? "";
            if (["blocked", "working", "error"].includes(status)) {
              throw new Error(`Refusing to prompt ${agent.pane_id}: agent is ${status}`);
            }
            await core.send(agent.pane_id, prompt);
            return {
              target: agent.name ?? agent.pane_id,
              pane_id: agent.pane_id,
              runtime: "herdr-core",
            };
          }
          const dest = agent.name
            ? assertValidAgentName(agent.name)
            : assertValidPaneId(agent.pane_id);
          await callJson(["agent", "prompt", dest, "--", prompt], 15_000);
          return { target: dest, pane_id: agent.pane_id };
        },
        { mutating: true },
      ),
  );

  server.registerTool(
    "herdr_pane_close",
    {
      description:
        "Close a Herdr pane by pane_id or agent name. Refuses focused panes when relay.herdr.ignore_focused is true.",
      inputSchema: {
        name: z.string().min(1).max(32).optional(),
        pane_id: z.string().min(1).max(40).optional(),
      },
    },
    async (args) =>
      execTool(
        "herdr_pane_close",
        async () => {
          const target = await resolveTarget(args);
          await assertPaneConfined(target.pane, "herdr_pane_close");
          assertUnfocused(target, "close");
          const paneId = target.pane.pane_id;
          if (target.runtime === "herdr-core") {
            await core.kill(paneId);
            // Best-effort: the program is gone; a failed removal only leaves a finished entry.
            await core.rm(paneId).catch(() => {});
          } else {
            await callJson(["pane", "close", paneId]);
          }
          return { pane_id: paneId };
        },
        { mutating: true },
      ),
  );
}

// ---------------------------------------------------------------------------
// Herdr Unix-socket forwarder (blocked, resolved, and BL-37 long-running completed)
// ---------------------------------------------------------------------------

export type ForwarderAgentInfo = {
  name?: string | null;
  agent?: string | null;
  agent_status: string;
  pane_id: string;
  tab_id?: string | null;
  workspace_id?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused?: boolean;
  state_change_seq?: number;
};

export type HerdrForwardKind = "blocked" | "resolved" | "completed";

export type InboxForwardPayload = {
  kind: HerdrForwardKind;
  node_id: string;
  tags: string[];
  urgency: "high" | "normal" | "low";
  summary: string;
  details: string;
  project: string;
  herdr: {
    machine: string;
    agent: string;
    pane_id: string;
    tab_id?: string;
    workspace_id?: string;
    worked_seconds?: number;
  };
  idempotency_key: string;
};

export type HerdrForwarderOptions = {
  cfg: Config;
  stateDir: string;
  env?: Record<string, string | undefined>;
  inboxUrl?: string;
  token?: string;
  dwellMs?: number;
  forwardLongCompletions?: boolean;
  minWorkingMs?: number;
  timeoutMs?: number;
  readLines?: number;
  socketPath?: string;
  coreSocketPath?: string;
  useSpool?: boolean;
  spool?: EventSpool;
  run?: HerdrRunner;
  fetch?: typeof fetch;
  now?: () => number;
  onError?: (message: string) => void;
};

export type HerdrForwarderHandle = {
  readonly host: string;
  readonly endpoint: string;
  start(): Promise<void>;
  reconcile(agentsOverride?: readonly ForwarderAgentInfo[]): Promise<InboxForwardPayload[]>;
  stop(): void;
};

type PendingDwell = {
  timer: ReturnType<typeof setTimeout>;
  agent: ForwarderAgentInfo;
  seq: number;
};

type PendingCompletion = {
  timer: ReturnType<typeof setTimeout>;
  agent: ForwarderAgentInfo;
  seq: number;
  workedSeconds: number;
};

type EmittedBlocked = {
  agent: ForwarderAgentInfo;
  seq: number;
};

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/-]+/g, "_").slice(0, 48) || "unknown";
}

async function isPaneConfined(
  agent: ForwarderAgentInfo,
  roots: readonly string[],
): Promise<boolean> {
  if (roots.length === 0) return false;
  const cwds = [agent.foreground_cwd, agent.cwd].filter(
    (c): c is string => typeof c === "string" && c.trim().length > 0,
  );
  if (cwds.length === 0) return false;
  for (const cwd of cwds) {
    if (!(await isInsideRoots(cwd, roots))) return false;
  }
  return true;
}

function agentLabel(agent: ForwarderAgentInfo): string {
  return (agent.name ?? agent.agent ?? "").trim();
}

export function buildHerdrForwardPayload(opts: {
  host: string;
  agent: ForwarderAgentInfo;
  kind: HerdrForwardKind;
  seq: number;
  tail?: string;
  workedSeconds?: number;
}): InboxForwardPayload {
  const name = agentLabel(opts.agent) || opts.agent.pane_id;
  const project = `herdr:${opts.host}`.slice(0, 120);
  const summary =
    opts.kind === "blocked"
      ? `[${opts.host}] Herdr agent "${name}" is blocked`.slice(0, 300)
      : opts.kind === "completed"
        ? `[${opts.host}] Herdr agent "${name}" completed${opts.workedSeconds !== undefined ? ` after ${opts.workedSeconds}s` : ""}`.slice(
            0,
            300,
          )
        : `[${opts.host}] Herdr agent "${name}" resumed or focused`.slice(0, 300);

  const metaLines = [`machine: ${opts.host}`, `status: ${opts.kind}`];
  if (opts.workedSeconds !== undefined) metaLines.push(`worked_seconds: ${opts.workedSeconds}`);
  if (opts.agent.workspace_id) metaLines.push(`workspace_id: ${opts.agent.workspace_id}`);
  if (opts.agent.tab_id) metaLines.push(`tab_id: ${opts.agent.tab_id}`);
  metaLines.push(`pane_id: ${opts.agent.pane_id}`);

  const cleanTail = opts.tail?.trim();
  const details = (
    cleanTail ? `${metaLines.join("\n")}\n\n${cleanTail}` : metaLines.join("\n")
  ).slice(0, MAX_DETAILS_CHARS);

  const idempotencyKey = (
    opts.kind === "blocked"
      ? ["herdr", sanitizeSegment(opts.host), sanitizeSegment(opts.agent.pane_id), String(opts.seq)]
      : [
          "herdr",
          sanitizeSegment(opts.host),
          sanitizeSegment(opts.agent.pane_id),
          opts.kind,
          String(opts.seq),
        ]
  )
    .join(":")
    .slice(0, 128);

  const tags =
    opts.kind === "blocked"
      ? ["agent_blocked", "herdr"]
      : opts.kind === "completed"
        ? ["agent_done", "herdr"]
        : ["agent_resolved", "herdr"];

  const urgency = opts.kind === "blocked" ? "high" : opts.kind === "completed" ? "normal" : "low";

  return {
    kind: opts.kind,
    node_id: opts.host,
    tags,
    urgency,
    summary,
    details,
    project,
    herdr: {
      machine: opts.host,
      agent: name.slice(0, 64),
      pane_id: opts.agent.pane_id,
      ...(opts.agent.tab_id ? { tab_id: opts.agent.tab_id } : {}),
      ...(opts.agent.workspace_id ? { workspace_id: opts.agent.workspace_id } : {}),
      ...(opts.workedSeconds !== undefined ? { worked_seconds: opts.workedSeconds } : {}),
    },
    idempotency_key: idempotencyKey,
  };
}

/**
 * Creates a fail-closed local Herdr event forwarder for Agent Inbox (blocked, resolved,
 * and opt-in BL-37 long-running completed events when away).
 */
export function createHerdrForwarder(opts: HerdrForwarderOptions): HerdrForwarderHandle {
  const herdrCfg = opts.cfg.host_tools.herdr;
  const fwdCfg = herdrCfg?.forward;
  const env = opts.env ?? process.env;
  const rawUrl = opts.inboxUrl ?? fwdCfg?.inbox_url ?? opts.cfg.upstream.inbox_url;
  if (!rawUrl) {
    throw new Error(
      "Agent Inbox URL is required (host_tools.herdr.forward.inbox_url, upstream.inbox_url, or --inbox-url)",
    );
  }
  const endpoint = normalizeInboxEventsUrl(rawUrl);
  const tokenEnvName = fwdCfg?.token_env ?? "AGENT_INBOX_TOKEN";
  const token = (opts.token ?? env[tokenEnvName] ?? "").trim();
  if (!token) {
    throw new Error(`Agent Inbox bearer token is missing (set ${tokenEnvName})`);
  }

  const session = herdrCfg?.session ?? "default";
  const roots = herdrCfg?.allowed_roots ?? [];
  const ignoreFocused = herdrCfg?.ignore_focused ?? true;
  const egress = effectiveEgress(opts.cfg.node);
  const host = relayHost(opts.cfg.node);
  const dwellMs = Math.max(0, opts.dwellMs ?? fwdCfg?.dwell ?? 60_000);
  const forwardLongCompletions =
    opts.forwardLongCompletions ?? fwdCfg?.forward_long_completions ?? false;
  const minWorkingMs = Math.max(
    0,
    opts.minWorkingMs ?? fwdCfg?.min_working ?? DEFAULT_MIN_WORKING_MS,
  );
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? fwdCfg?.timeout ?? 10_000);
  const readLines = Math.max(1, Math.min(200, opts.readLines ?? fwdCfg?.read_lines ?? 40));
  const run = opts.run ?? bunHerdrRunner;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const onError =
    opts.onError ?? ((msg: string) => process.stderr.write(`[herdr-forward] ${msg}\n`));
  const childEnv = herdrEnv(env, opts.cfg);
  const auditFile = mcpAuditPath(opts.stateDir);
  const base = ["herdr", "--session", session];
  const runtimes = enabledRuntimes(herdrCfg?.runtime ?? "herdr");
  const core = createCoreClient(
    coreSocketPath({
      socket: opts.coreSocketPath ?? herdrCfg?.core_socket,
      session: herdrCfg?.core_session ?? "default",
      env,
    }),
  );
  /** Pane ID formats are disjoint, so one set of dwell/completion maps serves both runtimes. */
  const runtimeOf = (paneId: string): HerdrRuntime =>
    CORE_ADDRESS_RE.test(paneId) ? "herdr-core" : "herdr";

  const useSpool = opts.useSpool ?? Boolean(opts.spool || opts.cfg.upstream.mode === "push");
  const ownedSpool =
    useSpool && !opts.spool
      ? openSpool(join(opts.stateDir, "spool.sqlite"), {
          maxEvents: opts.cfg.upstream.spool_max_events,
        })
      : undefined;
  const spool = opts.spool ?? ownedSpool;

  let stopped = true;
  let socket: net.Socket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let coreSubscription: { close(): void } | null = null;
  let coreReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let coreReconnectAttempt = 0;
  let coreReconciling = false;
  let coreDirty = false;
  const pendingDwell = new Map<string, PendingDwell>();
  const emittedBlocked = new Map<string, EmittedBlocked>();
  const workingSince = new Map<string, number>();
  const pendingCompletion = new Map<string, PendingCompletion>();
  const emittedCompleted = new Map<string, number>();

  const callJson = async (
    args: string[],
    cmdTimeoutMs = 15_000,
  ): Promise<Record<string, unknown>> => {
    const res = await run([...base, ...args], { env: childEnv, timeoutMs: cmdTimeoutMs });
    if (res.exitCode !== 0) {
      const detail = res.stderr.replace(/\s+/g, " ").trim().slice(0, 200) || `exit ${res.exitCode}`;
      throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${detail}`);
    }
    const parsed = JSON.parse(res.stdout) as { error?: { message?: string }; result?: unknown };
    if (parsed.error) throw new Error(`herdr error: ${parsed.error.message ?? "unknown"}`);
    return (parsed.result ?? parsed) as Record<string, unknown>;
  };

  const listAgents = async (runtime: HerdrRuntime): Promise<ForwarderAgentInfo[]> => {
    if (runtime === "herdr-core") {
      const panes = await core.list();
      return panes.map((p) => ({ ...p, agent_status: p.agent_status ?? "unknown" }));
    }
    const res = await callJson(["agent", "list", "--json"]);
    const raw = (res.agents ?? res) as unknown;
    return Array.isArray(raw) ? (raw as ForwarderAgentInfo[]) : [];
  };

  const resolveSocketPath = async (): Promise<string | null> => {
    if (opts.socketPath) return opts.socketPath;
    try {
      const res = await callJson(["status", "server", "--json"]);
      const running = res.running === true;
      const sock = typeof res.socket === "string" ? res.socket.trim() : "";
      return running && sock ? sock : null;
    } catch {
      return null;
    }
  };

  const readConfinedTail = async (
    agent: ForwarderAgentInfo,
  ): Promise<{ tail: string; egressMode?: EgressMode; redactions: number }> => {
    const mode = resolveEgressMode(egress, { mcpTool: "herdr_read" });
    if (mode === "block" || mode === "metadata_only") {
      return { tail: "", egressMode: egress ? mode : undefined, redactions: 0 };
    }
    if (!(await isPaneConfined(agent, roots))) {
      return { tail: "", egressMode: egress ? mode : undefined, redactions: 0 };
    }
    try {
      let read: { text?: unknown };
      if (runtimeOf(agent.pane_id) === "herdr-core") {
        read = { text: await core.read(agent.pane_id, readLines) };
      } else {
        const res = await callJson([
          "pane",
          "read",
          agent.pane_id,
          "--lines",
          String(readLines),
          "--json",
        ]);
        read = (res.read ?? res) as { text?: unknown };
      }
      let text = typeof read.text === "string" ? read.text.slice(-MAX_TAIL_CHARS).trim() : "";
      text = redactSecret(text, token);
      let redactions = 0;
      if (egress && mode === "scrub_local" && text) {
        const scrubbed = scrubText(text, egress);
        text = scrubbed.text;
        redactions = scrubbed.redactions;
      }
      return { tail: text, egressMode: egress ? mode : undefined, redactions };
    } catch {
      return { tail: "", egressMode: egress ? mode : undefined, redactions: 0 };
    }
  };

  const audit = (
    kind: HerdrForwardKind,
    ok: boolean,
    durationMs: number,
    meta: { egressMode?: EgressMode; redactions?: number },
    error?: string,
  ): void => {
    const entry: McpAuditEntry = {
      at: new Date(now()).toISOString(),
      server: "herdr-forward",
      tool: `herdr_forward_${kind}`,
      kind,
      ok,
      duration_ms: durationMs,
      ...(meta.egressMode ? { egress_mode: meta.egressMode } : {}),
      ...(meta.redactions ? { redactions: meta.redactions } : {}),
      ...(error ? { error: redactSecret(error, token).slice(0, 240) } : {}),
    };
    try {
      appendAuditLog(auditFile, entry, { now: now() });
    } catch {
      // Audit failure must never crash event forwarding.
    }
  };

  const postPayload = async (
    payload: InboxForwardPayload,
    meta: { egressMode?: EgressMode; redactions?: number } = {},
  ): Promise<boolean> => {
    const started = now();
    if (spool) {
      spool.enqueue(payload, started);
      const res = await spool.drain({
        endpoint,
        token,
        timeoutMs,
        now: started,
        fetchImpl: fetchImpl as (input: string, init?: RequestInit) => Promise<Response>,
      });
      if (res.failed) {
        const msg = redactSecret(res.error ?? "spool drain failed", token);
        audit(payload.kind, false, now() - started, meta, msg);
        onError(msg);
        return false;
      }
      audit(payload.kind, true, now() - started, meta);
      return true;
    }
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const msg = `Inbox forward rejected with HTTP ${response.status}`;
        audit(payload.kind, false, now() - started, meta, msg);
        onError(msg);
        return false;
      }
      audit(payload.kind, true, now() - started, meta);
      return true;
    } catch (error) {
      const msg = redactSecret(error instanceof Error ? error.message : String(error), token);
      audit(payload.kind, false, now() - started, meta, msg);
      onError(`Inbox forward failed: ${msg}`);
      return false;
    }
  };

  const emitBlocked = async (paneId: string, seq: number): Promise<InboxForwardPayload | null> => {
    const pending = pendingDwell.get(paneId);
    if (!pending || pending.seq !== seq) return null;
    pendingDwell.delete(paneId);
    if (stopped) return null;

    const live = pending.agent;
    const { tail, egressMode, redactions } = await readConfinedTail(live);
    if (stopped) return null;

    const payload = buildHerdrForwardPayload({
      host,
      agent: live,
      kind: "blocked",
      seq,
      tail,
    });
    emittedBlocked.set(paneId, { agent: live, seq });
    await postPayload(payload, { egressMode, redactions });
    return payload;
  };

  const emitCompleted = async (
    paneId: string,
    seq: number,
  ): Promise<InboxForwardPayload | null> => {
    const pending = pendingCompletion.get(paneId);
    if (!pending || pending.seq !== seq) return null;
    pendingCompletion.delete(paneId);
    if (stopped) return null;

    const live = pending.agent;
    const { tail, egressMode, redactions } = await readConfinedTail(live);
    if (stopped) return null;

    const payload = buildHerdrForwardPayload({
      host,
      agent: live,
      kind: "completed",
      seq,
      tail,
      workedSeconds: pending.workedSeconds,
    });
    emittedCompleted.set(paneId, seq);
    await postPayload(payload, { egressMode, redactions });
    return payload;
  };

  const emitResolved = async (
    agent: ForwarderAgentInfo,
    seq: number,
  ): Promise<InboxForwardPayload> => {
    const payload = buildHerdrForwardPayload({
      host,
      agent,
      kind: "resolved",
      seq,
    });
    await postPayload(payload);
    return payload;
  };

  const cancelCompletion = (paneId: string): void => {
    const existing = pendingCompletion.get(paneId);
    if (existing) {
      clearTimeout(existing.timer);
      pendingCompletion.delete(paneId);
    }
  };

  /** `inScope` limits disappearance handling to the panes this agent list is authoritative for. */
  const applyAgents = async (
    agents: readonly ForwarderAgentInfo[],
    inScope: (paneId: string) => boolean,
  ): Promise<InboxForwardPayload[]> => {
    if (stopped) return [];
    const liveByPane = new Map<string, ForwarderAgentInfo>();
    for (const agent of agents) {
      if (agent.pane_id) liveByPane.set(agent.pane_id, agent);
    }
    const gone = (paneId: string) => inScope(paneId) && !liveByPane.has(paneId);

    const emitted: InboxForwardPayload[] = [];

    // Cancel or resolve panes that disappeared (closed/exited).
    for (const [paneId, pending] of pendingDwell) {
      if (gone(paneId)) {
        clearTimeout(pending.timer);
        pendingDwell.delete(paneId);
      }
    }
    for (const [paneId] of pendingCompletion) {
      if (gone(paneId)) cancelCompletion(paneId);
    }
    for (const paneId of workingSince.keys()) {
      if (gone(paneId)) workingSince.delete(paneId);
    }
    for (const paneId of emittedCompleted.keys()) {
      if (gone(paneId)) emittedCompleted.delete(paneId);
    }
    for (const [paneId, prev] of emittedBlocked) {
      if (gone(paneId)) {
        emittedBlocked.delete(paneId);
        emitted.push(await emitResolved(prev.agent, prev.seq + 1));
      }
    }

    const currentMs = now();

    for (const live of agents) {
      const paneId = live.pane_id;
      const name = agentLabel(live);
      // `<machine>/t7` is another machine's terminal: never forwarded.
      if (!paneId || !name || paneId.includes("/")) continue;

      const seq = live.state_change_seq ?? 0;
      const isFocused = Boolean(live.focused);
      const isBlockedUnfocused = live.agent_status === "blocked" && (!ignoreFocused || !isFocused);

      // BL-37: track continuous working duration and long-running completions when unfocused.
      if (live.agent_status === "working") {
        if (!workingSince.has(paneId)) workingSince.set(paneId, currentMs);
        emittedCompleted.delete(paneId);
        cancelCompletion(paneId);
      } else if (live.agent_status === "done" || live.agent_status === "idle") {
        const startedAt = workingSince.get(paneId);
        if (startedAt !== undefined) {
          workingSince.delete(paneId);
          const workedMs = Math.max(0, currentMs - startedAt);
          if (
            forwardLongCompletions &&
            workedMs >= minWorkingMs &&
            (!ignoreFocused || !isFocused) &&
            emittedCompleted.get(paneId) !== seq
          ) {
            const workedSeconds = Math.floor(workedMs / 1_000);
            cancelCompletion(paneId);
            if (dwellMs === 0) {
              const dummy = setTimeout(() => {}, 0);
              clearTimeout(dummy);
              pendingCompletion.set(paneId, { timer: dummy, agent: live, seq, workedSeconds });
              const sent = await emitCompleted(paneId, seq);
              if (sent) emitted.push(sent);
            } else {
              const timer = setTimeout(() => {
                void emitCompleted(paneId, seq);
              }, dwellMs);
              timer.unref?.();
              pendingCompletion.set(paneId, { timer, agent: live, seq, workedSeconds });
            }
          }
        } else if (ignoreFocused && isFocused) {
          // User focused the pane during completion dwell: cancel locally at 0 network calls.
          cancelCompletion(paneId);
        }
      } else {
        // blocked, error, or unknown break the continuous working duration.
        workingSince.delete(paneId);
        cancelCompletion(paneId);
      }

      if (isBlockedUnfocused) {
        const already = emittedBlocked.get(paneId);
        if (already && already.seq === seq) continue;

        const existing = pendingDwell.get(paneId);
        if (existing && existing.seq === seq) {
          existing.agent = live;
          continue;
        }
        if (existing) {
          clearTimeout(existing.timer);
          pendingDwell.delete(paneId);
        }

        if (dwellMs === 0) {
          const dummy = setTimeout(() => {}, 0);
          clearTimeout(dummy);
          pendingDwell.set(paneId, { timer: dummy, agent: live, seq });
          const sent = await emitBlocked(paneId, seq);
          if (sent) emitted.push(sent);
          continue;
        }

        const timer = setTimeout(() => {
          void emitBlocked(paneId, seq);
        }, dwellMs);
        timer.unref?.();
        pendingDwell.set(paneId, { timer, agent: live, seq });
      } else {
        const existing = pendingDwell.get(paneId);
        if (existing) {
          clearTimeout(existing.timer);
          pendingDwell.delete(paneId);
        }
        const prev = emittedBlocked.get(paneId);
        if (prev) {
          emittedBlocked.delete(paneId);
          emitted.push(await emitResolved(live, Math.max(seq, prev.seq + 1)));
        }
      }
    }

    return emitted;
  };

  const reconcileRuntime = async (runtime: HerdrRuntime): Promise<InboxForwardPayload[]> => {
    if (stopped) return [];
    let agents: ForwarderAgentInfo[];
    try {
      agents = await listAgents(runtime);
    } catch {
      // An unreachable runtime keeps its state; its panes are not "gone".
      return [];
    }
    return applyAgents(agents, (paneId) => runtimeOf(paneId) === runtime);
  };

  const reconcile = async (
    agentsOverride?: readonly ForwarderAgentInfo[],
  ): Promise<InboxForwardPayload[]> => {
    if (agentsOverride) return applyAgents(agentsOverride, () => true);
    return (await Promise.all(runtimes.map(reconcileRuntime))).flat();
  };

  /** Coalesces event bursts so an older `terminal.list` never applies after a newer one. */
  const reconcileCore = async (): Promise<void> => {
    coreDirty = true;
    if (coreReconciling) return;
    coreReconciling = true;
    try {
      while (coreDirty && !stopped) {
        coreDirty = false;
        await reconcileRuntime("herdr-core");
      }
    } finally {
      coreReconciling = false;
    }
  };

  const connectCore = (): void => {
    if (stopped || coreSubscription) return;
    coreSubscription = core.subscribe({
      onReady: () => {
        coreReconnectAttempt = 0;
        void reconcileCore();
      },
      onChange: () => void reconcileCore(),
      onClose: () => {
        coreSubscription = null;
        if (stopped || coreReconnectTimer) return;
        const delay =
          RECONNECT_DELAYS_MS[Math.min(coreReconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ??
          5_000;
        coreReconnectAttempt += 1;
        coreReconnectTimer = setTimeout(() => {
          coreReconnectTimer = null;
          connectCore();
        }, delay);
        coreReconnectTimer.unref?.();
      },
    });
  };

  const scheduleReconnect = (): void => {
    if (stopped || reconnectTimer) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5_000;
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const resubscribe = (): void => {
    if (socket) {
      const prev = socket;
      socket = null;
      prev.removeAllListeners();
      prev.destroy();
    }
    void connect();
  };

  const connect = async (): Promise<void> => {
    if (stopped || socket) return;
    const sockPath = await resolveSocketPath();
    if (!sockPath) {
      scheduleReconnect();
      return;
    }

    let paneIds: string[] = [];
    try {
      const live = await listAgents("herdr");
      paneIds = live.filter((a) => Boolean(a.pane_id)).map((a) => a.pane_id);
    } catch {
      paneIds = [];
    }

    if (stopped) return;
    const conn = net.createConnection(sockPath);
    conn.unref?.();
    socket = conn;

    let buffer = "";
    conn.on("connect", () => {
      reconnectAttempt = 0;
      const subscriptions: Array<Record<string, string>> = [
        ...paneIds.map((pane_id) => ({ type: "pane.agent_status_changed", pane_id })),
        { type: "pane.agent_detected" },
        { type: "pane.focused" },
        { type: "tab.focused" },
        { type: "workspace.focused" },
        { type: "pane.closed" },
        { type: "pane.exited" },
      ];
      conn.write(
        `${JSON.stringify({
          id: `watch-herdr-forward:${now()}`,
          method: "events.subscribe",
          params: { subscriptions },
        })}\n`,
      );
      void reconcileRuntime("herdr");
    });

    conn.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { event?: string };
          if (msg.event === "pane.agent_detected") {
            resubscribe();
            return;
          }
          if (msg.event) {
            void reconcileRuntime("herdr");
          }
        } catch {
          // Ignore malformed socket frames.
        }
      }
    });

    const onDisconnect = () => {
      if (socket === conn) socket = null;
      conn.destroy();
      scheduleReconnect();
    };
    conn.on("error", onDisconnect);
    conn.on("close", onDisconnect);
  };

  return {
    host,
    endpoint,
    async start() {
      if (!stopped) return;
      stopped = false;
      if (runtimes.includes("herdr-core")) connectCore();
      if (runtimes.includes("herdr")) await connect();
    },
    reconcile,
    stop() {
      stopped = true;
      ownedSpool?.close();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (coreReconnectTimer) {
        clearTimeout(coreReconnectTimer);
        coreReconnectTimer = null;
      }
      coreSubscription?.close();
      coreSubscription = null;
      if (socket) {
        socket.removeAllListeners();
        socket.destroy();
        socket = null;
      }
      for (const pending of pendingDwell.values()) {
        clearTimeout(pending.timer);
      }
      pendingDwell.clear();
      for (const pending of pendingCompletion.values()) {
        clearTimeout(pending.timer);
      }
      pendingCompletion.clear();
      workingSince.clear();
      emittedBlocked.clear();
      emittedCompleted.clear();
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let root = process.cwd();
  let inboxUrl: string | undefined;
  let dwellMs: number | undefined;
  let minWorkingMs: number | undefined;
  let forwardLongCompletions: boolean | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--inbox-url" && args[i + 1]) {
      inboxUrl = args[++i];
    } else if (arg?.startsWith("--inbox-url=")) {
      inboxUrl = arg.slice("--inbox-url=".length);
    } else if (arg === "--dwell-seconds" && args[i + 1]) {
      dwellMs = Math.max(0, Number(args[++i]) * 1000);
    } else if (arg === "--min-working-seconds" && args[i + 1]) {
      minWorkingMs = Math.max(0, Number(args[++i]) * 1000);
    } else if (arg === "--forward-long-completions") {
      forwardLongCompletions = true;
    } else if (arg && !arg.startsWith("-")) {
      root = resolve(arg);
    }
  }

  const cfg = loadConfig(root);
  const forwarder = createHerdrForwarder({
    cfg,
    stateDir: join(root, ".state"),
    inboxUrl,
    dwellMs,
    minWorkingMs,
    forwardLongCompletions,
  });

  const shutdown = () => {
    forwarder.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await forwarder.start();
  await new Promise(() => {});
}
