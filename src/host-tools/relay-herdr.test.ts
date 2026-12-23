import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Config } from "../core/config";
import { assertValidBranchName, herdrEnv } from "./herdr";
import { mockHerdrCore } from "./herdr-core-mock";
import { createRelayServer } from "../relay-server";

const BASE_CONFIG = {
  schema_version: 2 as const,
};

/**
 * Harness: temp primary + allowed root served by a herdr-core mock on a real Unix socket. The
 * mock also lists another machine's `work-mac/t7`, which must never be reachable.
 */
async function harness(herdrCfg: (root: string) => object, extra: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "watch-relay-herdr-test-"));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-relay-herdr-root-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "watch-relay-herdr-out-")));
  const sockDir = mkdtempSync(join(tmpdir(), "hc-"));
  const sock = join(sockDir, "core.sock");
  mkdirSync(join(dir, ".state"), { recursive: true });
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(
    join(dir, "relay.local.yaml"),
    JSON.stringify({
      ...(Object.keys(extra).length ? { node: extra } : {}),
      host_tools: { herdr: { enabled: true, socket: sock, ...herdrCfg(root) } },
    }),
  );
  const link = join(root, "escape");
  symlinkSync(outside, link);
  const agent = (address: string, name: string, state: string, cwd = root) => ({
    address,
    name,
    argv: ["claude"],
    cwd,
    status: { state },
    status_ms: 1,
  });
  const core = await mockHerdrCore(sock, [
    { ...agent("t1", "idle-one", "idle"), text: "mail jane.doe@example.com\n" },
    agent("t2", "stuck", "blocked"),
    agent("t3", "private", "idle", outside),
    agent("t4", "linked", "idle", link),
    { ...agent("t5", "moved", "idle"), foreground: { cwd: outside } },
    agent("work-mac/t7", "remote", "idle"),
  ]);
  const handle = await createRelayServer({
    primary: dir,
    noSlack: true,
    env: { PATH: "/bin:/usr/bin" },
  });
  const client = new Client({ name: "herdr-test", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([handle.server.connect(s), client.connect(c)]);
  return {
    dir,
    root,
    outside,
    link,
    core,
    tool: async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text?: string }[]).map((b) => b.text ?? "").join("\n");
      return { error: Boolean(res.isError), text };
    },
    tools: async () => (await client.listTools()).tools.map((x) => x.name),
    close: async () => {
      await Promise.all([client.close(), handle.close()]);
      core.close();
      for (const p of [dir, root, outside, sockDir]) rmSync(p, { recursive: true, force: true });
    },
  };
}

test("host_tools.herdr config defaults are fail-closed and validated", () => {
  const cfg = Config.parse({ ...BASE_CONFIG, host_tools: { herdr: {} } });
  expect(cfg.host_tools.herdr).toEqual({
    enabled: false,
    session: "default",
    allowed_roots: [],
    allowed_kinds: ["pi", "claude", "codex"],
    default_kind: "pi",
    default_worktree: true,
    ignore_focused: true,
    allow_mutations: false,
  });
  expect(() =>
    Config.parse({ ...BASE_CONFIG, host_tools: { herdr: { session: "--machine" } } }),
  ).toThrow();
  expect(() =>
    Config.parse({
      ...BASE_CONFIG,
      host_tools: { herdr: { allowed_kinds: ["pi"], default_kind: "codex" } },
    }),
  ).toThrow();
});

test("herdrEnv strips HERDR_*, relay token, and watch credentials", () => {
  const env = herdrEnv({
    PATH: "/bin",
    HERDR_PANE_ID: "w1:p1",
    HERDR_SOCKET_PATH: "/tmp/x",
    WATCH_RELAY_TOKEN: "t",
    SLACK_ACME_TOKEN: "s",
    GITHUB_TOKEN: "g",
    HC_TERMINAL_ID: "t1",
    HC_SOCKET: "/tmp/y",
  });
  expect(env).toEqual({ PATH: "/bin" });
});

test("branch names reject traversal", () => {
  expect(() => assertValidBranchName("a/../b")).toThrow();
  expect(assertValidBranchName("agent/work-a")).toBe("agent/work-a");
});

