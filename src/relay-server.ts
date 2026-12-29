/**
 * Composition root for the unified host relay stdio MCP server (`task relay:mcp`).
 * Statically loads only the zero-LLM `core` MCP proxy gateway and `host-tools` (Herdr, macOS,
 * repos, Tell). Optional `triage` and `collectors` tools are dynamically imported when `--no-triage`
 * is unset and the node runs standalone triage, configures collectors, enables relay actions, or
 * enables follow-up sweeps.
 */
import { resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import "./host-tools/registry";
import { type Config, loadConfig } from "./core/config";
import { type RelayHttpServerHandle, startRelayHttpServer } from "./core/relay-http";
import {
  createCoreRelayServer,
  parseRelayMcpArgs,
  type ProxyConnector,
  type RelayServerHandle,
  type RelayToolRegistrationContext,
} from "./core/relay-mcp";
import { registerRelayHerdrTools } from "./host-tools/herdr";
import { registerMacosTools } from "./host-tools/macos";
import { registerRepoTools } from "./host-tools/repos";
import type { CommandRunner } from "./host-tools/runner";
import { registerStreaksTools } from "./host-tools/streaks";
import { registerTellTools } from "./host-tools/tell";
import type { RelayTriageOptions } from "./triage/relay-triage";

export type HostRelayServerOptions = {
  primary: string;
  readOnly?: boolean;
  noSlack?: boolean;
  noTriage?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => number;
  maxOutputBytes?: number;
  auditMaxBytes?: number;
  client?: string;
  allowTools?: ReadonlySet<string>;
  enforceScrub?: boolean;
  connectProxy?: ProxyConnector;
  hostRunner?: CommandRunner;
  platform?: NodeJS.Platform;
  registerExtraTools?: (ctx: RelayToolRegistrationContext) => void;
};

export type RelayServerOptions = Omit<HostRelayServerOptions, "registerExtraTools"> &
  RelayTriageOptions;

function hasConfiguredCollectors(cfg: Config): boolean {
  return Object.values(cfg.collectors).some(
    (instances) => Boolean(instances) && Object.keys(instances).length > 0,
  );
}

/** Whether the relay MCP server should load optional triage and collector tools. */
export function isTriageToolsEnabled(cfg: Config, noTriage?: boolean): boolean {
  if (noTriage) return false;
  if (cfg.standalone_triage.enabled !== false) return true;
  if (hasConfiguredCollectors(cfg)) return true;
  if (cfg.upstream.actions && cfg.upstream.actions.mode !== "disabled") return true;
  const followups = cfg.host_tools.followups as { enabled?: boolean } | undefined;
  if (followups?.enabled === true) return true;
  return false;
}

/**
 * Creates a core + host-tools relay MCP server without loading `src/triage/*` or
 * `src/collectors/*`. Callers that also want triage tools pass `registerExtraTools` or use
 * `createRelayServer`.
 */
export function createHostRelayServer(opts: HostRelayServerOptions): RelayServerHandle {
  return createCoreRelayServer({
    primary: opts.primary,
    ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    ...(opts.noSlack !== undefined ? { noSlack: opts.noSlack } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
    ...(opts.auditMaxBytes !== undefined ? { auditMaxBytes: opts.auditMaxBytes } : {}),
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.allowTools !== undefined ? { allowTools: opts.allowTools } : {}),
    ...(opts.enforceScrub !== undefined ? { enforceScrub: opts.enforceScrub } : {}),
    ...(opts.connectProxy !== undefined ? { connectProxy: opts.connectProxy } : {}),
    registerTools: (rctx) => {
      opts.registerExtraTools?.(rctx);

      registerRelayHerdrTools(rctx.server, {
        cfg: rctx.cfg,
        env: rctx.env,
        tasks: rctx.tasks,
        taskStore: rctx.taskStore,
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("herdr", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerMacosTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("macos", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerRepoTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("repos", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerStreaksTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("streaks", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerTellTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("tell", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });
    },
  });
}

/**
 * Creates the unified host relay MCP server composing host tools, allowlisted local MCP proxies,
 * and (when enabled) dynamically loaded `watch-mcp` and relay action tools.
 */
export async function createRelayServer(opts: RelayServerOptions): Promise<RelayServerHandle> {
  const cfg = loadConfig(opts.primary);
  const triageMod = isTriageToolsEnabled(cfg, opts.noTriage)
    ? await import("./triage/relay-triage")
    : undefined;
  return createHostRelayServer({
    ...opts,
    ...(triageMod
      ? {
          registerExtraTools: (rctx) => triageMod.registerRelayTriageTools(rctx, opts),
        }
      : {}),
  });
}

/**
 * Starts the scoped Streamable HTTP MCP server for the unified host relay, composing host tools,
 * allowlisted local MCP proxies, and (when enabled) dynamically loaded triage/collector tools.
 * Each authenticated client receives only its allowlisted tools with mandatory egress scrubbing.
 */
export async function startHostRelayHttpServer(
  opts: RelayServerOptions,
): Promise<RelayHttpServerHandle> {
  const initialCfg = loadConfig(opts.primary);
  const triageMod = isTriageToolsEnabled(initialCfg, opts.noTriage)
    ? await import("./triage/relay-triage")
    : undefined;
  const cfg = triageMod ? loadConfig(opts.primary) : initialCfg;
  if (!cfg.mcp_http?.enabled) {
    throw new Error(
      "mcp_http.enabled must be true in relay.local.yaml to start the HTTP MCP server",
    );
  }
  return startRelayHttpServer({
    primary: opts.primary,
    http: cfg.mcp_http,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.auditMaxBytes !== undefined ? { auditMaxBytes: opts.auditMaxBytes } : {}),
    createServer: (client) =>
      createHostRelayServer({
        ...opts,
        readOnly: Boolean(opts.readOnly || client.config.read_only),
        noSlack: Boolean(opts.noSlack || client.config.no_slack),
        client: client.name,
        allowTools: client.allowTools,
        enforceScrub: true,
        ...(triageMod
          ? {
              registerExtraTools: (rctx) => triageMod.registerRelayTriageTools(rctx, opts),
            }
          : {}),
      }),
  });
}

if (import.meta.main) {
  const parsed = parseRelayMcpArgs(process.argv.slice(2), resolve(import.meta.dir, ".."));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }

  if (parsed.http) {
    let httpHandle: RelayHttpServerHandle;
    try {
      httpHandle = await startHostRelayHttpServer(parsed);
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    console.error(
      `relay-http: listening on ${httpHandle.url} (clients: ${httpHandle.clients.join(", ")})`,
    );
    let shuttingDown = false;
    const shutdown = (code = 0) => {
      if (shuttingDown) return;
      shuttingDown = true;
      void httpHandle.close().finally(() => {
        process.exit(code);
      });
    };
    process.once("SIGTERM", () => shutdown(0));
    process.once("SIGINT", () => shutdown(0));
  } else {
    let initialCfg: Config;
    try {
      initialCfg = loadConfig(parsed.primary);
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }

    const triageMod = isTriageToolsEnabled(initialCfg, parsed.noTriage)
      ? await import("./triage/relay-triage")
      : undefined;
    if (triageMod) {
      try {
        // Re-validate collectors.* now that `collectors/registry` is registered.
        loadConfig(parsed.primary);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
    }

    const handles = new Set<RelayServerHandle>();
    const stdio = serveStdio(() => {
      const handle = createHostRelayServer({
        ...parsed,
        ...(triageMod
          ? {
              registerExtraTools: (rctx) => triageMod.registerRelayTriageTools(rctx, {}),
            }
          : {}),
      });
      handles.add(handle);
      return handle.server;
    });

    let shuttingDown = false;
    const shutdown = (code = 0) => {
      if (shuttingDown) return;
      shuttingDown = true;
      void Promise.allSettled([stdio.close(), ...[...handles].map((h) => h.close())]).finally(
        () => {
          process.exit(code);
        },
      );
    };

    process.stdin.once("end", () => shutdown(0));
    process.stdin.once("close", () => shutdown(0));
    process.once("SIGTERM", () => shutdown(0));
    process.once("SIGINT", () => shutdown(0));
  }
}
