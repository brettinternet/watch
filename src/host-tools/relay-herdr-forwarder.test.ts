import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../core/config";
import { createHerdrForwarder, type InboxForwardPayload } from "./herdr";
import { type McpAuditEntry, mcpAuditPath } from "../core/relay-mcp";
import { type MockTerminal, mockHerdrCore } from "./herdr-core-mock";

function baseConfig(
  socket: string,
  allowedRoots: string[],
  egressMode?: "allow" | "scrub_local" | "metadata_only",
) {
  return Config.parse({
    schema_version: 2,
    node: {
      id: "work-a",
      ...(egressMode
        ? {
            egress: {
              default_mode: egressMode,
              custom_patterns: ["SECRET-[0-9]+"],
            },
          }
        : {}),
    },
    host_tools: {
      herdr: {
        enabled: true,
        socket,
        allowed_roots: allowedRoots,
        ignore_focused: true,
        forward: {
          enabled: true,
          inbox_url: "https://inbox.example.com",
          token_env: "AGENT_INBOX_TOKEN",
          dwell: "60s",
        },
      },
    },
  });
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!done() && Date.now() < deadline) await Bun.sleep(5);
  expect(done()).toBe(true);
}

/** Unnamed, agentless terminals: readable, but neutral when the startup resync lists them. */
const shells = (text: string, ...ids: string[]): MockTerminal[] =>
  ids.map((address) => ({ address, text }));

/** Waits for the startup resync so it cannot interleave with `reconcile(override)` calls. */
async function startForOverrides(
  fwd: ReturnType<typeof createHerdrForwarder>,
  core: Awaited<ReturnType<typeof mockHerdrCore>>,
): Promise<void> {
  await fwd.start();
  await until(() => core.calls("terminal.list").length > 0);
  await Bun.sleep(10);
}

