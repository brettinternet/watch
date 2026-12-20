import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpAuditPath } from "../core/audit";
import { createRelayServer } from "../relay-server";
import type { CommandRunner } from "./runner";
import { validatePushoverTag, validateTellUrl } from "./tell";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function makeRoot(relay: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-tell-test-"));
  cleanup.push(dir);
  writeFileSync(
    join(dir, "triage.yaml"),
    JSON.stringify(
      {
        version: 1,
        llm: { agent: "claude" },
        categories: { ops: "Ops" },
        notify: {},
        sources: {},
        relay,
      },
      null,
      2,
    ),
  );
  return dir;
}

test("tell validators reject unsafe URLs and flag-like Pushover tags", () => {
  expect(validateTellUrl("https://acme.test/alert")).toBe("https://acme.test/alert");
  expect(validateTellUrl("javascript:alert(1)")).toBeNull();
  expect(validateTellUrl("file:///etc/passwd")).toBeNull();
  expect(validateTellUrl("https://acme.test/a\nb")).toBeNull();

  expect(validatePushoverTag("deploy_alert-1")).toBe("deploy_alert-1");
  expect(validatePushoverTag("--flag")).toBeNull();
  expect(validatePushoverTag("bad tag")).toBeNull();
});

test("tell_notify fails closed when disabled or --read-only, runs argv-only with egress scrubbing and 0600 audit", async () => {
  const disabledRoot = makeRoot({ tell: { enabled: false } });
  const h1 = createRelayServer({ primary: disabledRoot, noSlack: true });
  const [ct1, st1] = InMemoryTransport.createLinkedPair();
  await h1.server.connect(st1);
  const c1 = new Client({ name: "t", version: "1" });
  await c1.connect(ct1);
  expect((await c1.listTools()).tools.map((t) => t.name)).not.toContain("tell_notify");
  await c1.close();
  await h1.close();

  const calls: Array<{ argv: readonly string[]; stdin?: string }> = [];
  const runner: CommandRunner = {
    async exec(argv, opts) {
      calls.push({ argv, stdin: opts?.stdin });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ outcome: "accepted", route: "desktop" }),
        stderr: "",
      };
    },
  };

  const enabledRoot = makeRoot({
    egress: { default_mode: "scrub_local" },
    tell: { enabled: true, default_level: "high" },
  });

  // Read-only mode omits tell_notify.
  const hRo = createRelayServer({
    primary: enabledRoot,
    noSlack: true,
    readOnly: true,
    hostRunner: runner,
  });
  const [ctRo, stRo] = InMemoryTransport.createLinkedPair();
  await hRo.server.connect(stRo);
  const cRo = new Client({ name: "t", version: "1" });
  await cRo.connect(ctRo);
  expect((await cRo.listTools()).tools.map((t) => t.name)).not.toContain("tell_notify");
  await cRo.close();
  await hRo.close();

  const h2 = createRelayServer({ primary: enabledRoot, noSlack: true, hostRunner: runner });
  const [ct2, st2] = InMemoryTransport.createLinkedPair();
  await h2.server.connect(st2);
  const c2 = new Client({ name: "t", version: "1" });
  await c2.connect(ct2);
  try {
    const res = await c2.callTool({
      name: "tell_notify",
      arguments: {
        title: "Alert for 555-234-5678",
        body: "Call jane@acme.test now",
        url: "https://acme.test/incident/1",
        pushover_tag: "inc-1",
      },
    });
    expect(res.isError).toBeFalsy();
    expect(calls.length).toBe(1);
    expect(calls[0]!.argv[0]).toBe("tell");
    expect(calls[0]!.argv).toContain("--level");
    expect(calls[0]!.argv).toContain("high");
    expect(calls[0]!.argv.at(-1)).toBe("-");
    // Egress scrubbed title & stdin body before invoking tell.
    expect(calls[0]!.argv.join(" ")).not.toContain("555-234-5678");
    expect(calls[0]!.stdin).not.toContain("jane@acme.test");

    // Rejects invalid URL without spawning tell.
    const bad = await c2.callTool({
      name: "tell_notify",
      arguments: { body: "hi", url: "javascript:alert(1)" },
    });
    expect(bad.isError).toBe(true);
    expect(calls.length).toBe(1);

    const auditFile = mcpAuditPath(join(enabledRoot, ".state"));
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const entries = readFileSync(auditFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { server: string; tool: string; ok: boolean });
    expect(entries.some((e) => e.server === "tell" && e.tool === "tell_notify" && e.ok)).toBe(true);
  } finally {
    await c2.close();
    await h2.close();
  }
});
