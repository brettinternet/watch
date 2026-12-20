import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpAuditPath } from "../core/audit";
import { createRelayServer } from "../relay-server";
import { readVaultNote } from "./macos";
import { buildMacosPermissionTargets, runMacosPermissionProbes } from "./macos-permissions";
import type { CommandRunner } from "./runner";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function makeRoot(relay: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-macos-test-"));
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

async function openClient(
  primary: string,
  opts: { platform?: NodeJS.Platform; readOnly?: boolean; hostRunner?: CommandRunner } = {},
) {
  const handle = createRelayServer({
    primary,
    noSlack: true,
    ...opts,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await handle.server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

test("macos tools fail closed when disabled, on non-darwin, and omit mutations under --read-only", async () => {
  const disabledRoot = makeRoot({ macos: { enabled: false, calendar: true } });
  const c1 = await openClient(disabledRoot, { platform: "darwin" });
  const t1 = (await c1.client.listTools()).tools.map((t) => t.name);
  expect(t1).not.toContain("calendar_list");
  await c1.close();

  const enabledRoot = makeRoot({
    macos: {
      enabled: true,
      calendar: true,
      reminders: true,
      notes: true,
      mail: true,
      contacts: true,
      imessage_read: true,
      imessage_send: true,
    },
  });

  // Non-macOS platform registers zero macOS tools.
  const cLinux = await openClient(enabledRoot, { platform: "linux" });
  const tLinux = (await cLinux.client.listTools()).tools.map((t) => t.name);
  expect(tLinux).not.toContain("calendar_list");
  expect(tLinux).not.toContain("reminders_list");
  expect(tLinux).not.toContain("imessage_recent");
  await cLinux.close();

  // Read-only mode omits mutating tools while keeping read-only tools.
  const cRo = await openClient(enabledRoot, { platform: "darwin", readOnly: true });
  const tRo = (await cRo.client.listTools()).tools.map((t) => t.name);
  expect(tRo).toContain("calendar_list");
  expect(tRo).toContain("reminders_list");
  expect(tRo).toContain("mail_list");
  expect(tRo).toContain("contacts_search");
  expect(tRo).toContain("imessage_recent");
  expect(tRo).not.toContain("calendar_create");
  expect(tRo).not.toContain("reminders_add");
  expect(tRo).not.toContain("notes_append");
  expect(tRo).not.toContain("imessage_send");
  await cRo.close();
});

test("macos JXA tools invoke osascript argv-only, enforce allowlists, scrub egress, and write 0600 audit logs", async () => {
  const calls: Array<{ argv: readonly string[] }> = [];
  const runner: CommandRunner = {
    async exec(argv) {
      calls.push({ argv });
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          { name: "Jane Doe", emails: ["jane@acme.test"], phones: ["555-234-5678"] },
        ]),
        stderr: "",
      };
    },
  };

  const root = makeRoot({
    egress: {
      default_mode: "scrub_local",
      rules: [{ mcp_tools: ["mail_read"], mode: "block" }],
    },
    macos: {
      enabled: true,
      calendar: true,
      reminders: true,
      contacts: true,
      mail: true,
      imessage_send: true,
      allow_calendars: ["Work"],
      allow_reminder_lists: ["Inbox"],
    },
  });

  const { client, close } = await openClient(root, { platform: "darwin", hostRunner: runner });
  try {
    // 1. Argv-only JXA with egress scrubbing.
    const res = await client.callTool({ name: "contacts_search", arguments: { query: "Jane" } });
    expect(res.isError).toBeFalsy();
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    expect(text).not.toContain("555-234-5678");
    expect(text).not.toContain("jane@acme.test");
    expect(calls[0]!.argv[0]).toBe("/usr/bin/osascript");
    expect(calls[0]!.argv[1]).toBe("-l");
    expect(calls[0]!.argv[2]).toBe("JavaScript");
    expect(calls[0]!.argv[5]).toBe("--");
    expect(JSON.parse(calls[0]!.argv[6]!)).toEqual({ query: "Jane", limit: 20 });

    // 2. Egress block refuses before calling osascript.
    const blocked = await client.callTool({ name: "mail_read", arguments: { id: "msg-1" } });
    expect(blocked.isError).toBe(true);
    expect(calls.length).toBe(1);

    // 3. Calendar allowlist rejects unauthorized calendar before calling osascript.
    const badCal = await client.callTool({
      name: "calendar_create",
      arguments: {
        calendar: "Personal",
        title: "Test",
        start_iso: "2026-06-08T10:00:00Z",
        end_iso: "2026-06-08T11:00:00Z",
      },
    });
    expect(badCal.isError).toBe(true);
    expect((badCal.content as Array<{ text: string }>)[0]!.text).toContain("not in allowlist");
    expect(calls.length).toBe(1);

    // 4. Flag-like iMessage recipient rejected before calling osascript.
    const badMsg = await client.callTool({
      name: "imessage_send",
      arguments: { to: "--evil", text: "hi" },
    });
    expect(badMsg.isError).toBe(true);
    expect(calls.length).toBe(1);

    // 5. Mode-0600 audit log recorded all calls.
    const auditFile = mcpAuditPath(join(root, ".state"));
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const entries = readFileSync(auditFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) => JSON.parse(l) as { server: string; tool: string; ok: boolean; redactions?: number },
      );
    expect(
      entries.some(
        (e) =>
          e.server === "macos" && e.tool === "contacts_search" && e.ok && (e.redactions ?? 0) > 0,
      ),
    ).toBe(true);
    expect(entries.some((e) => e.server === "macos" && e.tool === "mail_read" && !e.ok)).toBe(true);
  } finally {
    await close();
  }
});

