/**
 * Zero-dependency JSON-RPC 2.0 (NDJSON over a Unix domain socket) client for herdr-core (`hc`).
 *
 * Security boundary: the local socket also federates connected remote machines
 * (`<machine>/t7`). The relay is local-only, so every method here drops or rejects any
 * terminal address that is not a bare local one.
 */
import net from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const HERDR_AGENT_KINDS = ["pi", "claude", "codex"] as const;

export const CORE_ADDRESS_RE = /^t[a-zA-Z0-9]{1,16}$/;

const MAX_LINE_CHARS = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
/** `terminal.send` may hold the paste for up to 60s while a person has a draft. */
const SEND_TIMEOUT_MS = 70_000;
const STATES = new Set(["idle", "working", "done", "blocked", "error"]);

export type HerdrBlockedKind = "permission" | "question" | "auth";

type CoreTerminal = {
  address: string;
  name?: string | null;
  argv?: string[];
  cwd?: string | null;
  template?: string | null;
  turn?: number | null;
  reported?: boolean;
  status?: { state?: string; app?: string; kind?: string } | null;
  status_ms?: number | null;
  labels?: Record<string, unknown> | null;
  parent?: string | null;
  foreground?: { cwd?: string | null } | null;
};

export type CorePane = {
  pane_id: string;
  name: string | null;
  agent: string | null;
  agent_status: string | null;
  status_kind: HerdrBlockedKind | null;
  status_ms: number | null;
  turn: number | null;
  labels?: Record<string, string>;
  parent?: string | null;
  cwd: string | null;
  foreground_cwd: string | null;
  focused: false;
  state_change_seq: number;
};

export type CoreWaitResult = { ended?: boolean; reason?: string; status?: string | null };

export function coreSocketPath(opts: {
  socket?: string | undefined;
  session: string;
  env: Record<string, string | undefined>;
}): string {
  if (opts.socket) return opts.socket;
  const state = opts.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "herdr-core", opts.session, `${opts.session}.sock`);
}

function assertLocalAddress(address: unknown): string {
  if (typeof address !== "string" || !CORE_ADDRESS_RE.test(address)) {
    throw new Error("herdr-core terminal is not a local address");
  }
  return address;
}

function normalizeBlockedKind(raw: unknown): HerdrBlockedKind | null {
  return raw === "permission" || raw === "question" || raw === "auth" ? raw : null;
}

function normalizeNonNegativeInt(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
}

function normalizeLabels(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 32) break;
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.length > 64 || typeof value !== "string") continue;
    out[trimmedKey] = value.slice(0, 256);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function toPane(t: CoreTerminal): CorePane {
  const agent = t.status?.app ?? t.template ?? t.argv?.[0] ?? null;
  const state = t.status?.state;
  const recognized =
    Boolean(t.reported) ||
    Boolean(t.status) ||
    (agent !== null && (HERDR_AGENT_KINDS as readonly string[]).includes(basename(agent)));
  const statusMs = normalizeNonNegativeInt(t.status_ms);
  const turn = normalizeNonNegativeInt(t.turn);
  const labels = normalizeLabels(t.labels);
  const parent =
    typeof t.parent === "string" && CORE_ADDRESS_RE.test(t.parent.trim()) ? t.parent.trim() : null;
  return {
    pane_id: t.address,
    name: t.name ?? null,
    agent,
    agent_status: state && STATES.has(state) ? state : recognized ? "unknown" : null,
    status_kind: normalizeBlockedKind(t.status?.kind),
    status_ms: statusMs,
    turn,
    ...(labels ? { labels } : {}),
    ...(parent ? { parent } : {}),
    cwd: t.cwd ?? null,
    foreground_cwd: t.foreground?.cwd ?? null,
    focused: false,
    state_change_seq: statusMs ?? turn ?? 0,
  };
}

/** Opens a connection, sends one request, and hands each received NDJSON message to `onMessage`. */
function openRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  onMessage: (message: Record<string, unknown>) => void,
  onClose: (error: Error) => void,
): net.Socket {
  const conn = net.createConnection(socketPath);
  let buffer = "";
  let failure: Error | undefined;
  conn.setEncoding("utf8");
  conn.on("connect", () => {
    conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  });
  conn.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore malformed frames; a missing reply surfaces as a timeout or close.
      }
    }
    if (buffer.length > MAX_LINE_CHARS) conn.destroy(new Error("response too large"));
  });
  conn.on("error", (error) => {
    failure = error;
  });
  conn.on("close", () => onClose(failure ?? new Error("connection closed")));
  return conn;
}

