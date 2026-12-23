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
import {
  assertSafePositional,
  assertValidBranchName,
  bunHerdrRunner,
  type HerdrRunner,
  herdrEnv,
} from "./herdr";
import { mockHerdrCore } from "./herdr-core-mock";
import { createRelayServer } from "../relay-server";

const BASE_CONFIG = {
  schema_version: 2 as const,
};

type Call = { argv: string[]; env: Record<string, string> };

/** Harness: temp primary + allowed root with a fake `herdr` runner returning a canned snapshot. */
async function harness(
  herdrCfg: (root: string) => object,
  extra: object = {},
  opts: { legacyDown?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "watch-relay-herdr-test-"));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-relay-herdr-root-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "watch-relay-herdr-out-")));
  mkdirSync(join(dir, ".state"), { recursive: true });
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(
    join(dir, "relay.local.yaml"),
    JSON.stringify({
      ...(Object.keys(extra).length ? { node: extra } : {}),
      host_tools: { herdr: { enabled: true, ...herdrCfg(root) } },
    }),
  );
  const link = join(root, "escape");
  symlinkSync(outside, link);
  const calls: Call[] = [];
  const snapshot = {
    focused_pane_id: "w1:p3",
    workspaces: [{ workspace_id: "w1", label: "acme" }],
    panes: [
      { pane_id: "w1:p1", workspace_id: "w1", cwd: root, focused: false },
      { pane_id: "w1:p2", workspace_id: "w1", cwd: outside, focused: false },
      { pane_id: "w1:p3", workspace_id: "w1", cwd: root, focused: true },
      { pane_id: "w1:p4", workspace_id: "w1", cwd: link, focused: false },
    ],
    agents: [
      { name: "work-a", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", cwd: root },
      { name: "busy", pane_id: "w1:p3", workspace_id: "w1", agent_status: "idle", cwd: root },
    ],
  };
  const handle = await createRelayServer({
    primary: dir,
    noSlack: true,
    env: { PATH: "/bin:/usr/bin", HERDR_PANE_ID: "w9:p9", SLACK_ACME_TOKEN: "xoxp-secret-1234" },
    runHerdr: async (argv, runOpts) => {
      if (argv[0] === "git") return bunHerdrRunner(argv, runOpts);
      calls.push({ argv, env: runOpts.env });
      if (opts.legacyDown) return { exitCode: 1, stdout: "", stderr: "server not running" };
      const sub = argv.slice(3).join(" ");
      if (sub.startsWith("api snapshot")) {
        return { exitCode: 0, stdout: JSON.stringify({ result: { snapshot } }), stderr: "" };
      }
      if (sub.startsWith("pane read")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: { read: { pane_id: "w1:p1", text: "mail jane.doe@example.com" } },
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ result: { root_pane: { pane_id: "w1:p9" } } }),
        stderr: "",
      };
    },
  });
  const client = new Client({ name: "herdr-test", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([handle.server.connect(s), client.connect(c)]);
  const text = (r: Awaited<ReturnType<Client["callTool"]>>) =>
    (r.content as { text?: string }[]).map((b) => b.text ?? "").join("\n");
  return {
    dir,
    root,
    outside,
    link,
    calls,
    client,
    text,
    tools: async () => (await client.listTools()).tools.map((t) => t.name),
    close: async () => {
      await Promise.all([client.close(), handle.close()]);
      for (const p of [dir, root, outside]) rmSync(p, { recursive: true, force: true });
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
    runtime: "herdr",
    default_runtime: "herdr",
    core_session: "default",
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

test("validators reject flag-like and malformed input", () => {
  expect(() => assertSafePositional("--remote host", "label")).toThrow();
  expect(() => assertSafePositional("-x", "label")).toThrow();
  expect(() => assertValidBranchName("a/../b")).toThrow();
  expect(assertValidBranchName("agent/work-a")).toBe("agent/work-a");
});

test("read-only by default: mutating tools are hidden; snapshot argv and env are safe", async () => {
  const h = await harness((root) => ({ allowed_roots: [root] }));
  try {
    expect((await h.tools()).filter((t) => t.startsWith("herdr_")).sort()).toEqual([
      "herdr_read",
      "herdr_snapshot",
    ]);
    const res = await h.client.callTool({
      name: "herdr_snapshot",
      arguments: { only_agents: true },
    });
    expect(res.isError).toBeFalsy();
    expect(h.calls[0]!.argv).toEqual([
      "herdr",
      "--session",
      "default",
      "api",
      "snapshot",
      "--json",
    ]);
    expect(h.calls[0]!.env.HERDR_PANE_ID).toBeUndefined();
    expect(h.calls[0]!.env.SLACK_ACME_TOKEN).toBeUndefined();
    expect(h.text(res)).not.toContain('"panes"');
  } finally {
    await h.close();
  }
});

test("herdr_read confines to allowed_roots by realpath (incl. symlink escape) and bounds lines", async () => {
  const h = await harness((root) => ({ allowed_roots: [root] }));
  try {
    const ok = await h.client.callTool({ name: "herdr_read", arguments: { pane_id: "w1:p1" } });
    expect(ok.isError).toBeFalsy();
    expect(h.calls.at(-1)!.argv).toEqual([
      "herdr",
      "--session",
      "default",
      "pane",
      "read",
      "w1:p1",
      "--lines",
      "80",
    ]);
    for (const pane_id of ["w1:p2", "w1:p4"]) {
      const denied = await h.client.callTool({ name: "herdr_read", arguments: { pane_id } });
      expect(denied.isError).toBe(true);
      expect(h.text(denied)).toContain("outside relay.herdr.allowed_roots");
    }
    const tooMany = await h.client.callTool({
      name: "herdr_read",
      arguments: { pane_id: "w1:p1", lines: 251 },
    });
    expect(tooMany.isError).toBe(true);
    const bad = await h.client.callTool({ name: "herdr_read", arguments: { pane_id: "--remote" } });
    expect(bad.isError).toBe(true);
  } finally {
    await h.close();
  }
});

test("herdr_read fails closed under active egress without allowed_roots, and scrubs with them", async () => {
  const egress = { egress: { default_mode: "scrub_local" } };
  const closed = await harness(() => ({}), egress);
  const open = await harness((root) => ({ allowed_roots: [root] }), egress);
  try {
    const denied = await closed.client.callTool({
      name: "herdr_read",
      arguments: { pane_id: "w1:p1" },
    });
    expect(denied.isError).toBe(true);
    expect(closed.calls.some((c) => c.argv.includes("read"))).toBe(false);

    const ok = await open.client.callTool({ name: "herdr_read", arguments: { pane_id: "w1:p1" } });
    expect(ok.isError).toBeFalsy();
    expect(open.text(ok)).not.toContain("jane.doe@example.com");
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

test("herdr egress block and metadata_only refuse before running herdr", async () => {
  for (const mode of ["block", "metadata_only"]) {
    const h = await harness((root) => ({ allowed_roots: [root] }), {
      egress: { rules: [{ mcp_tools: ["herdr_*"], mode }] },
    });
    try {
      const res = await h.client.callTool({ name: "herdr_snapshot", arguments: {} });
      expect(res.isError).toBe(true);
      expect(h.text(res)).toContain("egress_blocked");
      expect(h.calls).toHaveLength(0);
    } finally {
      await h.close();
    }
  }
});

test("allow_mutations exposes mutating tools; they honor roots, kinds, and ignore_focused", async () => {
  const h = await harness((root) => ({
    allowed_roots: [root],
    allow_mutations: true,
    allowed_kinds: ["pi", "codex"],
  }));
  try {
    expect((await h.tools()).filter((t) => t.startsWith("herdr_")).sort()).toEqual([
      "herdr_agent_prompt",
      "herdr_agent_start",
      "herdr_open",
      "herdr_pane_close",
      "herdr_read",
      "herdr_snapshot",
    ]);
    const outside = await h.client.callTool({
      name: "herdr_open",
      arguments: { cwd: h.outside },
    });
    expect(outside.isError).toBe(true);
    const viaLink = await h.client.callTool({ name: "herdr_open", arguments: { cwd: h.link } });
    expect(viaLink.isError).toBe(true);
    const kind = await h.client.callTool({
      name: "herdr_agent_start",
      arguments: { name: "work-b", cwd: h.root, kind: "claude" },
    });
    expect(kind.isError).toBe(true);
    expect(h.calls.filter((c) => !c.argv.includes("snapshot"))).toHaveLength(0);

    const started = await h.client.callTool({
      name: "herdr_agent_start",
      arguments: { name: "work-b", cwd: h.root, prompt: "--remote x", branch: "agent/work-b" },
    });
    expect(started.isError).toBeFalsy();
    const argvs = h.calls.map((c) => c.argv.slice(3));
    expect(argvs[0]).toEqual([
      "worktree",
      "create",
      "--cwd",
      h.root,
      "--branch",
      "agent/work-b",
      "--no-focus",
      "--label",
      "work-b",
    ]);
    expect(argvs[1]).toEqual([
      "agent",
      "start",
      "work-b",
      "--kind",
      "pi",
      "--pane",
      "w1:p9",
      "--timeout",
      "30000",
    ]);
    expect(argvs[2]).toEqual(["agent", "prompt", "work-b", "--", "--remote x"]);

    const focusedPrompt = await h.client.callTool({
      name: "herdr_agent_prompt",
      arguments: { name: "busy", prompt: "hi" },
    });
    expect(focusedPrompt.isError).toBe(true);
    expect(h.text(focusedPrompt)).toContain("focused");
    const focusedClose = await h.client.callTool({
      name: "herdr_pane_close",
      arguments: { pane_id: "w1:p3" },
    });
    expect(focusedClose.isError).toBe(true);
    expect(h.calls.some((c) => c.argv.includes("close"))).toBe(false);

    const prompted = await h.client.callTool({
      name: "herdr_agent_prompt",
      arguments: { name: "work-a", prompt: "status?" },
    });
    expect(prompted.isError).toBeFalsy();
    expect(h.calls.at(-1)!.argv.slice(3)).toEqual(["agent", "prompt", "work-a", "--", "status?"]);
    const closed = await h.client.callTool({
      name: "herdr_pane_close",
      arguments: { pane_id: "w1:p1" },
    });
    expect(closed.isError).toBeFalsy();
    expect(h.calls.at(-1)!.argv.slice(3)).toEqual(["pane", "close", "w1:p1"]);
    const escaped = await h.client.callTool({
      name: "herdr_pane_close",
      arguments: { pane_id: "w1:p2" },
    });
    expect(escaped.isError).toBe(true);
  } finally {
    await h.close();
  }
});

test("mutations refuse when allowed_roots is empty", async () => {
  const h = await harness(() => ({ allow_mutations: true }));
  try {
    const res = await h.client.callTool({ name: "herdr_open", arguments: { cwd: h.root } });
    expect(res.isError).toBe(true);
    expect(h.text(res)).toContain("allowed_roots");
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
});

test("long-running Herdr tools return task handles to Tasks-capable 2026-07-28 clients and stay synchronous for others", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-herdr-tasks-"));
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(dir, "relay.yaml"),
    JSON.stringify({
      schema_version: 2,
      host_tools: {
        herdr: {
          enabled: true,
          allowed_roots: [root],
          allow_mutations: true,
        },
      },
    }),
  );

  const runHerdr: HerdrRunner = async (argv) => {
    const cmd = argv.slice(3);
    if (cmd[0] === "api" && cmd[1] === "snapshot") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          result: {
            snapshot: {
              focused_workspace_id: "w1",
              focused_pane_id: "w1:p9",
              workspaces: [{ workspace_id: "w1", label: "repo" }],
              panes: [
                {
                  pane_id: "w1:p2",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: root,
                  agent: "pi",
                  agent_status: "idle",
                  focused: false,
                },
              ],
              agents: [
                {
                  name: "worker",
                  agent: "pi",
                  agent_status: "idle",
                  pane_id: "w1:p2",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: root,
                  focused: false,
                },
              ],
            },
          },
        }),
        stderr: "",
      };
    }
    if (cmd[0] === "worktree" && cmd[1] === "create") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ result: { workspace_id: "w1", root_pane: { pane_id: "w1:p2" } } }),
        stderr: "",
      };
    }
    if (cmd[0] === "workspace" && cmd[1] === "create") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ result: { workspace_id: "w1", root_pane: { pane_id: "w1:p2" } } }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: JSON.stringify({ result: { ok: true } }), stderr: "" };
  };

  try {
    // 1. 2026-07-28 client with TasksClientExtension receives task handles for long-running tools
    {
      const handle = await createRelayServer({ primary: dir, noSlack: true, env: {}, runHerdr });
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
          pane_id: "w1:p2",
          worktree: false,
          prompted: true,
        });

        // herdr_open returns a task handle and settles completed
        const openOutcome = await tasksClient.callTool({
          name: "herdr_open",
          arguments: { cwd: root, branch: "feat/tasks", worktree: true },
        });
        expect(openOutcome.kind).toBe("task");
        if (openOutcome.kind !== "task") throw new Error("expected task outcome");
        const openDone = await tasksClient.waitFor(openOutcome.task.taskId, { pollIntervalMs: 10 });
        expect(openDone.status).toBe("completed");

        // herdr_agent_prompt returns a task handle and settles completed
        const promptOutcome = await tasksClient.callTool({
          name: "herdr_agent_prompt",
          arguments: { name: "worker", prompt: "status?" },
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
      const handle = await createRelayServer({ primary: dir, noSlack: true, env: {}, runHerdr });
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
        expect(JSON.parse(text)).toMatchObject({ name: "worker", pane_id: "w1:p2" });
      } finally {
        await Promise.allSettled([client.close(), stdio.close(), handle.close()]);
      }
    }

    // 3. Legacy 2025-era client gets synchronous result
    {
      const handle = await createRelayServer({ primary: dir, noSlack: true, env: {}, runHerdr });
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
        expect(JSON.parse(text)).toMatchObject({ name: "worker", pane_id: "w1:p2" });
      } finally {
        await Promise.allSettled([client.close(), stdio.close(), handle.close()]);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Temp socket plus a herdr-core mock whose terminals live in the harness roots. */
async function coreHarness(runtime: "herdr-core" | "both", opts: { legacyDown?: boolean } = {}) {
  const sockDir = mkdtempSync(join(tmpdir(), "hc-"));
  const sock = join(sockDir, "core.sock");
  const h = await harness(
    (root) => ({ allowed_roots: [root], allow_mutations: true, runtime, core_socket: sock }),
    {},
    opts,
  );
  const agent = (address: string, name: string, state: string, cwd = h.root) => ({
    address,
    name,
    argv: ["claude"],
    cwd,
    status: { state },
    status_ms: 1,
  });
  const core = await mockHerdrCore(sock, [
    agent("t1", "idle-one", "idle"),
    agent("t2", "stuck", "blocked"),
    agent("t3", "private", "idle", h.outside),
    agent("work-mac/t7", "remote", "idle"),
    agent("t4", "work-a", "idle"),
  ]);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await h.client.callTool({ name, arguments: args });
    return { error: Boolean(res.isError), text: h.text(res) };
  };
  return {
    ...h,
    core,
    tool,
    close: async () => {
      core.close();
      await h.close();
      rmSync(sockDir, { recursive: true, force: true });
    },
  };
}

