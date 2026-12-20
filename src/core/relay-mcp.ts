/**
 * Unified host relay stdio MCP server. Composes `watch-mcp` tools with lazily spawned,
 * allowlisted local stdio MCP servers (such as `bl`, `noon`, and `hum`) under deterministic
 * `<proxy>_<tool>` names. Keeps stdout strictly reserved for JSON-RPC framing, isolates proxied
 * child processes from watch secrets, bounds tool outputs, appends mode-0600 audit logs to
 * `.state/mcp-audit.jsonl`, and tears down all spawned children on stdin EOF, SIGTERM, or SIGINT.
 */
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import { InMemoryTaskStore, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  appendAuditLog,
  MCP_AUDIT_MAX_BYTES,
  MCP_AUDIT_RETENTION_DAYS,
  type McpAuditEntry,
  mcpAuditPath,
  pruneAuditLog,
} from "./audit";
import {
  type Config,
  effectiveEgress,
  type EgressMode,
  isBlockedRelayEnv,
  loadConfig,
  type RelayEgress,
  type RelayMcpProxy,
  type UpstreamConfig,
} from "./config";
import { egressBlockedError, resolveEgressMode, scrubText, scrubToolResult } from "./egress";
import { redactSecret, relayTokenEnvName } from "./relay";
import type { ToolResult } from "./types";

export {
  appendAuditLog,
  MCP_AUDIT_MAX_BYTES,
  MCP_AUDIT_RETENTION_DAYS,
  type McpAuditEntry,
  mcpAuditPath,
  pruneAuditLog,
};

export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;

const SAFE_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TMPDIR",
  "HUM_RUNTIME_DIR",
  "NOON_STATE_DIR",
] as const;

const SAFE_BASE_ENV_PREFIXES = ["LC_", "XDG_"] as const;

export type RelayAuditMeta = {
  item_key?: string;
  draft_id?: string;
  kind?: string;
  source?: string;
  egress_mode?: EgressMode;
  redactions?: number;
};

export type ProxyConnector = (
  name: string,
  proxy: RelayMcpProxy,
  env: Record<string, string>,
) => Promise<Client>;

type ContentBlock = { type: "text"; text: string } | { type: string; [key: string]: unknown };

type AnyToolResult = {
  content: ContentBlock[];
  isError?: boolean;
};

/**
 * Builds a sanitized, secret-free environment for a proxied child MCP process: minimal safe base
 * variables plus explicit `env_passthrough`, unconditionally excluding watch credentials.
 */
export function proxyEnv(
  env: Record<string, string | undefined>,
  passthrough: readonly string[] = [],
  upstream?: UpstreamConfig,
  extraBlockedNames?: readonly string[],
): Record<string, string> {
  const extraBlocked = new Set([relayTokenEnvName(upstream), ...(extraBlockedNames ?? [])]);
  const out: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = env[key];
    if (val !== undefined && !isBlockedRelayEnv(key, extraBlocked)) out[key] = val;
  }
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || isBlockedRelayEnv(key, extraBlocked)) continue;
    if (SAFE_BASE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) out[key] = val;
  }
  for (const key of passthrough) {
    const val = env[key];
    if (val !== undefined && !isBlockedRelayEnv(key, extraBlocked)) out[key] = val;
  }
  return out;
}

function collectSecretValues(
  env: Record<string, string | undefined>,
  upstream?: UpstreamConfig,
  extraBlockedNames?: readonly string[],
): string[] {
  const extraBlocked = new Set([relayTokenEnvName(upstream), ...(extraBlockedNames ?? [])]);
  const secrets = new Set<string>();
  for (const [key, val] of Object.entries(env)) {
    if (!val || val.length < 4) continue;
    if (isBlockedRelayEnv(key, extraBlocked)) secrets.add(val);
  }
  // Redact longer secrets first so substrings don't leave partial fragments behind.
  return [...secrets].sort((a, b) => b.length - a.length);
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = redactSecret(out, secret);
  return out;
}

