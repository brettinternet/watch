import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  Client,
  InMemoryTransport,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Config } from "./config";
import { createRelayServer } from "../relay-server";
import {
  appendAuditLog,
  boundText,
  DEFAULT_MAX_OUTPUT_BYTES,
  type McpAuditEntry,
  mcpAuditPath,
  parseRelayMcpArgs,
  proxyEnv,
} from "./relay-mcp";
import { sshWrapperCheck } from "../triage/doctor";

const BASE_CONFIG = {
  schema_version: 2 as const,
};

const FAKE_MCP_CHILD_SOURCE = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const spawnLog = flag("--spawn-log");
const failOnceFile = flag("--fail-once");
if (spawnLog) appendFileSync(spawnLog, String(process.pid) + "\\n");

if (failOnceFile && !existsSync(failOnceFile)) {
  writeFileSync(failOnceFile, "failed-once");
  console.error("transient startup failure");
  process.exit(1);
}

const server = new McpServer({ name: "fake-child", version: "1" });

server.registerTool(
  "status",
  { description: "Return pid, cwd, env keys, and echo args", inputSchema: z.looseObject({}) },
  (toolArgs) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          pid: process.pid,
          cwd: process.cwd(),
          env: process.env,
          args: toolArgs,
        }),
      },
    ],
  }),
);

server.registerTool(
  "big",
  { description: "Return a large payload", inputSchema: z.looseObject({}) },
  (toolArgs) => {
    const bytes = typeof toolArgs.bytes === "number" ? toolArgs.bytes : 32768;
    return { content: [{ type: "text", text: "A".repeat(bytes) }] };
  },
);

server.registerTool(
  "fail",
  { description: "Return an error echoing input", inputSchema: z.looseObject({}) },
  (toolArgs) => ({
    content: [{ type: "text", text: "child error: " + String(toolArgs.detail ?? "boom") }],
    isError: true,
  }),
);

server.registerTool(
  "forbidden",
  { description: "Not allowlisted", inputSchema: z.looseObject({}) },
  () => ({ content: [{ type: "text", text: "should never run" }] }),
);

process.stdin.once("end", () => process.exit(0));
process.stdin.once("close", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));