function rpcError(method: string, detail: string): Error {
  return new Error(
    `herdr-core ${method} failed: ${detail.replace(/\s+/g, " ").trim().slice(0, 200)}`,
  );
}

function request(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      fn();
    };
    const conn = openRpc(
      socketPath,
      method,
      params,
      (message) => {
        if (message.id !== 1) return;
        const error = message.error as { message?: string } | undefined;
        if (error) settle(() => reject(rpcError(method, error.message ?? "unknown error")));
        else settle(() => resolve((message.result ?? {}) as Record<string, unknown>));
      },
      (error) => settle(() => reject(rpcError(method, error.message))),
    );
    const timer = setTimeout(() => settle(() => reject(rpcError(method, "timed out"))), timeoutMs);
  });
}

export function createCoreClient(socketPath: string) {
  const onTerminal = async (
    method: string,
    terminal: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ) =>
    request(socketPath, method, { terminal: assertLocalAddress(terminal), ...params }, timeoutMs);

  return {
    status: () => request(socketPath, "server.status", {}),
    async list(): Promise<CorePane[]> {
      const res = await request(socketPath, "terminal.list", { all: false });
      if (!Array.isArray(res.terminals)) throw rpcError("terminal.list", "unexpected response");
      return (res.terminals as CoreTerminal[])
        .filter((t) => typeof t?.address === "string" && CORE_ADDRESS_RE.test(t.address))
        .map(toPane);
    },
    async get(terminal: string): Promise<CorePane> {
      const res = (await onTerminal("terminal.get", terminal)) as CoreTerminal;
      assertLocalAddress(res.address);
      return toPane(res);
    },
    async read(terminal: string, lines: number): Promise<string> {
      const res = await onTerminal("terminal.read", terminal, { lines });
      const text = typeof res.text === "string" ? res.text : "";
      return text.trimEnd().split("\n").slice(-lines).join("\n");
    },
    async run(opts: { argv: string[]; cwd: string; name?: string }): Promise<string> {
      const res = await request(socketPath, "terminal.run", {
        ...opts,
        no_parent: true,
        no_notify: true,
        outlive_parent: true,
      });
      return assertLocalAddress(res.address);
    },
    async send(terminal: string, text: string, opts?: { force?: boolean }): Promise<void> {
      await onTerminal(
        "terminal.send",
        terminal,
        { text, ...(opts?.force ? { force: true } : {}) },
        SEND_TIMEOUT_MS,
      );
    },
    async keys(terminal: string, keys: readonly string[]): Promise<void> {
      await onTerminal("terminal.keys", terminal, { keys: [...keys] });
    },
    async wait(terminal: string, timeoutSeconds: number): Promise<CoreWaitResult> {
      return (await onTerminal(
        "terminal.wait",
        terminal,
        { timeout: timeoutSeconds },
        (timeoutSeconds + 5) * 1_000,
      )) as CoreWaitResult;
    },
    async kill(terminal: string): Promise<void> {
      await onTerminal("terminal.kill", terminal);
    },
    async rm(terminal: string): Promise<void> {
      await onTerminal("terminal.rm", terminal);
    },
    /**
     * `events.subscribe`: `onReady` fires with the initial snapshot, `onChange` for every later
     * local change (including `missed`). Callers re-list rather than applying event payloads.
     */
    subscribe(handlers: { onReady: () => void; onChange: () => void; onClose: () => void }): {
      close(): void;
    } {
      let closed = false;
      const conn = openRpc(
        socketPath,
        "events.subscribe",
        {},
        (message) => {
          if (message.id === 1) {
            if (message.error) conn.destroy();
            else handlers.onReady();
            return;
          }
          if (message.method !== "event") return;
          const event = message.params as { type?: string; terminal?: unknown } | undefined;
          if (!event || event.type === "heartbeat") return;
          if (typeof event.terminal === "string" && event.terminal.includes("/")) return;
          handlers.onChange();
        },
        () => {
          if (!closed) handlers.onClose();
        },
      );
      conn.unref();
      return {
        close() {
          closed = true;
          conn.destroy();
        },
      };
    },
  };
}