test("herdr-core tools stay local-only, confined to allowed_roots, and guard agent state", async () => {
  const h = await coreHarness("herdr-core");
  try {
    const snap = JSON.parse((await h.tool("herdr_snapshot", {})).text);
    expect(snap.agents.map((a: { pane_id: string }) => a.pane_id)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
    ]);
    expect(JSON.stringify(snap)).not.toContain("work-mac");

    expect((await h.tool("herdr_read", { pane_id: "t1" })).text).toContain("output of t1");
    expect((await h.tool("herdr_read", { pane_id: "t3" })).text).toContain("outside");
    for (const [tool, args] of [
      ["herdr_read", { pane_id: "work-mac/t7" }],
      ["herdr_read", { pane_id: "w1:p1" }],
      ["herdr_pane_close", { pane_id: "work-mac/t7" }],
      ["herdr_pane_close", { name: "remote" }],
      ["herdr_agent_prompt", { name: "remote", prompt: "hi" }],
      ["herdr_agent_prompt", { pane_id: "t2", prompt: "yes" }],
      ["herdr_agent_prompt", { pane_id: "t3", prompt: "hi" }],
    ] as const) {
      expect((await h.tool(tool, args)).error).toBe(true);
    }
    expect(h.core.calls("terminal.send")).toEqual([]);
    expect(h.core.calls("terminal.kill")).toEqual([]);
    expect(JSON.stringify(h.core.requests)).not.toContain("work-mac");

    expect((await h.tool("herdr_agent_prompt", { name: "idle-one", prompt: "go" })).error).toBe(
      false,
    );
    expect((await h.tool("herdr_pane_close", { name: "idle-one" })).error).toBe(false);
    expect(h.core.calls("terminal.send")).toEqual([{ terminal: "t1", text: "go" }]);
    expect(h.core.calls("terminal.kill")).toEqual([{ terminal: "t1" }]);
    expect(h.core.calls("terminal.rm")).toEqual([{ terminal: "t1" }]);
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
});

