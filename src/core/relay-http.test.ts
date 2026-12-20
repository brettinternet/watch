import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { startHostRelayHttpServer } from "../relay-server";
import { type McpAuditEntry, mcpAuditPath } from "./audit";
import { isAllowedMcpHttpBind, isLoopbackBind, isTailscaleBind, parseConfig } from "./config";
import {
  authenticateBearerClient,
  createRelayHttpHandler,
  resolveAllowedHostnames,
  resolveAllowedOrigins,
  resolveHttpClients,
  startRelayHttpServer,
} from "./relay-http";
import { createCoreRelayServer } from "./relay-mcp";

const tmpDirs: string[] = [];

function seedPrimary(localObj: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-relay-http-"));
  tmpDirs.push(dir);
  writeFileSync(
    join(dir, "relay.yaml"),
    JSON.stringify({
      schema_version: 2,
      node: { egress_mode: "standard" },
      standalone_triage: { enabled: false },
    }),
  );
  writeFileSync(join(dir, "relay.local.yaml"), JSON.stringify(localObj));
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp_http bind validation allows only loopback and Tailscale addresses and config fails closed", () => {
  for (const ok of [
    "127.0.0.1",
    "127.0.0.2",
    "localhost",
    "::1",
    "[::1]",
    "100.64.0.1",
    "100.127.255.254",
    "fd7a:115c:a1e0::1",
    "[fd7a:115c:a1e0:ab12::1]",
  ]) {
    expect(isAllowedMcpHttpBind(ok)).toBe(true);
  }
  expect(isLoopbackBind("127.0.0.1")).toBe(true);
  expect(isTailscaleBind("100.64.1.10")).toBe(true);
  expect(isTailscaleBind("fd7a:115c:a1e0::1")).toBe(true);

  for (const bad of [
    "",
    "0.0.0.0",
    "::",
    "192.168.1.10",
    "10.0.0.1",
    "172.16.0.1",
    "100.63.255.255",
    "100.128.0.0",
    "8.8.8.8",
    "fe80::1",
    "fc00::1",
    "example.com",
    " 127.0.0.1",
  ]) {
    expect(isAllowedMcpHttpBind(bad)).toBe(false);
    expect(() =>
      parseConfig({
        schema_version: 2,
        mcp_http: {
          enabled: true,
          bind: bad,
          clients: { pi: { token_env: "WATCH_MCP_HTTP_PI_TOKEN", allow_tools: ["status"] } },
        },
      }),
    ).toThrow();
  }

  // Enabled with zero clients fails closed.
  expect(() =>
    parseConfig({
      schema_version: 2,
      mcp_http: { enabled: true, bind: "127.0.0.1", clients: {} },
    }),
  ).toThrow(/at least one client/);

  // Shared token_env across clients fails closed.
  expect(() =>
    parseConfig({
      schema_version: 2,
      mcp_http: {
        enabled: true,
        bind: "127.0.0.1",
        clients: {
          pi: { token_env: "WATCH_MCP_HTTP_SHARED_TOKEN", allow_tools: ["status"] },
          claude: { token_env: "WATCH_MCP_HTTP_SHARED_TOKEN", allow_tools: ["status"] },
        },
      },
    }),
  ).toThrow(/already used/);

  // Raw token field in YAML is rejected (strict schema).
  expect(() =>
    parseConfig({
      schema_version: 2,
      mcp_http: {
        enabled: true,
        bind: "127.0.0.1",
        clients: {
          pi: {
            token: "raw-secret",
            token_env: "WATCH_MCP_HTTP_PI_TOKEN",
            allow_tools: ["status"],
          },
        },
      },
    }),
  ).toThrow();

  // Wildcard tool names are rejected.
  expect(() =>
    parseConfig({
      schema_version: 2,
      mcp_http: {
        enabled: true,
        bind: "127.0.0.1",
        clients: {
          pi: { token_env: "WATCH_MCP_HTTP_PI_TOKEN", allow_tools: ["herdr_*"] },
        },
      },
    }),
  ).toThrow();

  // Client token_env cannot be passed through to proxied MCP children.
  expect(() =>
    parseConfig({
      schema_version: 2,
      mcp_proxies: {
        demo: {
          command: ["echo"],
          allow_tools: ["ping"],
          env_passthrough: ["CUSTOM_CLIENT_TOKEN"],
        },
      },
      mcp_http: {
        enabled: true,
        bind: "127.0.0.1",
        clients: {
          pi: { token_env: "CUSTOM_CLIENT_TOKEN", allow_tools: ["demo_ping"] },
        },
      },
    }),
  ).toThrow(/relay token env var/);

  // Tailscale bind origin/host allowlist defaults strictly to the Tailscale IP + explicit allowed_origins.
  const tsCfg = parseConfig({
    schema_version: 2,
    mcp_http: {
      enabled: true,
      bind: "100.64.1.10",
      allowed_origins: ["work-mac.tailnet.ts.net"],
      clients: { pi: { token_env: "WATCH_MCP_HTTP_PI_TOKEN", allow_tools: ["status"] } },
    },
  }).mcp_http!;
  expect(resolveAllowedOrigins(tsCfg)).toEqual(["100.64.1.10", "work-mac.tailnet.ts.net"]);
  expect(resolveAllowedHostnames(tsCfg)).toEqual(["100.64.1.10", "work-mac.tailnet.ts.net"]);
});