/** Truncates `text` to at most `maxBytes` UTF-8 bytes without splitting multi-byte code points. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** Bounds a text payload to at most `maxBytes` UTF-8 bytes, appending a clear truncation notice. */
export function boundText(
  text: string,
  maxBytes = DEFAULT_MAX_OUTPUT_BYTES,
): { text: string; truncated: boolean } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return { text, truncated: false };
  const notice = `\n\n[truncated: output exceeded ${maxBytes} bytes (${totalBytes} bytes total)]`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  if (noticeBytes >= maxBytes) {
    return { text: truncateUtf8(notice.trimStart(), maxBytes), truncated: true };
  }
  const budget = maxBytes - noticeBytes;
  return { text: `${truncateUtf8(text, budget)}${notice}`, truncated: true };
}

/** Bounds all text blocks in a tool result so combined text bytes stay within `maxBytes`. */
export function boundToolResult<T extends AnyToolResult>(
  result: T,
  maxBytes = DEFAULT_MAX_OUTPUT_BYTES,
): T {
  const totalTextBytes = result.content.reduce(
    (sum, block) =>
      block.type === "text" && typeof block.text === "string"
        ? sum + Buffer.byteLength(block.text, "utf8")
        : sum,
    0,
  );
  if (totalTextBytes <= maxBytes) return result;

  const notice = `\n\n[truncated: output exceeded ${maxBytes} bytes (${totalTextBytes} bytes total)]`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  if (noticeBytes >= maxBytes) {
    return {
      ...result,
      content: [{ type: "text", text: truncateUtf8(notice.trimStart(), maxBytes) }],
    };
  }

  let remaining = maxBytes - noticeBytes;
  let noticed = false;
  const bounded: ContentBlock[] = [];
  for (const block of result.content) {
    if (block.type !== "text" || typeof block.text !== "string") {
      bounded.push(block);
      continue;
    }
    if (noticed) continue;
    const bytes = Buffer.byteLength(block.text, "utf8");
    if (bytes <= remaining) {
      bounded.push(block);
      remaining -= bytes;
    } else {
      bounded.push({ ...block, text: `${truncateUtf8(block.text, remaining)}${notice}` });
      remaining = 0;
      noticed = true;
    }
  }
  if (!noticed) bounded.push({ type: "text", text: notice.trimStart() });
  return { ...result, content: bounded };
}

/** Spawns a proxied local stdio MCP server with a sanitized environment and stderr on stderr. */
export async function connectProxy(
  name: string,
  proxy: RelayMcpProxy,
  env: Record<string, string>,
): Promise<Client> {
  const [command, ...args] = proxy.command;
  const transport = new StdioClientTransport({
    command: command!,
    args,
    ...(proxy.cwd ? { cwd: proxy.cwd } : {}),
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "watch-relay", version: "1" });
  try {
    await client.connect(transport, { timeout: proxy.timeout });
  } catch (e) {
    await client.close().catch(() => {});
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`proxy "${name}" failed to start: ${msg}`);
  }
  return client;
}

function summarizeError(result: AnyToolResult, secrets: readonly string[]): string {
  const raw = result.content
    .flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : []))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const redacted = redactSecrets(raw || "tool returned error", secrets);
  return redacted.length > 200 ? `${redacted.slice(0, 197)}...` : redacted;
}

export type RelayServerHandle = {
  server: McpServer;
  close: () => Promise<void>;
};

export type RelayToolRegistrationContext = {
  server: McpServer;
  tasks: TasksExtension;
  taskStore: InMemoryTaskStore;
  primary: string;
  stateDir: string;
  cfg: Config;
  egress?: RelayEgress;
  readOnly: boolean;
  noSlack: boolean;
  env: Record<string, string | undefined>;
  now: () => number;
  maxOutputBytes: number;
  boundResult: <T extends ToolResult>(result: T) => T;
  summarizeError: (result: AnyToolResult) => string;
  redactError: (text: string) => string;
  recordAudit: (
    serverName: string,
    tool: string,
    ok: boolean,
    durationMs: number,
    error?: string,
    meta?: RelayAuditMeta,
  ) => void;
  onClose: (fn: () => Promise<void>) => void;
};

