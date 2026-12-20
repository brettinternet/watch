import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpAuditPath } from "../core/audit";
import { Config } from "../core/config";
import { openSpool } from "../core/spool";
import {
  createPresenceReporter,
  probeDeskPresence,
  probeLinuxDeskPresence,
  probeMacosDeskPresence,
} from "./presence";
import type { CommandRunner } from "./runner";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

test("probeMacosDeskPresence invokes ioreg argv-only and reports active, away (idle/locked), and fail-open", async () => {
  const seen: string[][] = [];
  const makeRunner = (hidNs: string | null, locked: "Yes" | "No"): CommandRunner => ({
    async exec(argv) {
      seen.push([...argv]);
      if (argv.includes("HIDIdleTime")) {
        return {
          exitCode: 0,
          stdout: hidNs !== null ? `"HIDIdleTime" = ${hidNs}\n` : "",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: `"IOConsoleLocked" = ${locked}\n`, stderr: "" };
    },
  });

  // Active: 12s idle, unlocked
  const active = await probeMacosDeskPresence(makeRunner("12000000000", "No"), 300);
  expect(active).toEqual({ state: "active", idle_seconds: 12 });
  expect(seen[0]![0]).toBe("ioreg");

  // Away: locked
  const locked = await probeMacosDeskPresence(makeRunner("5000000000", "Yes"), 300);
  expect(locked).toEqual({ state: "away", idle_seconds: 5 });

  // Away: idle >= threshold
  const idle = await probeMacosDeskPresence(makeRunner("400000000000", "No"), 300);
  expect(idle).toEqual({ state: "away", idle_seconds: 400 });

  // Fail-open to away when ioreg output is missing
  const missing = await probeMacosDeskPresence(makeRunner(null, "No"), 300);
  expect(missing).toEqual({ state: "away", idle_seconds: 300 });
});

test("probeLinuxDeskPresence invokes loginctl argv-only, rejects flag-like session IDs, and reports active/away", async () => {
  const seen: string[][] = [];
  const nowMs = 1_700_000_000_000;

  const activeRunner: CommandRunner = {
    async exec(argv) {
      seen.push([...argv]);
      if (argv[1] === "list-sessions") {
        return { exitCode: 0, stdout: "--evil 1000 user seat0\n  2 1000 user seat0\n", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: "Active=yes\nIdleHint=no\nIdleSinceHint=0\nLockedHint=no\n",
        stderr: "",
      };
    },
  };

  const active = await probeLinuxDeskPresence(activeRunner, 300, () => nowMs);
  expect(active).toEqual({ state: "active", idle_seconds: 0 });
  // Must have skipped flag-like "--evil" session ID and queried only "2".
  expect(seen.filter((a) => a[1] === "show-session").map((a) => a[2])).toEqual(["2"]);

  const idleRunner: CommandRunner = {
    async exec(argv) {
      if (argv[1] === "list-sessions") {
        return { exitCode: 0, stdout: "c1 1000 user seat0\n", stderr: "" };
      }
      const sinceUs = (nowMs - 420_000) * 1_000;
      return {
        exitCode: 0,
        stdout: `Active=yes\nIdleHint=yes\nIdleSinceHint=${sinceUs}\nLockedHint=no\n`,
        stderr: "",
      };
    },
  };

  const away = await probeLinuxDeskPresence(idleRunner, 300, () => nowMs);
  expect(away).toEqual({ state: "away", idle_seconds: 420 });

  // Unsupported platform fails open to away without spawning.
  const other = await probeDeskPresence({ platform: "win32", idleThresholdSeconds: 180 });
  expect(other).toEqual({ state: "away", idle_seconds: 180 });
});

test("presence reporter pushes minimal payload through SQLite spool with idempotency, replay, and zero secret leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-presence-test-"));
  cleanup.push(dir);
  const stateDir = join(dir, ".state");
  const token = "synthetic-presence-token-9876543210";

  const cfg = Config.parse({
    version: 1,
    llm: { agent: "claude" },
    categories: { ops: "Ops" },
    notify: {},
    sources: {},
    relay: {
      host: "work-mac",
      presence: {
        enabled: true,
        inbox_url: "https://agent.example.test",
        interval: "60s",
        idle_threshold: "5m",
        ttl: "3m",
      },
    },
  });

  const runner: CommandRunner = {
    async exec(argv) {
      if (argv.includes("HIDIdleTime")) {
        return { exitCode: 0, stdout: '"HIDIdleTime" = 30000000000\n', stderr: "" };
      }
      return { exitCode: 0, stdout: '"IOConsoleLocked" = No\n', stderr: "" };
    },
  };

  let failFirst = true;
  let clock = 1_700_000_040_000;
  const delivered: Array<Record<string, unknown>> = [];
  const errors: string[] = [];

  const spool = openSpool(join(stateDir, "spool.sqlite"));
  const reporter = createPresenceReporter({
    cfg,
    stateDir,
    platform: "darwin",
    token,
    spool,
    runner,
    now: () => clock,
    onError: (msg) => errors.push(msg),
    fetch: (async (_url: string, init?: RequestInit) => {
      if (failFirst) {
        failFirst = false;
        return new Response(`upstream error ${token}`, { status: 503 });
      }
      delivered.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });

  try {
    // 1. Transient 503 leaves event in spool and redacts token in error/audit.
    const p1 = await reporter.reportOnce();
    expect(Object.keys(p1).sort()).toEqual([
      "idempotency_key",
      "idle_seconds",
      "kind",
      "node_id",
      "state",
      "tags",
      "ttl_seconds",
    ]);
    expect(p1.state).toBe("active");
    expect(p1.idle_seconds).toBe(30);
    expect(spool.stats().pending).toBe(1);
    expect(errors.join(" ")).not.toContain(token);

    // 2. Advancing to the next 60s bucket replays the spooled event and delivers the new heartbeat.
    clock += 60_000;
    const p2 = await reporter.reportOnce();
    expect(p2.idempotency_key).not.toBe(p1.idempotency_key); // crossed 60s bucket boundary
    expect(delivered.length).toBe(2);
    expect(delivered[0]!.idempotency_key).toBe(p1.idempotency_key);
    expect(spool.stats().pending).toBe(0);

    // 3. Same-bucket call does not insert a duplicate event.
    await reporter.reportOnce();
    expect(delivered.length).toBe(2);

    // 4. Mode-0600 audit log has zero token leakage.
    const auditFile = mcpAuditPath(stateDir);
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const auditRaw = readFileSync(auditFile, "utf8");
    expect(auditRaw).not.toContain(token);
  } finally {
    reporter.stop();
    spool.close();
  }
});
