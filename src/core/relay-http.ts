/**
 * Scoped Streamable HTTP MCP transport for the host relay (`BL-44`).
 * Serves MCP `2026-07-28` (stateless, `server/discover`) alongside stateless 2025-era fallback
 * over loopback or Tailscale addresses only, with fail-closed per-client Bearer authentication,
 * strict `Host` and `Origin` header validation, per-client tool allowlists, mandatory `egress.ts`
 * PHI/secret scrubbing, and mode-0600 `.state/mcp-audit.jsonl` logging.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { appendAuditLog, mcpAuditPath } from "./audit";
import {
  isAllowedMcpHttpBind,
  isLoopbackBind,
  type McpHttpClientConfig,
  type McpHttpConfig,
} from "./config";
import type { RelayServerHandle } from "./relay-mcp";

export type ResolvedHttpClient = {
  readonly name: string;
  readonly config: McpHttpClientConfig;
  readonly allowTools: ReadonlySet<string>;
  readonly tokenDigest: Buffer;
};

export type RelayHttpServerFactory = (client: ResolvedHttpClient) => RelayServerHandle;

export type RelayHttpHandlerOptions = {
  primary: string;
  http: McpHttpConfig;
  env?: Record<string, string | undefined>;
  now?: () => number;
  auditMaxBytes?: number;
  createServer: RelayHttpServerFactory;
  onerror?: (error: Error) => void;
};

export type RelayHttpHandler = {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
  clients: readonly string[];
  allowedOrigins: readonly string[];
  allowedHostnames: readonly string[];
};

export type RelayHttpServerHandle = {
  url: string;
  bind: string;
  port: number;
  path: string;
  clients: readonly string[];
  close: () => Promise<void>;
};

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

function normalizeBindHostname(bind: string): string {
  const trimmed = bind.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) return `[${trimmed}]`;
  return trimmed;
}

function normalizeBindForBun(bind: string): string {
  const trimmed = bind.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
  return trimmed;
}

/** Computes the strict `Origin` hostname allowlist for `cfg`. */
export function resolveAllowedOrigins(cfg: McpHttpConfig): string[] {
  const set = new Set<string>();
  if (isLoopbackBind(cfg.bind)) {
    for (const h of localhostAllowedOrigins()) set.add(h);
    set.add(normalizeBindHostname(cfg.bind));
  } else {
    set.add(normalizeBindHostname(cfg.bind));
  }
  for (const origin of cfg.allowed_origins) set.add(origin);
  return [...set];
}

/** Computes the strict `Host` header allowlist for DNS-rebinding protection. */
export function resolveAllowedHostnames(cfg: McpHttpConfig): string[] {
  const set = new Set<string>();
  if (isLoopbackBind(cfg.bind)) {
    for (const h of localhostAllowedHostnames()) set.add(h);
    set.add(normalizeBindHostname(cfg.bind));
  } else {
    set.add(normalizeBindHostname(cfg.bind));
  }
  for (const origin of cfg.allowed_origins) set.add(origin);
  return [...set];
}

/**
 * Resolves configured HTTP MCP clients against `env` using SHA-256 token digests.
 * Fails closed if zero usable tokens are present or if two clients share the same token value.
 */
export function resolveHttpClients(
  cfg: McpHttpConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedHttpClient[] {
  const resolved: ResolvedHttpClient[] = [];
  const seenDigests = new Map<string, string>();

  for (const [name, clientCfg] of Object.entries(cfg.clients)) {
    const raw = env[clientCfg.token_env]?.trim();
    if (!raw) continue;
    const digest = sha256(raw);
    const hex = digest.toString("hex");
    const prev = seenDigests.get(hex);
    if (prev) {
      throw new Error(
        `mcp_http: clients "${prev}" and "${name}" resolve to the same bearer token; each client must have a distinct token`,
      );
    }
    seenDigests.set(hex, name);
    resolved.push({
      name,
      config: clientCfg,
      allowTools: new Set(clientCfg.allow_tools),
      tokenDigest: digest,
    });
  }

  if (resolved.length === 0) {
    const envNames = Object.values(cfg.clients).map((c) => c.token_env);
    throw new Error(
      `mcp_http: fail-closed startup refused — no client bearer tokens are set in env (${envNames.join(", ") || "no clients configured"})`,
    );
  }
  return resolved;
}

/**
 * Constant-time Bearer token authentication against resolved clients.
 * Evaluates every configured client digest without early return.
 */
export function authenticateBearerClient(
  authorizationHeader: string | null | undefined,
  clients: readonly ResolvedHttpClient[],
): ResolvedHttpClient | undefined {
  if (!authorizationHeader) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) return undefined;
  const presented = sha256(match[1]);
  let matched: ResolvedHttpClient | undefined;
  for (const client of clients) {
    if (timingSafeEqual(presented, client.tokenDigest)) {
      matched = client;
    }
  }
  return matched;
}

function jsonError(
  status: number,
  error: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function extractDeniedToolCall(body: unknown, client: ResolvedHttpClient): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const rec = body as Record<string, unknown>;
  if (rec.method !== "tools/call") return undefined;
  const params = rec.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const name = (params as Record<string, unknown>).name;
  if (typeof name !== "string" || !name) return undefined;
  return client.allowTools.has(name) ? undefined : name;
}