/**
 * Creates the core host relay MCP gateway: allowlisted local MCP proxies configured under
 * `relay.mcp.proxies`, mode-0600 auditing, egress scrubbing, output bounding, secret stripping,
 * and optional caller-registered tool modules (`registerTools`).
 */
export function createCoreRelayServer(opts: {
  primary: string;
  readOnly?: boolean;
  noSlack?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => number;
  maxOutputBytes?: number;
  auditMaxBytes?: number;
  client?: string;
  allowTools?: ReadonlySet<string>;
  enforceScrub?: boolean;
  connectProxy?: ProxyConnector;
  registerTools?: (ctx: RelayToolRegistrationContext) => void;
}): RelayServerHandle {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const stateDir = join(opts.primary, ".state");
  const auditFile = mcpAuditPath(stateDir);
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const cfg = loadConfig(opts.primary);
  const httpTokenEnvNames = Object.values(cfg.mcp_http?.clients ?? {}).map((c) => c.token_env);
  const secrets = collectSecretValues(env, cfg.upstream, httpTokenEnvNames);
  const proxyConnect = opts.connectProxy ?? connectProxy;

  const recordAudit = (
    serverName: string,
    tool: string,
    ok: boolean,
    durationMs: number,
    error?: string,
    meta?: RelayAuditMeta,
  ) => {
    const entry: McpAuditEntry = {
      at: new Date(now()).toISOString(),
      server: serverName,
      tool,
      ok,
      duration_ms: Math.max(0, Math.round(durationMs)),
      ...(opts.client ? { client: opts.client } : {}),
      ...(meta?.item_key ? { item_key: meta.item_key } : {}),
      ...(meta?.draft_id ? { draft_id: meta.draft_id } : {}),
      ...(meta?.kind ? { kind: meta.kind } : {}),
      ...(meta?.source ? { source: meta.source } : {}),
      ...(meta?.egress_mode ? { egress_mode: meta.egress_mode } : {}),
      ...(meta?.redactions ? { redactions: meta.redactions } : {}),
      ...(error ? { error: redactSecrets(error, secrets).slice(0, 200) } : {}),
    };
    try {
      appendAuditLog(auditFile, entry, {
        now: now(),
        ...(opts.auditMaxBytes !== undefined ? { maxBytes: opts.auditMaxBytes } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`relay-mcp: failed to write audit log: ${msg}`);
    }
  };

  const closeHandlers: Array<() => Promise<void>> = [];
  let closed = false;
  const baseEgress = effectiveEgress(cfg.node);
  const egress: RelayEgress | undefined = opts.enforceScrub
    ? baseEgress
      ? {
          ...baseEgress,
          default_mode:
            baseEgress.default_mode === "allow" ? "scrub_local" : baseEgress.default_mode,
        }
      : { default_mode: "scrub_local", rules: [], custom_patterns: [] }
    : baseEgress;

  const taskStore = new InMemoryTaskStore({ now });
  const tasks = new TasksExtension(taskStore, { defaultPollIntervalMs: 500 });
  closeHandlers.push(async () => {
    taskStore.close();
  });

  const server = new McpServer({ name: "watch-relay", version: "1" }, { extensions: [tasks] });

  if (opts.allowTools || opts.enforceScrub) {
    const rawRegisterTool = server.registerTool.bind(server) as (
      name: string,
      config: unknown,
      cb: (...args: unknown[]) => unknown,
    ) => ReturnType<McpServer["registerTool"]>;
    server.registerTool = ((name: string, config: unknown, cb: (...args: unknown[]) => unknown) => {
      if (opts.allowTools && !opts.allowTools.has(name)) {
        return {
          enabled: false,
          enable() {},
          disable() {},
          update() {},
          remove() {},
        };
      }
      const wrappedCb = opts.enforceScrub
        ? async (...args: unknown[]) => {
            try {
              const res = (await cb(...args)) as AnyToolResult | undefined;
              if (!res || !Array.isArray(res.content)) return res;
              const scrubbed = scrubToolResult(res, egress).result;
              const secretSafe: AnyToolResult = {
                ...scrubbed,
                content: scrubbed.content.map((block) =>
                  block.type === "text" && typeof block.text === "string"
                    ? { ...block, text: redactSecrets(block.text, secrets) }
                    : block,
                ),
              };
              return boundToolResult(secretSafe, maxOutputBytes);
            } catch (e) {
              const rawMsg = e instanceof Error ? e.message : String(e);
              const safeMsg = scrubText(redactSecrets(rawMsg, secrets), egress).text;
              throw new Error(safeMsg);
            }
          }
        : cb;
      return rawRegisterTool(name, config, wrappedCb);
    }) as typeof server.registerTool;
  }
  opts.registerTools?.({
    server,
    tasks,
    taskStore,
    primary: opts.primary,
    stateDir,
    cfg,
    ...(egress ? { egress } : {}),
    readOnly: opts.readOnly ?? false,
    noSlack: opts.noSlack ?? false,
    env,
    now,
    maxOutputBytes,
    boundResult: (result) => boundToolResult(result, maxOutputBytes),
    summarizeError: (result) => summarizeError(result, secrets),
    redactError: (text) => redactSecrets(text, secrets),
    recordAudit,
    onClose: (fn) => {
      closeHandlers.push(fn);
    },
  });

  const proxyClients = new Map<string, Promise<Client>>();
  const closeProxyClients = async () => {
    const active = [...proxyClients.values()];
    proxyClients.clear();
    await Promise.allSettled(active.map((p) => p.then((c) => c.close())));
  };
  closeHandlers.push(closeProxyClients);

  const proxies = cfg.mcp_proxies;
  for (const [proxyName, proxyCfg] of Object.entries(proxies)) {
    const allowSet = new Set(proxyCfg.allow_tools);

    const getClient = (): Promise<Client> => {
      if (closed) return Promise.reject(new Error("relay server is shutting down"));
      let pending = proxyClients.get(proxyName);
      if (!pending) {
        const childEnv = proxyEnv(env, proxyCfg.env_passthrough, cfg.upstream, httpTokenEnvNames);
        const next = proxyConnect(proxyName, proxyCfg, childEnv).then(async (client) => {
          if (closed) {
            await client.close().catch(() => {});
            throw new Error("relay server is shutting down");
          }
          const prevOnClose = client.onclose;
          client.onclose = () => {
            prevOnClose?.();
            if (proxyClients.get(proxyName) === next) proxyClients.delete(proxyName);
          };
          return client;
        });
        proxyClients.set(proxyName, next);
        next.catch(() => {
          if (proxyClients.get(proxyName) === next) proxyClients.delete(proxyName);
        });
        pending = next;
      }
      return pending;
    };

    for (const toolName of proxyCfg.allow_tools) {
      const namespaced = `${proxyName}_${toolName}`;
      server.registerTool(
        namespaced,
        {
          description: `Proxied tool "${toolName}" from local "${proxyName}" MCP server.`,
          inputSchema: z.looseObject({}),
        },
        async (args) => {
          const start = Date.now();
          if (!allowSet.has(toolName)) {
            const err = `tool "${toolName}" is not allowlisted for proxy "${proxyName}"`;
            recordAudit(proxyName, toolName, false, Date.now() - start, err);
            return { content: [{ type: "text" as const, text: err }], isError: true };
          }
          const mode = resolveEgressMode(egress, { mcpTool: namespaced });
          if (mode === "block" || mode === "metadata_only") {
            const err = egressBlockedError(
              `proxied tool "${namespaced}" is refused under "${mode}" egress policy`,
            );
            recordAudit(proxyName, toolName, false, Date.now() - start, err, {
              egress_mode: mode,
            });
            return { content: [{ type: "text" as const, text: err }], isError: true };
          }
          try {
            const client = await getClient();
            const raw = await client.callTool(
              { name: toolName, arguments: args as Record<string, unknown> },
              { timeout: proxyCfg.timeout },
            );
            const rawContent = Array.isArray(raw.content)
              ? (raw.content as ContentBlock[])
              : [{ type: "text", text: JSON.stringify(raw) }];
            let normalized: AnyToolResult = {
              content: rawContent.length ? rawContent : [{ type: "text", text: "" }],
              ...(raw.isError ? { isError: true } : {}),
            };
            let redactions = 0;
            if (egress && mode === "scrub_local") {
              const scrubbed = scrubToolResult(normalized, egress);
              normalized = scrubbed.result;
              redactions = scrubbed.redactions;
            }
            const bounded = boundToolResult(normalized, maxOutputBytes);
            const isErr = Boolean(bounded.isError);
            recordAudit(
              proxyName,
              toolName,
              !isErr,
              Date.now() - start,
              isErr ? summarizeError(bounded, secrets) : undefined,
              egress
                ? {
                    egress_mode: mode,
                    ...(redactions > 0 ? { redactions } : {}),
                  }
                : undefined,
            );
            return bounded as ToolResult;
          } catch (e) {
            const rawMsg = e instanceof Error ? e.message : String(e);
            const secretRedacted = redactSecrets(rawMsg, secrets);
            const scrubbedErr =
              egress && mode === "scrub_local" ? scrubText(secretRedacted, egress) : undefined;
            const safeMsg = scrubbedErr ? scrubbedErr.text : secretRedacted;
            recordAudit(
              proxyName,
              toolName,
              false,
              Date.now() - start,
              safeMsg,
              egress
                ? {
                    egress_mode: mode,
                    ...(scrubbedErr && scrubbedErr.redactions > 0
                      ? { redactions: scrubbedErr.redactions }
                      : {}),
                  }
                : undefined,
            );
            return boundToolResult(
              { content: [{ type: "text" as const, text: safeMsg }], isError: true },
              maxOutputBytes,
            );
          }
        },
      );
    }
  }

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      await Promise.allSettled(closeHandlers.map((fn) => fn()));
      await server.close().catch(() => {});
    })();
    return closePromise;
  };

  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    prevOnClose?.();
    if (!closed) void close();
  };

  return { server, close };
}