test("fail-closed auth, Origin, and Host validation on Streamable HTTP endpoint", async () => {
  const dir = seedPrimary();
  const httpCfg = parseConfig({
    schema_version: 2,
    mcp_http: {
      enabled: true,
      bind: "127.0.0.1",
      port: 0,
      path: "/mcp",
      allowed_origins: ["work-mac.tailnet.ts.net"],
      clients: {
        pi: { token_env: "WATCH_MCP_HTTP_PI_TOKEN", allow_tools: ["demo_ping"] },
        claude: { token_env: "WATCH_MCP_HTTP_CLAUDE_TOKEN", allow_tools: ["demo_ping"] },
      },
    },
  }).mcp_http!;

  // Zero tokens set in env -> fail-closed startup error.
  expect(() => resolveHttpClients(httpCfg, {})).toThrow(/fail-closed/);

  // Duplicate token values across clients -> fail-closed startup error.
  expect(() =>
    resolveHttpClients(httpCfg, {
      WATCH_MCP_HTTP_PI_TOKEN: "same-secret",
      WATCH_MCP_HTTP_CLAUDE_TOKEN: "same-secret",
    }),
  ).toThrow(/same bearer token/);

  // Programmatic non-loopback/non-tailscale bind bypass -> fail-closed error.
  expect(() =>
    createRelayHttpHandler({
      primary: dir,
      http: { ...httpCfg, bind: "0.0.0.0" },
      env: { WATCH_MCP_HTTP_PI_TOKEN: "pi-secret-token" },
      createServer: () => createCoreRelayServer({ primary: dir }),
    }),
  ).toThrow(/refusing to bind/);

  const env = {
    WATCH_MCP_HTTP_PI_TOKEN: "pi-secret-token-1234",
    WATCH_MCP_HTTP_CLAUDE_TOKEN: "claude-secret-token-5678",
  };
  const resolved = resolveHttpClients(httpCfg, env);
  expect(authenticateBearerClient("Bearer pi-secret-token-1234", resolved)?.name).toBe("pi");
  expect(authenticateBearerClient("Bearer wrong-token", resolved)).toBeUndefined();
  expect(authenticateBearerClient("Basic cGk6c2VjcmV0", resolved)).toBeUndefined();
  expect(authenticateBearerClient(undefined, resolved)).toBeUndefined();

  const srv = startRelayHttpServer({
    primary: dir,
    http: httpCfg,
    env,
    createServer: (client) =>
      createCoreRelayServer({
        primary: dir,
        env,
        client: client.name,
        allowTools: client.allowTools,
        enforceScrub: true,
        registerTools: (rctx) => {
          rctx.server.registerTool(
            "demo_ping",
            { description: "ping", inputSchema: z.object({}) },
            async () => ({ content: [{ type: "text", text: "pong" }] }),
          );
        },
      }),
  });

  try {
    const discoverBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: { _meta: { protocolVersion: "2026-07-28" } },
    });

    // Wrong path -> 404.
    const wrongPath = await fetch(`http://127.0.0.1:${srv.port}/wrong`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer pi-secret-token-1234",
      },
      body: discoverBody,
    });
    expect(wrongPath.status).toBe(404);

    // Missing Authorization -> 401 with WWW-Authenticate.
    const noAuth = await fetch(srv.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: discoverBody,
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");

    // Wrong Bearer token -> 401.
    const badAuth = await fetch(srv.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer invalid-token",
      },
      body: discoverBody,
    });
    expect(badAuth.status).toBe(401);

    // Invalid Origin -> 403 (even with valid bearer token).
    for (const badOrigin of ["https://evil.example", "null", ""]) {
      const res = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer pi-secret-token-1234",
          origin: badOrigin,
        },
        body: discoverBody,
      });
      expect(res.status).toBe(403);
    }

    // Invalid Host header (DNS rebinding) -> 403.
    const handler = createRelayHttpHandler({
      primary: dir,
      http: httpCfg,
      env,
      createServer: () => createCoreRelayServer({ primary: dir }),
    });
    const badHost = await handler.fetch(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          host: "evil.example:8787",
          "content-type": "application/json",
          authorization: "Bearer pi-secret-token-1234",
        },
        body: discoverBody,
      }),
    );
    expect(badHost.status).toBe(403);
    await handler.close();

    // Allowed Origin (localhost and configured Tailscale hostname) -> 200.
    for (const goodOrigin of ["http://localhost:3000", "https://work-mac.tailnet.ts.net"]) {
      const res = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer pi-secret-token-1234",
          origin: goodOrigin,
        },
        body: discoverBody,
      });
      expect(res.status).toBe(200);
    }
  } finally {
    await srv.close();
  }
});