test("herdr-core agent_start adds a confined git worktree, runs codex without a daemon, then prompts", async () => {
  const h = await coreHarness("herdr-core");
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

test("runtime both merges snapshots, routes by pane ID, and refuses ambiguous names", async () => {
  const h = await coreHarness("both");
  try {
    const snap = JSON.parse((await h.tool("herdr_snapshot", {})).text);
    const tagged = snap.agents.map((a: { runtime: string; pane_id: string }) => [
      a.runtime,
      a.pane_id,
    ]);
    expect(tagged).toContainEqual(["herdr", "w1:p1"]);
    expect(tagged).toContainEqual(["herdr-core", "t1"]);

    const clash = await h.tool("herdr_agent_prompt", { name: "work-a", prompt: "hi" });
    expect(clash.text).toContain("ambiguous");
    expect((await h.tool("herdr_pane_close", { name: "work-a" })).error).toBe(true);
    expect(h.core.calls("terminal.send")).toEqual([]);
    expect(h.calls.some((c) => c.argv.includes("prompt") || c.argv.includes("close"))).toBe(false);

    expect((await h.tool("herdr_pane_close", { pane_id: "t4" })).error).toBe(false);
    expect((await h.tool("herdr_pane_close", { pane_id: "w1:p1" })).error).toBe(false);
    expect(h.core.calls("terminal.kill")).toEqual([{ terminal: "t4" }]);
    expect(h.calls.at(-1)!.argv.slice(3)).toEqual(["pane", "close", "w1:p1"]);
  } finally {
    await h.close();
  }
});

test("runtime both degrades to the reachable backend", async () => {
  const legacyDown = await coreHarness("both", { legacyDown: true });
  const coreDown = await coreHarness("both");
  try {
    const onlyCore = JSON.parse((await legacyDown.tool("herdr_snapshot", {})).text);
    expect(onlyCore.unavailable).toEqual(["herdr"]);
    expect(onlyCore.agents[0].runtime).toBe("herdr-core");
    expect(
      (await legacyDown.tool("herdr_agent_prompt", { name: "work-a", prompt: "hi" })).error,
    ).toBe(false);

    coreDown.core.close();
    const onlyLegacy = JSON.parse((await coreDown.tool("herdr_snapshot", {})).text);
    expect(onlyLegacy.unavailable).toEqual(["herdr-core"]);
    expect(onlyLegacy.agents[0].runtime).toBe("herdr");
    expect((await coreDown.tool("herdr_snapshot", { runtime: "herdr-core" })).error).toBe(true);
  } finally {
    await legacyDown.close();
    await coreDown.close();
  }
});