describe("createHerdrForwarder", () => {
  it("applies local dwell, cancels focused/resumed panes locally, enforces allowed_roots + egress, emits resolved, and writes audit logs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-herdr-fwd-"));
    const allowedDir = join(dir, "allowed");
    const outsideDir = join(dir, "outside");
    const stateDir = join(dir, ".state");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const posted: Array<{ url: string; auth: string | null; body: InboxForwardPayload }> = [];
    const sock = join(dir, "core.sock");
    const core = await mockHerdrCore(
      sock,
      shells(
        "Deploy failed with SECRET-987654 and token synthetic-inbox-token-0123456789\n",
        "t6",
        "t7",
      ),
    );

    const fakeFetch: typeof fetch = (async (input, init) => {
      const headers = new Headers(init?.headers);
      posted.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body)) as InboxForwardPayload,
      });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as typeof fetch;

    const fwd = createHerdrForwarder({
      cfg: baseConfig(sock, [allowedDir], "scrub_local"),
      stateDir,
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 35,
      fetch: fakeFetch,
    });

    try {
      await startForOverrides(fwd, core);

      // 1. Ignores idle/working/done/focused panes completely.
      await fwd.reconcile([
        {
          name: "a1",
          pane_id: "t1",
          agent_status: "idle",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
        {
          name: "a2",
          pane_id: "t2",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
        {
          name: "a3",
          pane_id: "t3",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
        {
          name: "a4",
          pane_id: "t4",
          agent_status: "blocked",
          focused: true,
          cwd: allowedDir,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(60);
      expect(posted).toHaveLength(0);

      // 2. Unfocused blocked focused before dwell elapses -> 0 network calls.
      await fwd.reconcile([
        {
          name: "quick",
          pane_id: "t5",
          agent_status: "blocked",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(10);
      await fwd.reconcile([
        {
          name: "quick",
          pane_id: "t5",
          agent_status: "blocked",
          focused: true,
          cwd: allowedDir,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(50);
      expect(posted).toHaveLength(0);

      // 3. Unfocused blocked past dwell: allowed pane gets scrubbed tail, outside-root pane omits tail.
      await fwd.reconcile([
        {
          name: "deploy",
          pane_id: "t6",
          agent_status: "blocked",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 4,
        },
        {
          name: "private",
          pane_id: "t7",
          agent_status: "blocked",
          focused: false,
          cwd: outsideDir,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(70);
      expect(posted).toHaveLength(2);
      expect(posted[0]?.url).toBe("https://inbox.example.com/v1/events");
      expect(posted[0]?.auth).toBe("Bearer synthetic-inbox-token-0123456789");

      const deployEvt = posted.find((p) => p.body.herdr.pane_id === "t6")?.body;
      const privateEvt = posted.find((p) => p.body.herdr.pane_id === "t7")?.body;
      expect(deployEvt).toMatchObject({
        kind: "blocked",
        urgency: "high",
        project: "herdr:work-a",
        idempotency_key: "herdr:work-a:t6:4",
        herdr: {
          machine: "work-a",
          agent: "deploy",
          pane_id: "t6",
        },
      });
      expect(deployEvt?.details).toContain("Deploy failed");
      expect(deployEvt?.details).not.toContain("SECRET-987654");
      expect(deployEvt?.details).not.toContain("synthetic-inbox-token-0123456789");

      expect(privateEvt?.kind).toBe("blocked");
      expect(privateEvt?.details).not.toContain("Deploy failed");

      // 4. Focusing/resuming emitted pane sends kind=resolved cancel event.
      await fwd.reconcile([
        {
          name: "deploy",
          pane_id: "t6",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 5,
        },
      ]);
      // private disappeared (closed) + deploy resumed => 2 resolved events.
      const resolved = posted
        .filter((p) => p.body.kind === "resolved")
        .map((p) => p.body.herdr.pane_id);
      expect(resolved.sort()).toEqual(["t6", "t7"]);

      // 5. Audit log recorded all 4 emitted events without leaking bearer token.
      const auditRaw = readFileSync(mcpAuditPath(stateDir), "utf8");
      expect(auditRaw).not.toContain("synthetic-inbox-token-0123456789");
      const entries = auditRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as McpAuditEntry);
      expect(entries).toHaveLength(4);
      expect(entries.every((e) => e.server === "herdr-forward" && e.ok)).toBe(true);
    } finally {
      fwd.stop();
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BL-37: tracks working duration, suppresses short turns, cancels on focus, and spools long completions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-herdr-bl37-"));
    const allowedDir = join(dir, "allowed");
    const stateDir = join(dir, ".state");
    mkdirSync(allowedDir, { recursive: true });

    const posted: InboxForwardPayload[] = [];
    const sock = join(dir, "core.sock");
    const core = await mockHerdrCore(sock, shells("Build green; call 555-234-5678\n", "t9"));

    const fakeFetch: typeof fetch = (async (_input, init) => {
      posted.push(JSON.parse(String(init?.body)) as InboxForwardPayload);
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as typeof fetch;

    let clock = 1_700_000_000_000;
    const fwd = createHerdrForwarder({
      cfg: baseConfig(sock, [allowedDir], "scrub_local"),
      stateDir,
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 40,
      forwardLongCompletions: true,
      minWorkingMs: 300_000,
      useSpool: true,
      now: () => clock,
      fetch: fakeFetch,
    });

    try {
      await startForOverrides(fwd, core);

      // 1. Short working turn (60s < 300s) -> suppressed (0 network calls).
      await fwd.reconcile([
        {
          name: "short-job",
          pane_id: "t8",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
      ]);
      clock += 60_000;
      await fwd.reconcile([
        {
          name: "short-job",
          pane_id: "t8",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(70);
      expect(posted).toHaveLength(0);

      // 2. Long working turn (360s >= 300s), focused during dwell -> cancelled locally (0 network calls).
      await fwd.reconcile([
        {
          name: "focus-job",
          pane_id: "t9",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 10,
        },
      ]);
      clock += 360_000;
      await fwd.reconcile([
        {
          name: "focus-job",
          pane_id: "t9",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 11,
        },
      ]);
      await Bun.sleep(10);
      await fwd.reconcile([
        {
          name: "focus-job",
          pane_id: "t9",
          agent_status: "done",
          focused: true,
          cwd: allowedDir,
          state_change_seq: 11,
        },
      ]);
      await Bun.sleep(70);
      expect(posted).toHaveLength(0);

      // 3. Long working turn (400s >= 300s) while unfocused -> emits kind=completed through spool with scrubbed tail.
      await fwd.reconcile([
        {
          name: "long-job",
          pane_id: "t9",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 20,
        },
      ]);
      clock += 400_000;
      await fwd.reconcile([
        {
          name: "long-job",
          pane_id: "t9",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 21,
        },
      ]);
      await Bun.sleep(80);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.kind).toBe("completed");
      expect(posted[0]!.tags).toEqual(["agent_done", "herdr"]);
      expect(posted[0]!.herdr.worked_seconds).toBe(400);
      expect(posted[0]!.idempotency_key).toContain(":completed:21");
      expect(posted[0]!.details).not.toContain("555-234-5678");

      // 4. Non-working interruption (working -> blocked -> working -> done) resets continuous duration.
      await fwd.reconcile([
        {
          name: "reset-job",
          pane_id: "t10",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 30,
        },
      ]);
      clock += 250_000;
      await fwd.reconcile([
        {
          name: "reset-job",
          pane_id: "t10",
          agent_status: "blocked",
          focused: true,
          cwd: allowedDir,
          state_change_seq: 31,
        },
      ]);
      clock += 10_000;
      await fwd.reconcile([
        {
          name: "reset-job",
          pane_id: "t10",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 32,
        },
      ]);
      clock += 200_000;
      await fwd.reconcile([
        {
          name: "reset-job",
          pane_id: "t10",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 33,
        },
      ]);
      await Bun.sleep(70);
      expect(posted).toHaveLength(1);

      // 5. Focused at completion then blurred later -> never emits.
      await fwd.reconcile([
        {
          name: "watched-job",
          pane_id: "t11",
          agent_status: "working",
          focused: true,
          cwd: allowedDir,
          state_change_seq: 40,
        },
      ]);
      clock += 350_000;
      await fwd.reconcile([
        {
          name: "watched-job",
          pane_id: "t11",
          agent_status: "done",
          focused: true,
          cwd: allowedDir,
          state_change_seq: 41,
        },
      ]);
      await fwd.reconcile([
        {
          name: "watched-job",
          pane_id: "t11",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 41,
        },
      ]);
      await Bun.sleep(70);
      expect(posted).toHaveLength(1);
    } finally {
      fwd.stop();
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BL-37: honors min_working_seconds across herdr-core events and cancels a completion on resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-bl37-"));
    const allowedDir = join(dir, "allowed");
    mkdirSync(allowedDir, { recursive: true });
    const sock = join(dir, "core.sock");

    const cfg = Config.parse({
      schema_version: 2,
      node: { id: "work-a" },
      host_tools: {
        herdr: {
          enabled: true,
          socket: sock,
          allowed_roots: [allowedDir],
          forward: {
            enabled: true,
            inbox_url: "https://inbox.example.com",
            dwell: "60s",
            forward_long_completions: true,
            min_working_seconds: 120,
          },
        },
      },
    });
    expect(cfg.host_tools.herdr?.forward?.min_working).toBe(120_000);

    const builder = (state: string, at: number) => ({
      address: "t1",
      name: "builder",
      cwd: allowedDir,
      status: { state, app: "claude" },
      status_ms: at,
    });
    const core = await mockHerdrCore(sock, [builder("working", 1)]);
    const posted: InboxForwardPayload[] = [];
    let clock = 1_700_000_000_000;
    const fwd = createHerdrForwarder({
      cfg,
      stateDir: join(dir, ".state"),
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 50,
      now: () => clock,
      fetch: (async (_input, init) => {
        posted.push(JSON.parse(String(init?.body)) as InboxForwardPayload);
        return new Response("{}", { status: 202 });
      }) as typeof fetch,
    });
    const change = async (state: string, at: number) => {
      core.state.terminals = [builder(state, at)];
      const lists = core.calls("terminal.list").length;
      core.emit("status", "t1");
      await until(() => core.calls("terminal.list").length > lists);
      await Bun.sleep(10);
    };

    try {
      await startForOverrides(fwd, core);

      // An event while still working preserves the continuous working start time.
      clock += 70_000;
      await change("working", 1);

      // Done after 130s (>= 120s), then working again before the 50ms dwell elapses.
      clock += 60_000;
      await change("done", 2);
      await change("working", 3);
      await Bun.sleep(80);
      expect(posted).toHaveLength(0);

      // A second long turn that stays done emits kind=completed after dwell.
      clock += 125_000;
      await change("done", 4);
      await until(() => posted.length === 1);
      expect(posted[0]!.kind).toBe("completed");
      expect(posted[0]!.herdr.worked_seconds).toBe(125);
    } finally {
      fwd.stop();
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forwards local blocked, resolved, and long completions, resyncing on missed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-fwd-"));
    const allowed = join(dir, "allowed");
    mkdirSync(allowed, { recursive: true });
    const sock = join(dir, "core.sock");

    const terminal = (address: string, state: string, at: number) => ({
      address,
      name: `agent-${address.replace("/", "-")}`,
      cwd: allowed,
      status: { state, app: "claude" },
      status_ms: at,
    });
    const core = await mockHerdrCore(sock, [
      terminal("t1", "blocked", 1),
      terminal("work-mac/t7", "blocked", 1),
      terminal("t2", "working", 1),
    ]);

    const posted: InboxForwardPayload[] = [];
    let clock = 1_700_000_000_000;
    const fwd = createHerdrForwarder({
      cfg: baseConfig(sock, [allowed]),
      stateDir: join(dir, ".state"),
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 0,
      forwardLongCompletions: true,
      minWorkingMs: 300_000,
      now: () => clock,
      fetch: (async (_input, init) => {
        posted.push(JSON.parse(String(init?.body)) as InboxForwardPayload);
        return new Response("{}", { status: 202 });
      }) as typeof fetch,
    });
    const seen = () => posted.map((p) => `${p.kind} ${p.herdr.pane_id}`).sort();

    try {
      await fwd.start();
      await until(() => posted.length === 1);
      expect(seen()).toEqual(["blocked t1"]);
      expect(posted[0]?.details).toContain("output of t1");

      clock += 400_000;
      core.state.terminals = [terminal("t1", "working", 2), terminal("t2", "done", 2)];
      core.emit("missed");
      await until(() => posted.length === 3);
      expect(seen()).toEqual(["blocked t1", "completed t2", "resolved t1"]);
      expect(posted.find((p) => p.kind === "completed")?.herdr.worked_seconds).toBe(400);

      // An error state breaks the continuous working duration.
      for (const [state, at] of [
        ["error", 3],
        ["done", 4],
      ] as const) {
        clock += 400_000;
        core.state.terminals = [terminal("t1", state, at), terminal("t2", "done", 2)];
        const lists = core.calls("terminal.list").length;
        core.emit("status", "t1");
        await until(() => core.calls("terminal.list").length > lists);
        await Bun.sleep(10);
      }
      expect(posted).toHaveLength(3);
      expect(JSON.stringify([posted, core.calls("terminal.read")])).not.toContain("work-mac");
    } finally {
      fwd.stop();
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers blocked child alerts to live supervisor parent and escalates only parent or orphaned child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-herdr-parent-"));
    const allowedDir = join(dir, "repo");
    mkdirSync(allowedDir, { recursive: true });
    const cfg = Config.parse({
      schema_version: 2,
      node: { id: "work-mac" },
      host_tools: {
        herdr: {
          enabled: true,
          allowed_roots: [allowedDir],
          forward: { enabled: true, inbox_url: "https://inbox.example.com", dwell: "0s" },
        },
      },
    });
    const posted: InboxForwardPayload[] = [];
    const fwd = createHerdrForwarder({
      cfg,
      stateDir: join(dir, ".state"),
      env: { AGENT_INBOX_TOKEN: "tok-secret" },
      dwellMs: 0,
      useSpool: false,
      fetch: (async (_url, init) => {
        posted.push(JSON.parse(String(init?.body)) as InboxForwardPayload);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    try {
      await fwd.start();
      const child = {
        name: "child-worker",
        pane_id: "t4k",
        parent: "t21",
        agent_status: "blocked",
        status_kind: "permission" as const,
        status_ms: 5000,
        turn: 2,
        cwd: allowedDir,
        state_change_seq: 5000,
      };
      // Parent t21 is alive (done / waiting on herdr_watch): child t4k must NOT forward.
      await fwd.reconcile([
        {
          name: "supervisor",
          pane_id: "t21",
          agent_status: "done",
          cwd: allowedDir,
          state_change_seq: 1,
        },
        child,
      ]);
      expect(posted).toHaveLength(0);

      // Parent t21 blocks (asking the operator): ONLY parent t21 forwards.
      await fwd.reconcile([
        {
          name: "supervisor",
          pane_id: "t21",
          agent_status: "blocked",
          status_kind: "question",
          status_ms: 6000,
          turn: 3,
          cwd: allowedDir,
          state_change_seq: 6000,
        },
        child,
      ]);
      expect(posted.map((p) => p.herdr.pane_id)).toEqual(["t21"]);

      // Parent t21 exits: orphaned child t4k now forwards with full CAS metadata.
      await fwd.reconcile([child]);
      expect(posted.some((p) => p.kind === "blocked" && p.herdr.pane_id === "t4k")).toBe(true);
    } finally {
      fwd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
