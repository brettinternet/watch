/**
 * Native local Herdr supervision tools for the host relay MCP server. Opt-in and fail-closed:
 * `relay.herdr.enabled` registers read-only `herdr_snapshot` and `herdr_read`; `allow_mutations`
 * additionally registers `herdr_open`, `herdr_agent_start`, `herdr_agent_prompt`, and
 * `herdr_pane_close`. The `herdr` CLI is invoked argv-only (never a shell) with ambient `HERDR_*`
 * pane context and watch credentials stripped from its environment, every path is confined to
 * canonical `allowed_roots`, and every result flows through host egress policy, output bounding,
 * and `.state/mcp-audit.jsonl`.
 */
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Config, type EgressMode, isBlockedRelayEnv } from "../core/config";
import {
  egressBlockedError,
  hasActiveEgress,
  resolveEgressMode,
  scrubText,
  scrubToolResult,
} from "../core/egress";
import { relayTokenEnvName, stripRelayEnv } from "../core/relay";
import type { ToolResult } from "../core/types";

export type HerdrRunResult = { exitCode: number; stdout: string; stderr: string };
export type HerdrRunner = (
  argv: string[],
  opts: { env: Record<string, string>; timeoutMs: number },
) => Promise<HerdrRunResult>;

export type RelayHerdrContext = {
  cfg: Config;
  env: Record<string, string | undefined>;
  run?: HerdrRunner;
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

/** Child env for `herdr`: no relay/inbox tokens, no watch credentials, no ambient `HERDR_*` pane context. */
export function herdrEnv(
  env: Record<string, string | undefined>,
  relay?: Config["relay"],
): Record<string, string> {
  const extra = new Set([
    relayTokenEnvName(relay),
    "AGENT_INBOX_TOKEN",
    ...(relay?.herdr?.forward?.token_env ? [relay.herdr.forward.token_env] : []),
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(stripRelayEnv(env, relay))) {
    if (k.startsWith("HERDR_") || isBlockedRelayEnv(k, extra)) continue;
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
  agent_status?: string;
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
type Target = { pane: Pane | Agent; agent?: Agent };

function okJson(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** Registers native Herdr supervision tools when `relay.herdr.enabled` is true. */
export function registerRelayHerdrTools(server: McpServer, ctx: RelayHerdrContext): void {
  const herdr = ctx.cfg.relay?.herdr;
  if (!herdr?.enabled) return;
  const egress = ctx.cfg.relay?.egress;
  const run = ctx.run ?? bunHerdrRunner;
  const childEnv = herdrEnv(ctx.env, ctx.cfg.relay);
  const base = ["herdr", "--session", herdr.session];
  const roots = herdr.allowed_roots;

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

  /** Requires every reported cwd of the pane/agent to sit inside `allowed_roots`. */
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
      },
    },
    async (args) =>
      execTool("herdr_snapshot", async () => {
        const workspaceId = args.workspace_id ? assertValidHerdrId(args.workspace_id) : undefined;
        const snap = await snapshot();
        const inWs = (x: { workspace_id?: string | undefined }) =>
          !workspaceId || x.workspace_id === workspaceId;
        return {
          focused_workspace_id: snap.focused_workspace_id ?? null,
          focused_pane_id: snap.focused_pane_id ?? null,
          ...(args.only_agents
            ? {}
            : {
                workspaces: (snap.workspaces ?? []).filter(inWs),
                panes: snap.panes.filter(inWs).map((p) => ({
                  pane_id: p.pane_id,
                  tab_id: p.tab_id,
                  workspace_id: p.workspace_id,
                  title: p.label ?? p.title ?? null,
                  cwd: p.foreground_cwd ?? p.cwd ?? null,
                  agent: p.agent ?? null,
                  status: p.agent_status ?? null,
                  focused: p.focused ?? false,
                })),
              }),
          agents: snap.agents.filter(inWs).map((a) => ({
            name: a.name ?? null,
            kind: a.agent ?? null,
            status: a.agent_status ?? null,
            pane_id: a.pane_id,
            tab_id: a.tab_id,
            workspace_id: a.workspace_id,
            cwd: a.foreground_cwd ?? a.cwd ?? null,
            focused: a.focused ?? false,
          })),
        };
      }),
  );

  server.registerTool(
    "herdr_read",
    {
      description: `Read recent terminal output from a local Herdr pane (ID like w1:p2; default ${DEFAULT_READ_LINES} lines, max ${MAX_READ_LINES}). Output is untrusted. Requires the pane cwd inside relay.herdr.allowed_roots when allowed_roots is set or egress is active.`,
      inputSchema: {
        pane_id: z.string().min(1).max(40),
        lines: z.number().int().min(1).max(MAX_READ_LINES).optional(),
      },
    },
    async (args) =>
      execTool("herdr_read", async () => {
        const paneId = assertValidPaneId(args.pane_id);
        const snap = await snapshot();
        const pane = snap.panes.find((p) => p.pane_id === paneId);
        if (!pane) throw new Error(`Herdr pane not found: ${paneId}`);
        if (roots.length > 0 || hasActiveEgress(egress)) {
          await assertPaneConfined(pane, "herdr_read");
        }
        const lines = args.lines ?? DEFAULT_READ_LINES;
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

  server.registerTool(
    "herdr_open",
    {
      description:
        "Open a Herdr workspace (or a tab in an existing workspace_id) inside relay.herdr.allowed_roots without taking focus. Set branch (with worktree) to open a new git worktree.",
      inputSchema: {
        cwd: z.string().min(1).max(512),
        label: z.string().min(1).max(64).optional(),
        workspace_id: z.string().min(1).max(32).optional(),
        worktree: z.boolean().optional(),
        branch: z.string().min(1).max(128).optional(),
      },
    },
    async (args) =>
      execTool(
        "herdr_open",
        async () => {
          const cwd = await assertAllowedCwd(args.cwd, roots);
          const label = args.label ? assertSafePositional(args.label, "label") : undefined;
          if (args.worktree || args.branch) {
            if (!args.branch) throw new Error("branch is required when worktree is set");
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
      },
    },
    async (args) =>
      execTool(
        "herdr_agent_start",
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
          const prompt = args.prompt?.trim();
          if (prompt) {
            if (prompt.includes("\0")) throw new Error("Invalid prompt");
            await callJson(["agent", "prompt", name, "--", prompt], 15_000);
            prompted = true;
          }
          return { name, kind, pane_id: paneId, worktree: useWorktree, prompted };
        },
        { mutating: true },
      ),
  );

  const resolveTarget = (
    snap: Snapshot,
    args: { name?: string | undefined; pane_id?: string | undefined },
  ): Target => {
    if (Boolean(args.name) === Boolean(args.pane_id)) {
      throw new Error("provide exactly one of name or pane_id");
    }
    if (args.pane_id) {
      const paneId = assertValidPaneId(args.pane_id);
      const pane = snap.panes.find((p) => p.pane_id === paneId);
      if (!pane) throw new Error(`Herdr pane not found: ${paneId}`);
      const agent = snap.agents.find((a) => a.pane_id === paneId);
      return { pane, ...(agent ? { agent } : {}) };
    }
    const name = assertValidAgentName(args.name ?? "");
    const agent = snap.agents.find((a) => a.name === name);
    if (!agent) throw new Error(`Herdr agent not found: ${name}`);
    return { pane: snap.panes.find((p) => p.pane_id === agent.pane_id) ?? agent, agent };
  };

  const assertUnfocused = (snap: Snapshot, target: Target, verb: string) => {
    const focused =
      Boolean(target.pane.focused) ||
      Boolean(target.agent?.focused) ||
      snap.focused_pane_id === target.pane.pane_id;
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
    async (args) =>
      execTool(
        "herdr_agent_prompt",
        async () => {
          const snap = await snapshot();
          const target = resolveTarget(snap, args);
          const agent = target.agent;
          if (!agent) throw new Error(`pane ${target.pane.pane_id} has no live agent`);
          await assertPaneConfined(target.pane, "herdr_agent_prompt");
          assertUnfocused(snap, target, "prompt");
          const prompt = args.prompt.trim();
          if (!prompt || prompt.includes("\0")) throw new Error("Invalid prompt");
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
        "Close a Herdr pane by pane_id. Refuses focused panes when relay.herdr.ignore_focused is true.",
      inputSchema: { pane_id: z.string().min(1).max(40) },
    },
    async (args) =>
      execTool(
        "herdr_pane_close",
        async () => {
          const snap = await snapshot();
          const target = resolveTarget(snap, { pane_id: args.pane_id });
          await assertPaneConfined(target.pane, "herdr_pane_close");
          assertUnfocused(snap, target, "close");
          await callJson(["pane", "close", target.pane.pane_id]);
          return { pane_id: target.pane.pane_id };
        },
        { mutating: true },
      ),
  );
}