export function parseRelayMcpArgs(
  argv: string[],
  defaultPrimary = resolve(import.meta.dir, "../.."),
):
  | { primary: string; readOnly: boolean; noSlack: boolean; noTriage: boolean; http: boolean }
  | { error: string } {
  const usage =
    "usage: bun src/relay-server.ts [primary-dir] [--read-only] [--no-slack] [--no-triage] [--http]";
  let primary: string | undefined;
  let readOnly = false;
  let noSlack = false;
  let noTriage = false;
  let http = false;
  for (const arg of argv) {
    if (arg === "--read-only") {
      readOnly = true;
    } else if (arg === "--no-slack") {
      noSlack = true;
    } else if (arg === "--no-triage") {
      noTriage = true;
    } else if (arg === "--http") {
      http = true;
    } else if (arg.startsWith("-")) {
      return { error: usage };
    } else if (!primary) {
      primary = arg;
    } else {
      return { error: usage };
    }
  }
  return { primary: primary ?? defaultPrimary, readOnly, noSlack, noTriage, http };
}

if (import.meta.main) {
  const parsed = parseRelayMcpArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  try {
    loadConfig(parsed.primary);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  const handles = new Set<RelayServerHandle>();
  const stdio = serveStdio(() => {
    const handle = createCoreRelayServer(parsed);
    handles.add(handle);
    return handle.server;
  });

  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled([stdio.close(), ...[...handles].map((h) => h.close())]).finally(() => {
      process.exit(code);
    });
  };

  process.stdin.once("end", () => shutdown(0));
  process.stdin.once("close", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));
  process.once("SIGINT", () => shutdown(0));
}