test("notes vault confinement blocks traversal, symlinks, and sensitive paths; iMessage query is parameterized", async () => {
  const vault = mkdtempSync(join(tmpdir(), "watch-vault-"));
  const outside = mkdtempSync(join(tmpdir(), "watch-outside-"));
  cleanup.push(vault, outside);

  writeFileSync(join(vault, "safe.md"), "# Safe Note\nHello");
  writeFileSync(join(vault, ".env"), "SECRET=1");
  writeFileSync(join(outside, "secret.md"), "TOP SECRET");
  symlinkSync(join(outside, "secret.md"), join(vault, "escape.md"));

  expect(await readVaultNote(vault, "safe.md")).toContain("Hello");
  await expect(readVaultNote(vault, "../secret.md")).rejects.toThrow(/escapes/i);
  await expect(readVaultNote(vault, "/etc/passwd")).rejects.toThrow(/Invalid relative/i);
  await expect(readVaultNote(vault, "escape.md")).rejects.toThrow(/Symlink/i);
  await expect(readVaultNote(vault, ".env")).rejects.toThrow(/sensitive/i);

  // Create a synthetic Messages chat.db and verify parameterized SQL query.
  const chatDb = join(outside, "chat.db");
  const db = new Database(chatDb, { create: true });
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER, is_from_me INTEGER, date INTEGER, text TEXT);
    INSERT INTO handle (ROWID, id) VALUES (1, '+15550001111');
    INSERT INTO message (ROWID, handle_id, is_from_me, date, text) VALUES (1, 1, 0, 700000000000000000, 'Deploy ready');
  `);
  db.close();

  const root = makeRoot({
    macos: { enabled: true, imessage_read: true, chat_db_path: chatDb },
  });
  const { client, close } = await openClient(root, { platform: "darwin" });
  try {
    const res = await client.callTool({
      name: "imessage_recent",
      arguments: { query: "' OR 1=1 --" },
    });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse((res.content as Array<{ text: string }>)[0]!.text)).toEqual([]);

    const ok = await client.callTool({
      name: "imessage_recent",
      arguments: { query: "deploy" },
    });
    const rows = JSON.parse((ok.content as Array<{ text: string }>)[0]!.text) as Array<{
      text: string;
    }>;
    expect(rows.length).toBe(1);
    expect(rows[0]!.text).toBe("Deploy ready");
  } finally {
    await close();
  }
});

test("macos TCC permission probes classify granted/denied/missing and fail closed on non-darwin", async () => {
  const vault = mkdtempSync(join(tmpdir(), "watch-perm-vault-"));
  cleanup.push(vault);
  const targets = buildMacosPermissionTargets(
    { calendar: true, reminders: true, notes_vault_dir: vault, imessage_read: true },
    { chatDbPath: join(vault, "missing-chat.db") },
  );
  expect(targets.map((t) => t.id)).toEqual([
    "calendar",
    "reminders",
    "imessage_read",
    "notes_vault",
  ]);

  await expect(runMacosPermissionProbes(targets, { platform: "linux" })).rejects.toThrow(
    /only supported on macOS/i,
  );

  let idx = 0;
  const runner: CommandRunner = {
    async exec() {
      idx += 1;
      if (idx === 1) return { exitCode: 0, stdout: JSON.stringify({ count: 3 }), stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "Not authorized to send Apple events (-1743)" };
    },
  };
  const results = await runMacosPermissionProbes(targets, { platform: "darwin", runner });
  expect(results.find((r) => r.id === "calendar")?.status).toBe("granted");
  expect(results.find((r) => r.id === "reminders")?.status).toBe("denied");
  expect(results.find((r) => r.id === "imessage_read")?.status).toBe("missing");
  expect(results.find((r) => r.id === "notes_vault")?.status).toBe("granted");
});
