/**
 * Standalone local Herdr blocked-agent event forwarder for Agent Inbox (`POST /v1/events`).
 * Subscribes directly to the local Herdr Unix socket with reconnect backoff, ignores focused
 * panes and non-blocked states (`idle`, `working`, `unknown`, `done`), applies a local dwell
 * timer before emitting `kind: "blocked"` (cancelling locally at 0 network calls if focused or
 * resumed first), enforces `relay.herdr.allowed_roots` + `relay.egress` scrubbing on pane tails,
 * sends lightweight `kind: "resolved"` cancellations when an emitted pane is focused/resumed/closed,
 * and logs every emitted event to `.state/mcp-audit.jsonl`.
 */
import { realpath } from "node:fs/promises";
import net from "node:net";
import { join, relative, resolve } from "node:path";
import { appendAuditLog, type McpAuditEntry, mcpAuditPath } from "../core/audit";
import { type Config, type EgressMode, loadConfig } from "../core/config";
import { resolveEgressMode, scrubText } from "../core/egress";
import { normalizeInboxEventsUrl, redactSecret, relayHost } from "../core/relay";
import { type EventSpool, openSpool } from "../core/spool";
import { bunHerdrRunner, type HerdrRunner, herdrEnv } from "./relay-herdr";

export { normalizeInboxEventsUrl };

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000] as const;
const MAX_TAIL_CHARS = 2_000;
const MAX_DETAILS_CHARS = 4_096;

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

export type InboxForwardPayload = {
  kind: "blocked" | "resolved";
  node_id: string;
  tags: string[];
  urgency: "high" | "low";
  summary: string;
  details: string;
  project: string;
  herdr: {
    machine: string;
    agent: string;
    pane_id: string;
    tab_id?: string;
    workspace_id?: string;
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
  timeoutMs?: number;
  readLines?: number;
  socketPath?: string;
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

type EmittedBlocked = {
  agent: ForwarderAgentInfo;
  seq: number;
};

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/-]+/g, "_").slice(0, 48) || "unknown";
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
  kind: "blocked" | "resolved";
  seq: number;
  tail?: string;
}): InboxForwardPayload {
  const name = agentLabel(opts.agent) || opts.agent.pane_id;
  const project = `herdr:${opts.host}`.slice(0, 120);
  const summary =
    opts.kind === "blocked"
      ? `[${opts.host}] Herdr agent "${name}" is blocked`.slice(0, 300)
      : `[${opts.host}] Herdr agent "${name}" resumed or focused`.slice(0, 300);

  const metaLines = [
    `machine: ${opts.host}`,
    `status: ${opts.kind === "blocked" ? "blocked" : "resolved"}`,
  ];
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
          "resolved",
          String(opts.seq),
        ]
  )
    .join(":")
    .slice(0, 128);

  return {
    kind: opts.kind,
    node_id: opts.host,
    tags: opts.kind === "blocked" ? ["agent_blocked", "herdr"] : ["agent_resolved", "herdr"],
    urgency: opts.kind === "blocked" ? "high" : "low",
    summary,
    details,
    project,
    herdr: {
      machine: opts.host,
      agent: name.slice(0, 64),
      pane_id: opts.agent.pane_id,
      ...(opts.agent.tab_id ? { tab_id: opts.agent.tab_id } : {}),
      ...(opts.agent.workspace_id ? { workspace_id: opts.agent.workspace_id } : {}),
    },
    idempotency_key: idempotencyKey,
  };
}

/**
 * Creates a fail-closed local Herdr blocked-agent forwarder for Agent Inbox.
 */