/**
 * Creates a web-standard Streamable HTTP MCP handler (`{ fetch, close }`) enforcing:
 * - loopback/Tailscale-only bind validation
 * - exact endpoint path matching
 * - strict `Host` and `Origin` validation
 * - fail-closed per-client Bearer authentication
 * - per-client `allow_tools` scoping and mode-0600 audit logging
 */
export function createRelayHttpHandler(opts: RelayHttpHandlerOptions): RelayHttpHandler {
  if (!isAllowedMcpHttpBind(opts.http.bind)) {
    throw new Error(
      `mcp_http: refusing to bind "${opts.http.bind}" (must be loopback or Tailscale address)`,
    );
  }

  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const auditFile = mcpAuditPath(join(opts.primary, ".state"));
  const resolvedClients = resolveHttpClients(opts.http, env);
  const clientsByName = new Map(resolvedClients.map((c) => [c.name, c]));
  const allowedOrigins = resolveAllowedOrigins(opts.http);
  const allowedHostnames = resolveAllowedHostnames(opts.http);
  const endpointPath = opts.http.path;

  const activeHandles = new Set<RelayServerHandle>();

  const mcpHandler = createMcpHandler(
    (ctx) => {
      const clientId = ctx.authInfo?.clientId;
      const client = clientId ? clientsByName.get(clientId) : undefined;
      if (!client) {
        throw new Error("mcp_http: missing authenticated client context");
      }
      const handle = opts.createServer(client);
      activeHandles.add(handle);
      const origClose = handle.close;
      handle.close = async () => {
        activeHandles.delete(handle);
        await origClose();
      };
      const prevOnClose = handle.server.server.onclose;
      handle.server.server.onclose = () => {
        activeHandles.delete(handle);
        prevOnClose?.();
      };
      return handle.server;
    },
    {
      legacy: "stateless",
      ...(opts.onerror ? { onerror: opts.onerror } : {}),
    },
  );

  const fetch = async (request: Request): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return jsonError(400, "invalid_request", "malformed request URL");
    }

    if (url.pathname !== endpointPath) {
      return jsonError(404, "not_found", `endpoint is served at ${endpointPath}`);
    }

    const hostRejected = hostHeaderValidationResponse(request, allowedHostnames);
    if (hostRejected) return hostRejected;

    const originHeader = request.headers.get("origin");
    if (originHeader !== null) {
      if (originHeader.trim() === "") {
        return jsonError(403, "invalid_origin", "empty Origin header is not allowed");
      }
      const originRejected = originValidationResponse(request, allowedOrigins);
      if (originRejected) return originRejected;
    }

    const client = authenticateBearerClient(request.headers.get("authorization"), resolvedClients);
    if (!client) {
      return jsonError(401, "unauthorized", "missing or invalid bearer token", {
        "www-authenticate": 'Bearer realm="watch-relay"',
      });
    }

    // Best-effort audit of unauthorized `tools/call` attempts before MCP rejects the unregistered tool.
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (
      request.method === "POST" &&
      request.headers.get("content-type")?.toLowerCase().includes("application/json") &&
      (!Number.isFinite(contentLength) || contentLength <= 1024 * 1024)
    ) {
      try {
        const body: unknown = await request.clone().json();
        const deniedTool = extractDeniedToolCall(body, client);
        if (deniedTool) {
          appendAuditLog(
            auditFile,
            {
              at: new Date(now()).toISOString(),
              client: client.name,
              server: "relay-http",
              tool: deniedTool,
              ok: false,
              duration_ms: 0,
              error: `tool "${deniedTool}" is not allowed for client "${client.name}"`,
            },
            {
              now: now(),
              ...(opts.auditMaxBytes !== undefined ? { maxBytes: opts.auditMaxBytes } : {}),
            },
          );
        }
      } catch {
        // Malformed JSON is handled by the MCP transport validation ladder.
      }
    }

    return mcpHandler.fetch(request, {
      authInfo: {
        token: "",
        clientId: client.name,
        scopes: [...client.allowTools],
      },
    });
  };

  const close = async (): Promise<void> => {
    await mcpHandler.close();
    const remaining = [...activeHandles];
    activeHandles.clear();
    await Promise.allSettled(remaining.map((h) => h.close()));
  };

  return {
    fetch,
    close,
    clients: resolvedClients.map((c) => c.name),
    allowedOrigins,
    allowedHostnames,
  };
}

/**
 * Starts the Bun HTTP server bound strictly to `http.bind` (loopback or Tailscale IP only).
 */
export function startRelayHttpServer(opts: RelayHttpHandlerOptions): RelayHttpServerHandle {
  const handler = createRelayHttpHandler(opts);
  const hostname = normalizeBindForBun(opts.http.bind);
  const server = Bun.serve({
    hostname,
    port: opts.http.port,
    fetch: handler.fetch,
  });
  const boundPort = server.port ?? opts.http.port;
  const hostForUrl = hostname.includes(":") ? `[${hostname}]` : hostname;
  const url = `http://${hostForUrl}:${boundPort}${opts.http.path}`;

  let closed = false;
  return {
    url,
    bind: hostname,
    port: boundPort,
    path: opts.http.path,
    clients: handler.clients,
    close: async () => {
      if (closed) return;
      closed = true;
      await server.stop(true);
      await handler.close();
    },
  };
}