await server.connect(new StdioServerTransport());
`;

function writeFakeChild(dir: string): string {
  const scriptPath = join(dir, "fake-mcp-child.ts");
  writeFileSync(scriptPath, FAKE_MCP_CHILD_SOURCE);
  return scriptPath;
}

function seedPrimary(localYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-relay-mcp-test-"));
  mkdirSync(join(dir, ".state"), { recursive: true });
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(join(dir, "relay.local.yaml"), localYaml);
  return dir;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((c) => c.text ?? "").join("\n");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await Bun.sleep(40);
  }
  return !isPidAlive(pid);
}

test("mcp_proxies schema validates argv commands, exact allow_tools, collisions, and blocked env_passthrough", () => {
  const valid = Config.parse({
    ...BASE_CONFIG,
    mcp_proxies: {
      hum: { command: ["hum", "mcp"], allow_tools: ["status", "list"] },
      noon: { command: ["noon", "mcp"], allow_tools: ["list"], timeout: "10s" },
      bl: {
        command: ["mise", "exec", "backlog", "--", "bl", "mcp"],
        cwd: "~/dev/ops",
        allow_tools: ["show"],
        env_passthrough: ["BACKLOG_DIR"],
      },
    },
  });
  expect(valid.mcp_proxies.hum?.timeout).toBe(20_000);
  expect(valid.mcp_proxies.noon?.timeout).toBe(10_000);
  expect(valid.mcp_proxies.bl?.env_passthrough).toEqual(["BACKLOG_DIR"]);

  const badCases: unknown[] = [
    // Shell string command instead of argv
    { mcp_proxies: { hum: { command: "hum mcp", allow_tools: ["status"] } } },
    // Empty command array
    { mcp_proxies: { hum: { command: [], allow_tools: ["status"] } } },
    // Empty allow_tools
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: [] } } },
    // Missing allow_tools
    { mcp_proxies: { hum: { command: ["hum", "mcp"] } } },
    // Wildcards and non-exact tool names
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: ["*"] } } },
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: ["status*"] } } },
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: ["stat?s"] } } },
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: ["a,b"] } } },
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: ["a b"] } } },
    // Duplicate allow_tools
    { mcp_proxies: { hum: { command: ["hum", "mcp"], allow_tools: ["status", "status"] } } },
    // Cross-proxy namespaced collision (a_b + c === a + b_c)
    {
      mcp_proxies: {
        a_b: { command: ["a"], allow_tools: ["c"] },
        a: { command: ["b"], allow_tools: ["b_c"] },
      },
    },
    // Blocked secret env vars in env_passthrough
    {
      mcp_proxies: {
        hum: {
          command: ["hum", "mcp"],
          allow_tools: ["status"],
          env_passthrough: ["SLACK_ACME_XOXC_TOKEN"],
        },
      },
    },
    {
      upstream: { token_env: "CUSTOM_RELAY_SECRET" },
      mcp_proxies: {
        hum: {
          command: ["hum", "mcp"],
          allow_tools: ["status"],
          env_passthrough: ["CUSTOM_RELAY_SECRET"],
        },
      },
    },
  ];

  for (const bad of badCases) {
    expect(() => Config.parse({ ...BASE_CONFIG, ...(bad as object) })).toThrow();
  }
});

test("proxyEnv preserves safe base vars and passthrough while stripping all watch secrets", () => {
  const env = proxyEnv(
    {
      PATH: "/usr/bin",
      HOME: "/home/alice",
      USER: "alice",
      TMPDIR: "/tmp",
      XDG_CONFIG_HOME: "/home/alice/.config",
      LC_ALL: "en_US.UTF-8",
      HUM_RUNTIME_DIR: "/run/hum",
      NOON_STATE_DIR: "/var/noon",
      SAFE_CUSTOM: "ok",
      UNLISTED_VAR: "nope",
      SLACK_ACME_XOXC_TOKEN: "xoxc-secret",
      PUSHOVER_TOKEN: "push-secret",
      LINEAR_API_KEY: "lin-secret",
      JIRA_API_TOKEN: "jira-secret",
      GITHUB_TOKEN: "ghp-secret",
      WATCH_RELAY_TOKEN: "relay-secret",
      WATCH_HEARTBEAT_URL: "https://hc-ping.com/secret",
      CUSTOM_RELAY_TOK: "custom-secret",
    },
    ["SAFE_CUSTOM", "SLACK_ACME_XOXC_TOKEN", "WATCH_RELAY_TOKEN", "CUSTOM_RELAY_TOK"],
    {
      mode: "standalone",
      transport: "https",
      token_env: "CUSTOM_RELAY_TOK",
      timeout: 8000,
      passthrough_priority: "emergency",
      spool_max_events: 5000,
      min_priority: "low",
      triage_mode: "full",
    },
  );
  expect(env).toEqual({
    PATH: "/usr/bin",
    HOME: "/home/alice",
    USER: "alice",
    TMPDIR: "/tmp",
    XDG_CONFIG_HOME: "/home/alice/.config",
    LC_ALL: "en_US.UTF-8",
    HUM_RUNTIME_DIR: "/run/hum",
    NOON_STATE_DIR: "/var/noon",
    SAFE_CUSTOM: "ok",
  });
});

test("relay MCP composes watch + proxied tools with lazy spawn, allowlist, secret stripping, output bounding, audit log, and failure eviction", async () => {
  const dir = seedPrimary("");
  const script = writeFakeChild(dir);
  const humSpawnLog = join(dir, "hum-spawns.log");
  const noonSpawnLog = join(dir, "noon-spawns.log");
  const noonFailOnce = join(dir, "noon-fail-once");
  const workCwd = join(dir, "ops-cwd");
  mkdirSync(workCwd);

  writeFileSync(
    join(dir, "relay.local.yaml"),
    JSON.stringify({
      mcp_proxies: {
        hum: {
          command: [process.execPath, script, "--spawn-log", humSpawnLog],
          cwd: workCwd,
          allow_tools: ["status", "big", "fail"],
          env_passthrough: ["SAFE_EXTRA"],
          timeout: "10s",
        },
        noon: {
          command: [
            process.execPath,
            script,
            "--spawn-log",
            noonSpawnLog,
            "--fail-once",
            noonFailOnce,
          ],
          allow_tools: ["status"],
          timeout: "10s",
        },
      },
    }),
  );

  const now = Date.parse("2026-06-10T15:00:00Z");
  const handle = await createRelayServer({
    primary: dir,
    noSlack: true,
    now: () => now,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SAFE_EXTRA: "allowed-val",
      SLACK_ACME_XOXC_TOKEN: "xoxc-super-secret-token",
      PUSHOVER_TOKEN: "push-super-secret",
      LINEAR_API_KEY: "lin-super-secret",
      JIRA_API_TOKEN: "jira-super-secret",
      GITHUB_TOKEN: "ghp-super-secret",
      WATCH_RELAY_TOKEN: "relay-super-secret",
    },
  });

  const client = new Client({ name: "relay-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Composes watch tools + namespaced allowlisted proxy tools; excludes unallowlisted tools
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("status");
    expect(names).toContain("inbox_recent");
    expect(names).toContain("hum_status");
    expect(names).toContain("hum_big");
    expect(names).toContain("hum_fail");
    expect(names).toContain("noon_status");
    expect(names).not.toContain("hum_forbidden");
    expect(names).not.toContain("forbidden");

    // 2. Lazy spawn: neither child has spawned after tools/list or watch tool call
    const watchStatus = await client.callTool({ name: "status", arguments: {} });
    expect(watchStatus.isError).toBeFalsy();
    expect(existsSync(humSpawnLog)).toBe(false);
    expect(existsSync(noonSpawnLog)).toBe(false);

    // 3. Calling allowlisted tool spawns child once and strips secrets
    const first = await client.callTool({ name: "hum_status", arguments: { ping: "hello" } });
    expect(first.isError).toBeFalsy();
    const payload = JSON.parse(textOf(first)) as {
      pid: number;
      cwd: string;
      env: Record<string, string>;
      args: Record<string, unknown>;
    };
    expect(payload.args).toEqual({ ping: "hello" });
    expect(payload.env.SAFE_EXTRA).toBe("allowed-val");
    for (const secretKey of [
      "SLACK_ACME_XOXC_TOKEN",
      "PUSHOVER_TOKEN",
      "LINEAR_API_KEY",
      "JIRA_API_TOKEN",
      "GITHUB_TOKEN",
      "WATCH_RELAY_TOKEN",
    ]) {
      expect(payload.env[secretKey]).toBeUndefined();
    }

    // Reuses already-spawned child on second call
    const second = await client.callTool({ name: "hum_status", arguments: {} });
    expect(JSON.parse(textOf(second)).pid).toBe(payload.pid);
    expect(readFileSync(humSpawnLog, "utf8").trim().split("\n")).toHaveLength(1);

    // 4. Allowlist enforcement: unallowlisted tool is rejected with -32602 ProtocolError
    await expect(client.callTool({ name: "hum_forbidden", arguments: {} })).rejects.toThrow(
      /hum_forbidden/,
    );

    // 5. Output bounding: 32 KiB response is capped at <= 16 KiB with truncation notice
    const big = await client.callTool({ name: "hum_big", arguments: { bytes: 32_768 } });
    expect(big.isError).toBeFalsy();
    const bigText = textOf(big);
    expect(Buffer.byteLength(bigText, "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_OUTPUT_BYTES);
    expect(bigText).toContain("[truncated: output exceeded 16384 bytes");

    // 6. Failure eviction: noon fails on first spawn, retries cleanly on second call
    const noonFail = await client.callTool({ name: "noon_status", arguments: {} });
    expect(noonFail.isError).toBe(true);
    const noonOk = await client.callTool({ name: "noon_status", arguments: {} });
    expect(noonOk.isError).toBeFalsy();
    expect(readFileSync(noonSpawnLog, "utf8").trim().split("\n")).toHaveLength(2);

    // 7. Error audit redacts secret values
    const failRes = await client.callTool({
      name: "hum_fail",
      arguments: { detail: "leaked xoxc-super-secret-token and relay-super-secret" },
    });
    expect(failRes.isError).toBe(true);

    // Verify mode-0600 audit log entries and zero leaked secrets
    const auditFile = mcpAuditPath(join(dir, ".state"));
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const rawAudit = readFileSync(auditFile, "utf8");
    expect(rawAudit).not.toContain("xoxc-super-secret-token");
    expect(rawAudit).not.toContain("relay-super-secret");
    expect(rawAudit).toContain("[REDACTED]");

    const entries = rawAudit
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as McpAuditEntry);
    expect(entries.map((e) => `${e.server}:${e.tool}:${e.ok}`)).toEqual([
      "watch:status:true",
      "hum:status:true",
      "hum:status:true",
      "hum:big:true",
      "noon:status:false",
      "noon:status:true",
      "hum:fail:false",
    ]);
    for (const entry of entries) {
      expect(entry.at).toBe(new Date(now).toISOString());
      expect(entry.duration_ms).toBeGreaterThanOrEqual(0);
    }
  } finally {
    await Promise.all([client.close(), handle.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay-mcp stdio entrypoint emits strictly valid JSON-RPC on stdout and terminates spawned children on stdin EOF", async () => {
  const dir = seedPrimary("");
  const script = writeFakeChild(dir);
  const spawnLog = join(dir, "bl-spawns.log");

  writeFileSync(
    join(dir, "relay.local.yaml"),
    JSON.stringify({
      mcp_proxies: {
        bl: {
          command: [process.execPath, script, "--spawn-log", spawnLog],
          allow_tools: ["status"],
          timeout: "10s",
        },
      },
    }),
  );

  const relayScript = resolve(import.meta.dir, "../relay-server.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [relayScript, dir, "--no-slack"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WATCH_RELAY_TOKEN: "top-secret-relay-token",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-e2e-test", version: "1" });

  let childPid: number | undefined;
  try {
    await client.connect(transport, { timeout: 10_000 });
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("bl_status");
    expect(existsSync(spawnLog)).toBe(false);

    const res = await client.callTool({ name: "bl_status", arguments: {} });
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(textOf(res)) as { pid: number; env: Record<string, string> };
    childPid = parsed.pid;
    expect(parsed.env.WATCH_RELAY_TOKEN).toBeUndefined();
    expect(isPidAlive(childPid)).toBe(true);

    // Closing the client transport closes relay-mcp's stdin (EOF); relay-mcp must terminate its child.
    await client.close();
    expect(await waitForPidExit(childPid)).toBe(true);
  } finally {
    if (childPid && isPidAlive(childPid)) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("boundText handles multi-byte UTF-8 and appendAuditLog prunes expired entries when exceeding maxBytes", () => {
  const emoji = "🔥".repeat(100); // 400 UTF-8 bytes
  const bounded = boundText(emoji, 120);
  expect(bounded.truncated).toBe(true);
  expect(Buffer.byteLength(bounded.text, "utf8")).toBeLessThanOrEqual(120);
  expect(bounded.text).not.toContain("\uFFFD");

  const dir = mkdtempSync(join(tmpdir(), "watch-audit-prune-"));
  const file = join(dir, ".state", "mcp-audit.jsonl");
  const now = Date.parse("2026-06-10T15:00:00Z");
  try {
    appendAuditLog(
      file,
      {
        at: new Date(now - 40 * 86_400_000).toISOString(),
        server: "hum",
        tool: "status",
        ok: true,
        duration_ms: 5,
      },
      { now, maxBytes: 10_000 },
    );
    const pruned = appendAuditLog(
      file,
      {
        at: new Date(now).toISOString(),
        server: "watch",
        tool: "status",
        ok: true,
        duration_ms: 2,
      },
      { now, maxBytes: 50 },
    );
    expect(pruned).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).server).toBe("watch");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseRelayMcpArgs parses primary dir, --read-only, --no-slack, --no-triage, --http, and rejects unknown flags", () => {
  expect(parseRelayMcpArgs(["/tmp/watch", "--read-only", "--no-slack"])).toEqual({
    primary: "/tmp/watch",
    readOnly: true,
    noSlack: true,
    noTriage: false,
    http: false,
  });
  expect(parseRelayMcpArgs(["/tmp/watch", "--no-triage", "--http"])).toEqual({
    primary: "/tmp/watch",
    readOnly: false,
    noSlack: false,
    noTriage: true,
    http: true,
  });
  expect("error" in parseRelayMcpArgs(["--bogus"])).toBe(true);
});

test("relay standup_report honors mcp_tools block rules and scrubs results under egress", async () => {
  const report = {
    status: "ok" as const,
    title: "Standup: Tue, Jun 9",
    done: ["Merged api#1 Fix login for jane.doe@example.com"],
    now: [],
    failed: [],
  };
  const connect = async (local: object) => {
    const dir = seedPrimary(JSON.stringify(local));
    const handle = await createRelayServer({
      primary: dir,
      noSlack: true,
      env: {},
      fetchStandup: async () => report,
    });
    const client = new Client({ name: "relay-test", version: "1" });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([handle.server.connect(s), client.connect(c)]);
    return { dir, client, close: () => Promise.all([client.close(), handle.close()]) };
  };

  const scrubbed = await connect({ node: { egress: { default_mode: "scrub_local" } } });
  const blocked = await connect({
    node: { egress: { rules: [{ mcp_tools: ["standup_report"], mode: "block" }] } },
  });
  try {
    const names = (await scrubbed.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("standup_report");
    const ok = textOf(await scrubbed.client.callTool({ name: "standup_report", arguments: {} }));
    expect(ok).toContain("Merged api#1");
    expect(ok).not.toContain("jane.doe@example.com");

    const refused = await blocked.client.callTool({ name: "standup_report", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).not.toContain("Merged api#1");
  } finally {
    await scrubbed.close();
    await blocked.close();
    rmSync(scrubbed.dir, { recursive: true, force: true });
    rmSync(blocked.dir, { recursive: true, force: true });
  }
});

test("relay-mcp serves server/discover and stateless 2026-07-28 requests alongside legacy 2025-era clients", async () => {
  const dir = seedPrimary("");
  const relayScript = resolve(import.meta.dir, "../relay-server.ts");
  const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

  try {
    // 1. Modern 2026-07-28 over real stdio (server/discover + tools/call)
    const modernClient = new Client(
      { name: "relay-2026-test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const modernTransport = new StdioClientTransport({
      command: process.execPath,
      args: [relayScript, dir, "--no-slack"],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await modernClient.connect(modernTransport, { timeout: 10_000 });
      const discovered = modernClient.getDiscoverResult();
      expect(modernClient.getServerVersion()?.name).toBe("watch-relay");
      expect(discovered?.supportedVersions).toContain("2026-07-28");
      expect(discovered?.capabilities.extensions?.["io.modelcontextprotocol/tasks"]).toBeDefined();

      const res = await modernClient.callTool({ name: "status", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(textOf(res))).toHaveProperty("openFollowups");
    } finally {
      await modernClient.close().catch(() => {});
    }

    // 2. Stateless 2026-07-28 tools/call as the very first message (no prior discover/initialize)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = await createRelayServer({ primary: dir, noSlack: true, env: {} });
    const stdio = serveStdio(() => handle.server, { transport: serverTransport });
    try {
      const reply = new Promise<Record<string, unknown>>((resolveMsg) => {
        clientTransport.onmessage = (msg) => resolveMsg(msg as unknown as Record<string, unknown>);
      });
      await clientTransport.start();
      await clientTransport.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "status",
          arguments: {},
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "stateless-test", version: "1" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      });
      const response = await reply;
      expect(response.id).toBe(1);
      expect(response.error).toBeUndefined();
      const result = response.result as { content?: Array<{ type: string; text?: string }> };
      expect(JSON.parse(result.content?.[0]?.text ?? "{}")).toHaveProperty("openFollowups");
    } finally {
      await Promise.allSettled([clientTransport.close(), stdio.close(), handle.close()]);
    }

    // 3. Legacy 2025-era over real stdio (initialize handshake + tools/call)
    const legacyClient = new Client(
      { name: "relay-legacy-test", version: "1" },
      { versionNegotiation: { mode: "legacy" } },
    );
    const legacyTransport = new StdioClientTransport({
      command: process.execPath,
      args: [relayScript, dir, "--no-slack"],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await legacyClient.connect(legacyTransport, { timeout: 10_000 });
      expect(legacyClient.getServerVersion()?.name).toBe("watch-relay");
      const res = await legacyClient.callTool({ name: "status", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(textOf(res))).toHaveProperty("openFollowups");
    } finally {
      await legacyClient.close().catch(() => {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Drives raw newline-delimited JSON-RPC over stdio, matching what `../agent` sends today. */
async function runRawLegacyHandshake(
  relayScript: string,
  primary: string,
  protocolVersion: "2024-11-05" | "2025-03-26",
) {
  const proc = Bun.spawn([process.execPath, relayScript, primary, "--no-slack"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const pendingLines: string[] = [];

  const nextLine = async (): Promise<Record<string, unknown>> => {
    while (pendingLines.length === 0) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stdio closed before response (buf=${JSON.stringify(buf)})`);
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) pendingLines.push(line);
        nl = buf.indexOf("\n");
      }
    }
    return JSON.parse(pendingLines.shift()!) as Record<string, unknown>;
  };

  const send = (msg: Record<string, unknown>) => {
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "agent", version: "0.1.0" },
      },
    });
    const initResp = await nextLine();
    expect(initResp.jsonrpc).toBe("2.0");
    expect(initResp.id).toBe(1);
    expect(initResp.error).toBeUndefined();
    const initResult = initResp.result as {
      protocolVersion: string;
      capabilities?: { tools?: unknown };
      serverInfo?: { name?: string };
    };
    expect(initResult.protocolVersion).toBe(protocolVersion);
    expect(initResult.serverInfo?.name).toBe("watch-relay");
    expect(initResult.capabilities?.tools).toBeDefined();

    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listResp = await nextLine();
    expect(listResp.id).toBe(2);
    expect(listResp.error).toBeUndefined();
    const listedTools = (listResp.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(listedTools).toContain("status");

    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "status", arguments: {} },
    });
    const callResp = await nextLine();
    expect(callResp.id).toBe(3);
    expect(callResp.error).toBeUndefined();
    const callResult = callResp.result as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
    expect(callResult.isError).toBeFalsy();
    expect(JSON.parse(callResult.content?.[0]?.text ?? "{}")).toHaveProperty("openFollowups");

    proc.stdin.end();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
  } finally {
    reader.releaseLock();
    try {
      proc.stdin.end();
    } catch {
      // already closed
    }
    proc.kill();
    await proc.exited.catch(() => {});
  }
}