test("per-client tool allowlists isolate agent, pi, and claude over MCP 2026-07-28 and legacy 2025, with mandatory egress scrubbing and mode-0600 audit", async () => {
  const dir = seedPrimary({
    node: { egress_mode: "standard" },
    host_tools: {
      herdr: { enabled: true },
      tell: { enabled: true },
    },
    mcp_http: {
      enabled: true,
      bind: "127.0.0.1",
      port: 0,
      path: "/mcp",
      clients: {
        agent: {
          token_env: "WATCH_MCP_HTTP_AGENT_TOKEN",
          read_only: false,
          allow_tools: ["herdr_snapshot", "herdr_read", "tell_notify"],
        },
        pi: {
          token_env: "WATCH_MCP_HTTP_PI_TOKEN",
          read_only: true,
          allow_tools: ["herdr_snapshot", "herdr_read"],
        },
        claude: {
          token_env: "WATCH_MCP_HTTP_CLAUDE_TOKEN",
          read_only: true,
          allow_tools: ["herdr_snapshot"],
        },
      },
    },
  });

  const env = {
    WATCH_MCP_HTTP_AGENT_TOKEN: "agent-secret-token-aaaa",
    WATCH_MCP_HTTP_PI_TOKEN: "pi-secret-token-bbbb",
    WATCH_MCP_HTTP_CLAUDE_TOKEN: "claude-secret-token-cccc",
    SLACK_ACME_XOXC: "xoxc-top-secret-slack-value",
  };

  const srv = await startHostRelayHttpServer({
    primary: dir,
    noSlack: true,
    noTriage: true,
    env,
    runHerdr: async (argv) => {
      if (argv.includes("snapshot")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: {
              snapshot: {
                workspaces: [
                  {
                    workspace_id: "w1",
                    label:
                      "Patient Jane SSN 123-45-6789 email jane.doe@clinic.example phone (555) 234-5678 MRN-987654 secret xoxc-top-secret-slack-value token pi-secret-token-bbbb",
                  },
                ],
                panes: [],
                agents: [],
              },
            },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "pane output ok", stderr: "" };
    },
    hostRunner: {
      exec: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" }),
    },
  });

  const connectClient = async (token: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(srv.url), {
      requestInit: {
        headers: {
          authorization: `Bearer ${token}`,
        },
      },
    });
    const client = new Client({ name: "relay-http-test", version: "1" });
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close();
        await transport.close();
      },
    };
  };

  try {
    const agent = await connectClient(env.WATCH_MCP_HTTP_AGENT_TOKEN);
    const pi = await connectClient(env.WATCH_MCP_HTTP_PI_TOKEN);
    const claude = await connectClient(env.WATCH_MCP_HTTP_CLAUDE_TOKEN);

    try {
      // 1. Per-client tools/list enforces least-privilege visibility.
      const agentTools = (await agent.client.listTools()).tools.map((t) => t.name).sort();
      const piTools = (await pi.client.listTools()).tools.map((t) => t.name).sort();
      const claudeTools = (await claude.client.listTools()).tools.map((t) => t.name).sort();

      expect(agentTools).toEqual(["herdr_read", "herdr_snapshot", "tell_notify"]);
      expect(piTools).toEqual(["herdr_read", "herdr_snapshot"]);
      expect(claudeTools).toEqual(["herdr_snapshot"]);

      // 2. Agent can call tell_notify; pi and claude are refused.
      const agentNotify = await agent.client.callTool({
        name: "tell_notify",
        arguments: { title: "Check", body: "All clear" },
      });
      expect(agentNotify.isError).toBeFalsy();

      await expect(
        pi.client.callTool({
          name: "tell_notify",
          arguments: { title: "Escalation", body: "Unauthorized" },
        }),
      ).rejects.toThrow();

      await expect(
        claude.client.callTool({
          name: "herdr_read",
          arguments: { pane: "%1" },
        }),
      ).rejects.toThrow();

      // 3. Responses pass through egress.ts PHI scrubbing AND secret redaction even under standard mode.
      const snap = await pi.client.callTool({ name: "herdr_snapshot", arguments: {} });
      const snapText = (snap.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      expect(snapText).not.toContain("123-45-6789");
      expect(snapText).not.toContain("jane.doe@clinic.example");
      expect(snapText).not.toContain("(555) 234-5678");
      expect(snapText).not.toContain("MRN-987654");
      expect(snapText).not.toContain("xoxc-top-secret-slack-value");
      expect(snapText).not.toContain("pi-secret-token-bbbb");
      expect(snapText).toContain("[REDACTED_SSN]");
      expect(snapText).toContain("[REDACTED_EMAIL]");
      expect(snapText).toContain("[REDACTED_PHONE]");
      expect(snapText).toContain("[REDACTED_ID]");
      expect(snapText).toContain("[REDACTED]");

      // 4. Legacy 2025-era stateless initialize also works for legacy clients.
      const legacyInit = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${env.WATCH_MCP_HTTP_CLAUDE_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "legacy-claude", version: "1" },
          },
        }),
      });
      expect(legacyInit.status).toBe(200);
      const legacyBody = await legacyInit.text();
      expect(legacyBody).toContain('"serverInfo"');
    } finally {
      await Promise.all([agent.close(), pi.close(), claude.close()]);
    }

    // 5. Mode-0600 .state/mcp-audit.jsonl records both allowed and denied tool calls with client identity and zero secrets.
    const auditFile = mcpAuditPath(join(dir, ".state"));
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const rawAudit = readFileSync(auditFile, "utf8");
    expect(rawAudit).not.toContain("agent-secret-token-aaaa");
    expect(rawAudit).not.toContain("pi-secret-token-bbbb");
    expect(rawAudit).not.toContain("claude-secret-token-cccc");
    expect(rawAudit).not.toContain("xoxc-top-secret-slack-value");

    const entries = rawAudit
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as McpAuditEntry);
    expect(entries.some((e) => e.client === "agent" && e.tool === "tell_notify" && e.ok)).toBe(
      true,
    );
    expect(entries.some((e) => e.client === "pi" && e.tool === "herdr_snapshot" && e.ok)).toBe(
      true,
    );
    expect(
      entries.some((e) => e.client === "pi" && e.tool === "tell_notify" && e.ok === false),
    ).toBe(true);
    expect(
      entries.some((e) => e.client === "claude" && e.tool === "herdr_read" && e.ok === false),
    ).toBe(true);
  } finally {
    await srv.close();
  }
});
