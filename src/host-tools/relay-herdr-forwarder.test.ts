import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../core/config";
import { createHerdrForwarder, type HerdrRunner, type InboxForwardPayload } from "./herdr";
import { type McpAuditEntry, mcpAuditPath } from "../core/relay-mcp";

function baseConfig(
  allowedRoots: string[],
  egressMode?: "allow" | "scrub_local" | "metadata_only",
) {
  return Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "fyi" },
    notify: {},
    relay: {
      host: "work-a",
      herdr: {
        enabled: true,
        session: "default",
        allowed_roots: allowedRoots,
        ignore_focused: true,
        forward: {
          enabled: true,
          inbox_url: "https://inbox.example.com",
          token_env: "AGENT_INBOX_TOKEN",
          dwell: "60s",
        },
      },
      ...(egressMode
        ? {
            egress: {
              default_mode: egressMode,
              custom_patterns: ["SECRET-[0-9]+"],
            },
          }
        : {}),
    },
  });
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
    const runner: HerdrRunner = async (argv) => {
      if (argv.includes("read")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: {
              read: {
                pane_id: argv[4],
                text: "Deploy failed with SECRET-987654 and token synthetic-inbox-token-0123456789\n",
              },
            },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
    };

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
      cfg: baseConfig([allowedDir], "scrub_local"),
      stateDir,
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 35,
      socketPath: "/nonexistent/not-started.sock",
      run: runner,
      fetch: fakeFetch,
    });

    try {
      // Mark active without connecting socket (we drive reconcile directly).
      await fwd.start();

      // 1. Ignores idle/working/done/focused panes completely.
      await fwd.reconcile([
        {
          name: "a1",
          pane_id: "w1:p1",
          agent_status: "idle",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
        {
          name: "a2",
          pane_id: "w1:p2",
          agent_status: "working",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
        {
          name: "a3",
          pane_id: "w1:p3",
          agent_status: "done",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 1,
        },
        {
          name: "a4",
          pane_id: "w1:p4",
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
          pane_id: "w1:p5",
          tab_id: "w1:t1",
          workspace_id: "w1",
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
          pane_id: "w1:p5",
          tab_id: "w1:t1",
          workspace_id: "w1",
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
          pane_id: "w1:p6",
          tab_id: "w1:t2",
          workspace_id: "w1",
          agent_status: "blocked",
          focused: false,
          cwd: allowedDir,
          state_change_seq: 4,
        },
        {
          name: "private",
          pane_id: "w1:p7",
          tab_id: "w1:t2",
          workspace_id: "w1",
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

      const deployEvt = posted.find((p) => p.body.herdr.pane_id === "w1:p6")?.body;
      const privateEvt = posted.find((p) => p.body.herdr.pane_id === "w1:p7")?.body;
      expect(deployEvt).toMatchObject({
        kind: "blocked",
        urgency: "high",
        project: "herdr:work-a",
        idempotency_key: "herdr:work-a:w1:p6:4",
        herdr: {
          machine: "work-a",
          agent: "deploy",
          pane_id: "w1:p6",
          tab_id: "w1:t2",
          workspace_id: "w1",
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
          pane_id: "w1:p6",
          tab_id: "w1:t2",
          workspace_id: "w1",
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
      expect(resolved.sort()).toEqual(["w1:p6", "w1:p7"]);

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
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("subscribes to Herdr Unix socket events including focus notifications and triggers reconcile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-herdr-sock-"));
    const allowedDir = join(dir, "allowed");
    mkdirSync(allowedDir, { recursive: true });
    const sockPath = join(dir, "herdr.sock");

    const receivedSubs: Array<Record<string, string>> = [];
    const clients: net.Socket[] = [];
    const server = net.createServer((sock) => {
      clients.push(sock);
      sock.on("data", (buf) => {
        for (const line of buf.toString("utf8").split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const req = JSON.parse(trimmed) as {
            id: string;
            params?: { subscriptions?: Array<Record<string, string>> };
          };
          if (req.params?.subscriptions) receivedSubs.push(...req.params.subscriptions);
          sock.write(
            `${JSON.stringify({ id: req.id, result: { type: "subscription_started" } })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    let agentStatus = "working";
    const posted: InboxForwardPayload[] = [];
    const runner: HerdrRunner = async (argv) => {
      if (argv.includes("list")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  name: "worker-1",
                  pane_id: "w1:p1",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  agent_status: agentStatus,
                  focused: false,
                  cwd: allowedDir,
                  state_change_seq: agentStatus === "blocked" ? 2 : 1,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ result: { read: { pane_id: "w1:p1", text: "Need approval\n" } } }),
        stderr: "",
      };
    };

    const fakeFetch: typeof fetch = (async (_input, init) => {
      posted.push(JSON.parse(String(init?.body)) as InboxForwardPayload);
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as typeof fetch;

    const fwd = createHerdrForwarder({
      cfg: baseConfig([allowedDir]),
      stateDir: join(dir, ".state"),
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 0,
      socketPath: sockPath,
      run: runner,
      fetch: fakeFetch,
    });

    try {
      await fwd.start();
      const deadline = Date.now() + 2000;
      while (receivedSubs.length === 0 && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      expect(receivedSubs).toContainEqual({ type: "pane.agent_status_changed", pane_id: "w1:p1" });
      expect(receivedSubs).toContainEqual({ type: "pane.focused" });
      expect(receivedSubs).toContainEqual({ type: "tab.focused" });
      expect(receivedSubs).toContainEqual({ type: "workspace.focused" });

      agentStatus = "blocked";
      for (const c of clients) {
        c.write(
          `${JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "w1:p1" } })}\n`,
        );
      }
      const postDeadline = Date.now() + 2000;
      while (posted.length === 0 && Date.now() < postDeadline) {
        await Bun.sleep(10);
      }
      expect(posted).toHaveLength(1);
      expect(posted[0]?.kind).toBe("blocked");
    } finally {
      fwd.stop();
      for (const c of clients) c.destroy();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BL-37: tracks working duration, suppresses short turns, cancels on focus, and spools long completions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-herdr-bl37-"));
    const allowedDir = join(dir, "allowed");
    const stateDir = join(dir, ".state");
    mkdirSync(allowedDir, { recursive: true });

    const posted: InboxForwardPayload[] = [];
    const runner: HerdrRunner = async (argv) => {
      if (argv.includes("read")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: { read: { pane_id: "w1:p9", text: "Build green; call 555-234-5678\n" } },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ result: { agents: [] } }), stderr: "" };
    };

    const fakeFetch: typeof fetch = (async (_input, init) => {
      posted.push(JSON.parse(String(init?.body)) as InboxForwardPayload);
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as typeof fetch;

    let clock = 1_700_000_000_000;
    const fwd = createHerdrForwarder({
      cfg: baseConfig([allowedDir], "scrub_local"),
      stateDir,
      env: { AGENT_INBOX_TOKEN: "synthetic-inbox-token-0123456789" },
      dwellMs: 40,
      forwardLongCompletions: true,
      minWorkingMs: 300_000,
      useSpool: true,
      now: () => clock,
      run: runner,
      fetch: fakeFetch,
    });

    try {
      await fwd.start();

      // 1. Short working turn (60s < 300s) -> suppressed (0 network calls).
      await fwd.reconcile([
        {
          name: "short-job",
          pane_id: "w1:p8",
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
          pane_id: "w1:p8",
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
          pane_id: "w1:p9",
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
          pane_id: "w1:p9",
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
          pane_id: "w1:p9",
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
          pane_id: "w1:p9",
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
          pane_id: "w1:p9",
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
    } finally {
      fwd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