test("read-only by default: mutating tools are hidden and remote terminals are dropped", async () => {
  const h = await harness((root) => ({ allowed_roots: [root] }));
  try {
    expect((await h.tools()).filter((x) => x.startsWith("herdr_")).sort()).toEqual([
      "herdr_read",
      "herdr_snapshot",
    ]);
    const res = await h.tool("herdr_snapshot", {});
    expect(res.error).toBe(false);
    const snap = JSON.parse(res.text);
    const ids = ["t1", "t2", "t3", "t4", "t5"];
    expect(snap.panes.map((p: { pane_id: string }) => p.pane_id)).toEqual(ids);
    expect(snap.agents.map((a: { pane_id: string }) => a.pane_id)).toEqual(ids);
    expect(res.text).not.toContain("work-mac");
  } finally {
    await h.close();
  }
});

test("herdr_read confines to allowed_roots by realpath (incl. symlink escape) and bounds lines", async () => {
  const h = await harness((root) => ({ allowed_roots: [root] }));
  try {
    expect((await h.tool("herdr_read", { pane_id: "t2" })).text).toContain("output of t2");
    // Outside cwd, symlinked cwd, and a foreground process that moved outside.
    for (const pane_id of ["t3", "t4", "t5"]) {
      const denied = await h.tool("herdr_read", { pane_id });
      expect(denied.error).toBe(true);
      expect(denied.text).toContain("outside relay.herdr.allowed_roots");
    }
    expect((await h.tool("herdr_read", { pane_id: "t1", lines: 251 })).error).toBe(true);
    for (const pane_id of ["work-mac/t7", "--remote"]) {
      expect((await h.tool("herdr_read", { pane_id })).error).toBe(true);
    }
    expect(h.core.calls("terminal.read").map((p) => p.terminal)).toEqual(["t2"]);
  } finally {
    await h.close();
  }
});