test("relay-mcp serves hand-written 2024-11-05 and 2025-03-26 legacy stdio handshakes", async () => {
  const dir = seedPrimary("");
  const relayScript = resolve(import.meta.dir, "../relay-server.ts");
  try {
    await runRawLegacyHandshake(relayScript, dir, "2024-11-05");
    await runRawLegacyHandshake(relayScript, dir, "2025-03-26");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay-server starts with only core and host-tools when triage tools are disabled", async () => {
  const dir = seedPrimary(
    JSON.stringify({
      standalone_triage: { enabled: false },
      host_tools: {
        tell: { enabled: true },
      },
    }),
  );
  const relayScript = resolve(import.meta.dir, "../relay-server.ts");
  const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

  try {
    const client = new Client({ name: "core-host-tools-test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [relayScript, dir],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await client.connect(transport, { timeout: 10_000 });
      const toolNames = (await client.listTools()).tools.map((t) => t.name);
      expect(toolNames).toContain("tell_notify");
      expect(toolNames).not.toContain("status");
      expect(toolNames).not.toContain("inbox");
      expect(toolNames).not.toContain("followups");
    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay-server still exposes collector and calendar tools on push nodes with standalone_triage disabled", async () => {
  const dir = seedPrimary(
    JSON.stringify({
      upstream: { mode: "push", inbox_url: "https://agent.example.com" },
      standalone_triage: { enabled: false },
      collectors: {
        slack: {
          acme: { url: "https://acme.slack.com" },
        },
      },
    }),
  );
  const relayScript = resolve(import.meta.dir, "../relay-server.ts");
  const baseEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    SLACK_ACME_XOXC_TOKEN: "xoxc-test-token",
    SLACK_ACME_XOXD_TOKEN: "xoxd-test-token",
  };

  try {
    const client = new Client({ name: "push-collectors-test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [relayScript, dir],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await client.connect(transport, { timeout: 10_000 });
      const toolNames = (await client.listTools()).tools.map((t) => t.name);
      expect(toolNames).toContain("status");
      expect(toolNames).toContain("inbox_recent");
      expect(toolNames).toContain("standup_report");
      expect(toolNames).toContain("calendar_agenda");
    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("documented hub SSH command in README.md starts the relay MCP over stdio", async () => {
  const repoRoot = resolve(import.meta.dir, "../..");
  const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
  const sshMatch = readme.match(/ssh[^\n]*-- home-server \\\n\s+'([^']+)'/);
  expect(sshMatch?.[1]).toBeTruthy();

  const remoteCmd = sshMatch![1]!;
  expect(remoteCmd).toContain("scripts/relay-mcp");
  expect(remoteCmd).not.toContain("src/relay-mcp.ts");

  const localCmd = remoteCmd.replace("~/dev/watch", JSON.stringify(repoRoot));
  const transport = new StdioClientTransport({
    command: "sh",
    args: ["-c", localCmd],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "readme-ssh-hub-test", version: "1" });
  try {
    await client.connect(transport, { timeout: 10_000 });
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("status");
    expect(names).toContain("inbox_recent");
  } finally {
    await client.close().catch(() => {});
  }
});

test("doctor sshWrapperCheck flags hub SSH forced-command wrappers pointing at missing entrypoints", () => {
  const home = mkdtempSync(join(tmpdir(), "watch-ssh-home-"));
  const checkout = join(home, "dev", "watch");
  const sshDir = join(home, ".ssh");
  const binDir = join(home, "bin");
  try {
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(checkout, "scripts", "relay-mcp"), "#!/bin/sh\n");

    // 1. No authorized_keys -> ok
    expect(sshWrapperCheck(checkout, { home }).status).toBe("ok");

    // 2. Stale inline command referencing removed src/relay-mcp.ts -> fail
    writeFileSync(
      join(sshDir, "authorized_keys"),
      `command="cd ~/dev/watch && mise exec bun -- bun src/relay-mcp.ts . --no-slack",restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest hub@test\n`,
    );
    const staleInline = sshWrapperCheck(checkout, { home });
    expect(staleInline.status).toBe("fail");
    expect(staleInline.detail).toContain("src/relay-mcp.ts");
    expect(staleInline.detail).toContain("./scripts/relay-mcp");

    // 3. External wrapper script referencing removed src/relay-mcp.ts -> fail naming wrapper
    const wrapperPath = join(binDir, "watch-relay-mcp");
    writeFileSync(
      wrapperPath,
      `#!/bin/sh\ncd "$HOME/dev/watch" || exit 1\nexec bun src/relay-mcp.ts . --no-slack\n`,
    );
    writeFileSync(
      join(sshDir, "authorized_keys"),
      [
        `command="/usr/local/bin/unrelated-backup",restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIother other@test`,
        `command="${wrapperPath}",restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest hub@test`,
      ].join("\n"),
    );
    const staleExternal = sshWrapperCheck(checkout, { home });
    expect(staleExternal.status).toBe("fail");
    expect(staleExternal.detail).toContain(wrapperPath);
    expect(staleExternal.detail).toContain("src/relay-mcp.ts");

    // 4. Updated wrapper calling stable scripts/relay-mcp -> ok
    writeFileSync(wrapperPath, `#!/bin/sh\nexec "$HOME/dev/watch/scripts/relay-mcp" --no-slack\n`);
    const valid = sshWrapperCheck(checkout, { home });
    expect(valid.status).toBe("ok");
    expect(valid.detail).toContain("1 hub SSH wrapper verified");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