export function createHerdrForwarder(opts: HerdrForwarderOptions): HerdrForwarderHandle {
  const herdrCfg = opts.cfg.relay?.herdr;
  const fwdCfg = herdrCfg?.forward;
  const env = opts.env ?? process.env;
  const rawUrl = opts.inboxUrl ?? fwdCfg?.inbox_url;
  if (!rawUrl) {
    throw new Error("Agent Inbox URL is required (relay.herdr.forward.inbox_url or --inbox-url)");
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
  const egress = opts.cfg.relay?.egress;
  const host = relayHost(opts.cfg.relay);
  const dwellMs = Math.max(0, opts.dwellMs ?? fwdCfg?.dwell ?? 60_000);
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? fwdCfg?.timeout ?? 10_000);
  const readLines = Math.max(1, Math.min(200, opts.readLines ?? fwdCfg?.read_lines ?? 40));
  const run = opts.run ?? bunHerdrRunner;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const onError =
    opts.onError ?? ((msg: string) => process.stderr.write(`[herdr-forward] ${msg}\n`));
  const childEnv = herdrEnv(env, opts.cfg.relay);
  const auditFile = mcpAuditPath(opts.stateDir);
  const base = ["herdr", "--session", session];

  const useSpool = opts.useSpool ?? Boolean(opts.spool || opts.cfg.relay?.mode === "push");
  const ownedSpool =
    useSpool && !opts.spool
      ? openSpool(join(opts.stateDir, "spool.sqlite"), {
          ...(opts.cfg.relay?.spool_max_events !== undefined
            ? { maxEvents: opts.cfg.relay.spool_max_events }
            : {}),
        })
      : undefined;
  const spool = opts.spool ?? ownedSpool;

  let stopped = true;
  let socket: net.Socket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  const pendingDwell = new Map<string, PendingDwell>();
  const emittedBlocked = new Map<string, EmittedBlocked>();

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

  const listAgents = async (): Promise<ForwarderAgentInfo[]> => {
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
      const res = await callJson([
        "pane",
        "read",
        agent.pane_id,
        "--lines",
        String(readLines),
        "--json",
      ]);
      const read = (res.read ?? res) as { text?: unknown };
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
    kind: "blocked" | "resolved",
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
        const msg = res.error ?? "spool drain failed";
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

  const reconcile = async (
    agentsOverride?: readonly ForwarderAgentInfo[],
  ): Promise<InboxForwardPayload[]> => {
    if (stopped) return [];
    let agents: readonly ForwarderAgentInfo[];
    try {
      agents = agentsOverride ?? (await listAgents());
    } catch {
      return [];
    }

    const liveByPane = new Map<string, ForwarderAgentInfo>();
    for (const agent of agents) {
      if (agent.pane_id) liveByPane.set(agent.pane_id, agent);
    }

    const emitted: InboxForwardPayload[] = [];

    // Cancel or resolve panes that disappeared (closed/exited).
    for (const [paneId, pending] of pendingDwell) {
      if (!liveByPane.has(paneId)) {
        clearTimeout(pending.timer);
        pendingDwell.delete(paneId);
      }
    }
    for (const [paneId, prev] of emittedBlocked) {
      if (!liveByPane.has(paneId)) {
        emittedBlocked.delete(paneId);
        emitted.push(await emitResolved(prev.agent, prev.seq + 1));
      }
    }

    for (const live of agents) {
      const paneId = live.pane_id;
      const name = agentLabel(live);
      if (!paneId || !name) continue;

      const isBlockedUnfocused =
        live.agent_status === "blocked" && (!ignoreFocused || !live.focused);
      const seq = live.state_change_seq ?? 0;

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
      const live = await listAgents();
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
      void reconcile();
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
            void reconcile();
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
      await connect();
    },
    reconcile,
    stop() {
      stopped = true;
      ownedSpool?.close();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket) {
        socket.removeAllListeners();
        socket.destroy();
        socket = null;
      }
      for (const pending of pendingDwell.values()) {
        clearTimeout(pending.timer);
      }
      pendingDwell.clear();
      emittedBlocked.clear();
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let root = process.cwd();
  let inboxUrl: string | undefined;
  let dwellMs: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--inbox-url" && args[i + 1]) {
      inboxUrl = args[++i];
    } else if (arg?.startsWith("--inbox-url=")) {
      inboxUrl = arg.slice("--inbox-url=".length);
    } else if (arg === "--dwell-seconds" && args[i + 1]) {
      dwellMs = Math.max(0, Number(args[++i]) * 1000);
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
  });

  const shutdown = () => {
    forwarder.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await forwarder.start();
  // Keep process alive while the unref'd Herdr socket handles reconnects and events.
  await new Promise(() => {});
}