test("herdr_read fails closed under active egress without allowed_roots, and scrubs with them", async () => {
  const egress = { egress: { default_mode: "scrub_local" } };
  const closed = await harness(() => ({}), egress);
  const open = await harness((root) => ({ allowed_roots: [root] }), egress);
  try {
    expect((await closed.tool("herdr_read", { pane_id: "t1" })).error).toBe(true);
    expect(closed.core.calls("terminal.read")).toEqual([]);

    const ok = await open.tool("herdr_read", { pane_id: "t1" });
    expect(ok.error).toBe(false);
    expect(ok.text).not.toContain("jane.doe@example.com");
    const audit = readFileSync(join(open.dir, ".state", "mcp-audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const entry = audit.find((e) => e.tool === "herdr_read");
    expect(entry).toMatchObject({ server: "herdr", ok: true, egress_mode: "scrub_local" });
    expect(entry.redactions).toBeGreaterThan(0);
  } finally {
    await closed.close();
    await open.close();
  }
});

test("herdr egress block and metadata_only refuse before contacting herdr-core", async () => {
  for (const mode of ["block", "metadata_only"]) {
    const h = await harness((root) => ({ allowed_roots: [root] }), {
      egress: { rules: [{ mcp_tools: ["herdr_*"], mode }] },
    });
    try {
      const res = await h.tool("herdr_snapshot", {});
      expect(res.error).toBe(true);
      expect(res.text).toContain("egress_blocked");
      expect(h.core.requests).toEqual([]);
    } finally {
      await h.close();
    }
  }
});

test("allow_mutations exposes mutating tools; they honor roots, kinds, locality, and agent state", async () => {
  const h = await harness((root) => ({
    allowed_roots: [root],
    allow_mutations: true,
    allowed_kinds: ["pi", "codex"],
  }));
  try {
    expect((await h.tools()).filter((x) => x.startsWith("herdr_")).sort()).toEqual([
      "herdr_agent_prompt",
      "herdr_agent_start",
      "herdr_open",
      "herdr_pane_close",
      "herdr_read",
      "herdr_snapshot",
      "herdr_unblock",
    ]);
    for (const [tool, args] of [
      ["herdr_open", { cwd: h.outside }],
      ["herdr_open", { cwd: h.link }],
      ["herdr_agent_start", { name: "work-b", cwd: h.root, kind: "claude" }],
      ["herdr_pane_close", { pane_id: "work-mac/t7" }],
      ["herdr_pane_close", { name: "remote" }],
      ["herdr_pane_close", { pane_id: "t3" }],
      ["herdr_pane_close", { pane_id: "t4" }],
      ["herdr_agent_prompt", { name: "remote", prompt: "hi" }],
      ["herdr_agent_prompt", { pane_id: "t2", prompt: "yes" }],
      ["herdr_agent_prompt", { pane_id: "t3", prompt: "hi" }],
    ] as const) {
      expect((await h.tool(tool, args)).error).toBe(true);
    }
    expect(h.core.calls("terminal.run")).toEqual([]);
    expect(h.core.calls("terminal.send")).toEqual([]);
    expect(h.core.calls("terminal.kill")).toEqual([]);
    expect(JSON.stringify(h.core.requests)).not.toContain("work-mac");

    expect((await h.tool("herdr_agent_prompt", { name: "idle-one", prompt: "go" })).error).toBe(
      false,
    );
    expect((await h.tool("herdr_pane_close", { name: "idle-one" })).error).toBe(false);
    expect((await h.tool("herdr_pane_close", { pane_id: "t2" })).error).toBe(false);
    expect(h.core.calls("terminal.send")).toEqual([{ terminal: "t1", text: "go" }]);
    expect(h.core.calls("terminal.kill")).toEqual([{ terminal: "t1" }, { terminal: "t2" }]);
    expect(h.core.calls("terminal.rm")).toEqual([{ terminal: "t1" }, { terminal: "t2" }]);
  } finally {
    await h.close();
  }
});

test("mutations refuse when allowed_roots is empty", async () => {
  const h = await harness(() => ({ allow_mutations: true }));
  try {
    const res = await h.tool("herdr_open", { cwd: h.root });
    expect(res.error).toBe(true);
    expect(res.text).toContain("allowed_roots");
    expect(h.core.requests).toEqual([]);
  } finally {
    await h.close();
  }
});

test("long-running Herdr tools return task handles to Tasks-capable 2026-07-28 clients and stay synchronous for others", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-herdr-tasks-"));
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  const sockDir = mkdtempSync(join(tmpdir(), "hc-"));
  const sock = join(sockDir, "core.sock");
  writeFileSync(
    join(dir, "relay.yaml"),
    JSON.stringify({
      schema_version: 2,
      host_tools: {
        herdr: {
          enabled: true,
          socket: sock,
          allowed_roots: [root],
          allow_mutations: true,
        },
      },
    }),
  );
  const core = await mockHerdrCore(sock, [
    {
      address: "t2",
      name: "existing",
      argv: ["pi"],
      cwd: realpathSync(root),
      status: { state: "idle" },
    },
  ]);

  try {
    // 1. 2026-07-28 client with TasksClientExtension receives task handles for long-running tools
    {
      const handle = await createRelayServer({ primary: dir, noSlack: true, env: {} });
      const [c, s] = InMemoryTransport.createLinkedPair();
      const stdio = serveStdio(() => handle.server, { transport: s });
      const tasksClient = new TasksClientExtension();
      const client = new Client(
        { name: "herdr-tasks-client", version: "1" },
        {
          versionNegotiation: { mode: { pin: "2026-07-28" } },
          extensions: [tasksClient],
        },
      );
      try {
        await client.connect(c);
        expect(
          client.getDiscoverResult()?.capabilities.extensions?.["io.modelcontextprotocol/tasks"],
        ).toBeDefined();

        // herdr_agent_start returns a task handle and settles completed
        const startOutcome = await tasksClient.callTool({
          name: "herdr_agent_start",
          arguments: { name: "worker", cwd: root, worktree: false, prompt: "run checks" },
        });
        expect(startOutcome.kind).toBe("task");
        if (startOutcome.kind !== "task") throw new Error("expected task outcome");
        const startDone = await tasksClient.waitFor(startOutcome.task.taskId, {
          pollIntervalMs: 10,
        });
        expect(startDone.status).toBe("completed");
        if (startDone.status !== "completed") throw new Error("expected completed task");
        expect(startDone.result.isError).toBeFalsy();
        const startBlocks = startDone.result.content as Array<{ type: string; text?: string }>;
        const startText = startBlocks[0]?.type === "text" ? (startBlocks[0].text ?? "") : "";
        expect(JSON.parse(startText)).toMatchObject({
          name: "worker",
          kind: "pi",
          pane_id: "t11",
          worktree: false,
          prompted: true,
        });

        // herdr_open returns a task handle and settles completed
        const openOutcome = await tasksClient.callTool({
          name: "herdr_open",
          arguments: { cwd: root },
        });
        expect(openOutcome.kind).toBe("task");
        if (openOutcome.kind !== "task") throw new Error("expected task outcome");
        const openDone = await tasksClient.waitFor(openOutcome.task.taskId, { pollIntervalMs: 10 });
        expect(openDone.status).toBe("completed");

        // herdr_agent_prompt returns a task handle and settles completed
        const promptOutcome = await tasksClient.callTool({
          name: "herdr_agent_prompt",
          arguments: { name: "existing", prompt: "status?" },
        });
        expect(promptOutcome.kind).toBe("task");
        if (promptOutcome.kind !== "task") throw new Error("expected task outcome");
        const promptDone = await tasksClient.waitFor(promptOutcome.task.taskId, {
          pollIntervalMs: 10,
        });
        expect(promptDone.status).toBe("completed");

        // Fast read-only herdr_snapshot stays synchronous
        const snapOutcome = await tasksClient.callTool({
          name: "herdr_snapshot",
          arguments: {},
        });
        expect(snapOutcome.kind).toBe("result");
      } finally {
        await Promise.allSettled([client.close(), stdio.close(), handle.close()]);
      }
    }

    // 2. 2026-07-28 client WITHOUT Tasks extension gets synchronous result
    {
      const handle = await createRelayServer({ primary: dir, noSlack: true, env: {} });
      const [c, s] = InMemoryTransport.createLinkedPair();
      const stdio = serveStdio(() => handle.server, { transport: s });
      const client = new Client(
        { name: "herdr-no-tasks-client", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      try {
        await client.connect(c);
        const res = await client.callTool({
          name: "herdr_agent_start",
          arguments: { name: "worker", cwd: root, worktree: false },
        });
        expect(res.isError).toBeFalsy();
        const text =
          Array.isArray(res.content) && res.content[0]?.type === "text" ? res.content[0].text : "";
        expect(JSON.parse(text)).toMatchObject({ name: "worker", kind: "pi" });
      } finally {
        await Promise.allSettled([client.close(), stdio.close(), handle.close()]);
      }
    }

    // 3. Legacy 2025-era client gets synchronous result
    {
      const handle = await createRelayServer({ primary: dir, noSlack: true, env: {} });
      const [c, s] = InMemoryTransport.createLinkedPair();
      const stdio = serveStdio(() => handle.server, { transport: s });
      const client = new Client(
        { name: "herdr-legacy-client", version: "1" },
        { versionNegotiation: { mode: "legacy" } },
      );
      try {
        await client.connect(c);
        const res = await client.callTool({
          name: "herdr_agent_start",
          arguments: { name: "worker", cwd: root, worktree: false },
        });
        expect(res.isError).toBeFalsy();
        const text =
          Array.isArray(res.content) && res.content[0]?.type === "text" ? res.content[0].text : "";
        expect(JSON.parse(text)).toMatchObject({ name: "worker", kind: "pi" });
      } finally {
        await Promise.allSettled([client.close(), stdio.close(), handle.close()]);
      }
    }
  } finally {
    core.close();
    for (const p of [dir, sockDir]) rmSync(p, { recursive: true, force: true });
  }
});

test("herdr_agent_start adds a confined git worktree, runs codex without a daemon, then prompts", async () => {
  const h = await harness((root) => ({ allowed_roots: [root], allow_mutations: true }));
  try {
    for (const args of [
      ["init", "-q"],
      [
        "-c",
        "user.name=a",
        "-c",
        "user.email=a@example.com",
        "commit",
        "-qm",
        "i",
        "--allow-empty",
      ],
    ]) {
      expect(Bun.spawnSync(["git", "-C", h.root, ...args]).exitCode).toBe(0);
    }
    const res = await h.tool("herdr_agent_start", {
      name: "work-b",
      cwd: h.root,
      kind: "codex",
      prompt: "run checks",
    });
    expect(res.error).toBe(false);
    const cwd = join(h.root, ".worktrees", "agent-work-b");
    expect(h.core.calls("terminal.run")).toEqual([
      {
        argv: ["codex", "--no-daemon"],
        cwd,
        name: "work-b",
        no_parent: true,
        no_notify: true,
        outlive_parent: true,
      },
    ]);
    const { pane_id } = JSON.parse(res.text);
    expect(h.core.calls("terminal.wait")[0]?.terminal).toBe(pane_id);
    expect(h.core.calls("terminal.send")).toEqual([{ terminal: pane_id, text: "run checks" }]);

    // A `.worktrees` symlink pointing outside the roots must not be followed.
    rmSync(join(h.root, ".worktrees"), { recursive: true, force: true });
    symlinkSync(h.outside, join(h.root, ".worktrees"));
    const escaped = await h.tool("herdr_open", { cwd: h.root, branch: "feat/x" });
    expect(escaped.text).toContain("outside relay.herdr.allowed_roots");
    expect(h.core.calls("terminal.run")).toHaveLength(1);
  } finally {
    await h.close();
  }
});

test("herdr_snapshot exposes CAS fields and herdr_unblock enforces CAS, auth refusal, kind, and key/text delivery", async () => {
  const h = await harness(
    (root) => ({
      allowed_roots: [root],
      allow_mutations: true,
      allowed_kinds: ["pi", "claude", "codex"],
    }),
    { egress: { default_mode: "scrub_local" } },
  );
  try {
    h.core.state.terminals.push(
      {
        address: "t8",
        name: "blocked-pi",
        argv: ["pi"],
        cwd: h.root,
        status: { state: "blocked", app: "pi", kind: "permission" },
        status_ms: 4200,
        turn: 7,
        labels: { task: "demo" },
        text: "Allowed; contact jane.doe@example.com\n",
      },
      {
        address: "t9",
        name: "auth-codex",
        argv: ["codex"],
        cwd: h.root,
        status: { state: "blocked", app: "codex", kind: "auth" },
        status_ms: 4300,
        turn: 2,
      },
    );

    const snapRes = await h.tool("herdr_snapshot", {});
    expect(snapRes.error).toBe(false);
    const snap = JSON.parse(snapRes.text) as { agents: Array<Record<string, unknown>> };
    expect(snap.agents.find((a) => a.pane_id === "t8")).toMatchObject({
      status: "blocked",
      status_kind: "permission",
      status_ms: 4200,
      turn: 7,
      labels: { task: "demo" },
    });

    // Reject CAS mismatches, auth prompts, invalid keys, and missing/both payload modes.
    for (const bad of [
      { target: "t8", expected_status_ms: 9999, expected_turn: 7, keys: ["down", "enter"] },
      { target: "t8", expected_status_ms: 4200, expected_turn: 6, keys: ["down", "enter"] },
      { target: "t9", expected_status_ms: 4300, expected_turn: 2, keys: ["enter"] },
      { target: "t8", expected_status_ms: 4200, expected_turn: 7, keys: ["bad key!"] },
      { target: "t8", expected_status_ms: 4200, expected_turn: 7 },
      { target: "t8", expected_status_ms: 4200, expected_turn: 7, keys: ["enter"], text: "yes" },
      { target: "t1", expected_status_ms: 1, expected_turn: 0, keys: ["enter"] },
    ]) {
      expect((await h.tool("herdr_unblock", bad)).error).toBe(true);
    }
    expect(h.core.calls("terminal.keys")).toEqual([]);
    expect(h.core.calls("terminal.send")).toEqual([]);

    // Valid keys unblock delivers via terminal.keys and scrubs tail through relay.egress.
    const keyRes = await h.tool("herdr_unblock", {
      target: "t8",
      expected_status_ms: 4200,
      expected_turn: 7,
      keys: ["down", "down", "enter"],
    });
    expect(keyRes.error).toBe(false);
    const parsedKey = JSON.parse(keyRes.text) as { delivered: boolean; mode: string; tail: string };
    expect(parsedKey.delivered).toBe(true);
    expect(parsedKey.mode).toBe("keys");
    expect(parsedKey.tail).not.toContain("jane.doe@example.com");
    expect(h.core.calls("terminal.keys")).toEqual([
      { terminal: "t8", keys: ["down", "down", "enter"] },
    ]);

    // Valid text unblock delivers via terminal.send(force: true).
    const textRes = await h.tool("herdr_unblock", {
      name: "blocked-pi",
      expected_status_ms: 4200,
      expected_turn: 7,
      text: "Use staging first",
    });
    expect(textRes.error).toBe(false);
    expect(h.core.calls("terminal.send")).toEqual([
      { terminal: "t8", text: "Use staging first", force: true },
    ]);
  } finally {
    await h.close();
  }
});
