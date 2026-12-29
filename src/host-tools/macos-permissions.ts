#!/usr/bin/env bun
/**
 * Trigger and verify macOS TCC (Automation, Files & Folders, Full Disk Access)
 * permissions for enabled `relay.macos` integrations ahead of time (`task macos:permissions`).
 * Strictly read-only, non-destructive JXA count probes (never returns personal content).
 * Also reports the relay daemon's follow-up sweep grants, which belong to the signed relay
 * bundle rather than this terminal, naming exactly what to grant to which bundle.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../core/config";
import { relayGrantFindings } from "../core/relay-service";
import type { MacosConfig } from "./macos";
import "./registry";
import { bunCommandRunner, type CommandRunner, runJxa } from "./runner";
import { resolveStreaksDbPath, type StreaksConfig } from "./streaks";

export type PermissionStatus = "granted" | "denied" | "missing" | "error";
export type PermissionKind = "automation" | "full_disk_access" | "files_and_folders" | "shortcuts";

export interface PermissionTarget {
  id: string;
  label: string;
  kind: PermissionKind;
  app?: string;
  script?: string;
  path?: string;
  sqlProbe?: string;
  shortcuts?: string[];
}

export interface PermissionProbeResult {
  id: string;
  label: string;
  kind: PermissionKind;
  status: PermissionStatus;
  detail: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 60_000;

const JXA_PROBES: Record<string, { app: string; label: string; script: string }> = {
  calendar: {
    app: "Calendar",
    label: "Calendar (Automation)",
    script: `function run() { const app = Application("Calendar"); return JSON.stringify({ count: app.calendars.length }); }`,
  },
  reminders: {
    app: "Reminders",
    label: "Reminders (Automation)",
    script: `function run() { const app = Application("Reminders"); return JSON.stringify({ count: app.lists.length }); }`,
  },
  contacts: {
    app: "Contacts",
    label: "Contacts (Automation)",
    script: `function run() { const app = Application("Contacts"); const count = app.people.length; if (count > 0) Boolean(app.people[0].name()); return JSON.stringify({ count }); }`,
  },
  notes: {
    app: "Notes",
    label: "Notes (Automation)",
    script: `function run() { const app = Application("Notes"); return JSON.stringify({ count: app.folders.length }); }`,
  },
  mail: {
    app: "Mail",
    label: "Mail (Automation)",
    script: `function run() { const app = Application("Mail"); return JSON.stringify({ count: app.accounts.length }); }`,
  },
  messages: {
    app: "Messages",
    label: "Messages (Automation)",
    script: `function run() { const app = Application("Messages"); return JSON.stringify({ count: app.services.length }); }`,
  },
};

export function buildMacosPermissionTargets(
  config: Partial<MacosConfig> | undefined,
  options: { includeAll?: boolean; chatDbPath?: string; streaks?: Partial<StreaksConfig> } = {},
): PermissionTarget[] {
  const includeAll = options.includeAll ?? false;
  const chatDbPath =
    options.chatDbPath ?? config?.chat_db_path ?? join(homedir(), "Library", "Messages", "chat.db");
  const targets: PermissionTarget[] = [];

  const automationKeys: Array<{ key: keyof typeof JXA_PROBES; enabled: boolean }> = [
    { key: "calendar", enabled: Boolean(config?.calendar) },
    { key: "reminders", enabled: Boolean(config?.reminders) },
    { key: "contacts", enabled: Boolean(config?.contacts) },
    { key: "notes", enabled: Boolean(config?.notes) },
    { key: "mail", enabled: Boolean(config?.mail) },
    { key: "messages", enabled: Boolean(config?.imessage_send) },
  ];

  for (const item of automationKeys) {
    if (!includeAll && !item.enabled) continue;
    const spec = JXA_PROBES[item.key];
    if (!spec) continue;
    targets.push({
      id: item.key,
      label: spec.label,
      kind: "automation",
      app: spec.app,
      script: spec.script,
    });
  }

  if (includeAll || config?.imessage_read) {
    targets.push({
      id: "imessage_read",
      label: "Messages chat.db (Full Disk Access)",
      kind: "full_disk_access",
      path: chatDbPath,
    });
  }

  if (config?.notes_vault_dir) {
    targets.push({
      id: "notes_vault",
      label: "Notes Vault (Files & Folders)",
      kind: "files_and_folders",
      path: config.notes_vault_dir,
    });
  }

  if (options.streaks?.enabled) {
    targets.push({
      id: "streaks_db",
      label: "Streaks SQLite (Full Disk Access)",
      kind: "full_disk_access",
      path: resolveStreaksDbPath(options.streaks),
      sqlProbe: "SELECT 1 FROM ZTASK LIMIT 1",
    });
    if (options.streaks.allow_writes) {
      const configuredShortcuts = Object.values(options.streaks.shortcuts ?? {}).filter(
        (s): s is string => typeof s === "string" && s.trim().length > 0,
      );
      if (configuredShortcuts.length > 0) {
        targets.push({
          id: "streaks_shortcuts",
          label: "Streaks Shortcuts (Write Wrappers)",
          kind: "shortcuts",
          shortcuts: configuredShortcuts,
        });
      }
    }
  }

  return targets;
}

function classifyJxaError(message: string): { status: PermissionStatus; detail: string } {
  if (/-1743\b|not authorized|not permitted|permission denied/i.test(message)) {
    return {
      status: "denied",
      detail: `${message} (enable in System Settings > Privacy & Security > Automation)`,
    };
  }
  if (/timed out/i.test(message)) {
    return {
      status: "error",
      detail: `${message} (prompt may be waiting for approval; re-run and click Allow)`,
    };
  }
  return { status: "error", detail: message };
}

function probeSqliteDb(target: PermissionTarget): PermissionProbeResult {
  const dbPath = target.path!;
  const sql = target.sqlProbe ?? "SELECT 1 FROM message LIMIT 1";
  const base = {
    id: target.id,
    label: target.label,
    kind: "full_disk_access" as const,
  };
  if (!existsSync(dbPath)) {
    return { ...base, status: "missing", detail: `${dbPath} not found` };
  }
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.prepare(sql).get();
    return { ...base, status: "granted", detail: `${target.id} readable` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/EPERM|not permitted|unable to open|authorization denied|access/i.test(msg)) {
      return {
        ...base,
        status: "denied",
        detail:
          "Full Disk Access required (System Settings > Privacy & Security > Full Disk Access)",
      };
    }
    return { ...base, status: "error", detail: msg };
  } finally {
    db?.close();
  }
}

async function probeShortcuts(
  runner: CommandRunner,
  target: PermissionTarget,
  timeoutMs: number,
): Promise<PermissionProbeResult> {
  const base = {
    id: target.id,
    label: target.label,
    kind: "shortcuts" as const,
  };
  const expected = target.shortcuts ?? [];
  try {
    const res = await runner.exec(["/usr/bin/shortcuts", "list"], { timeoutMs });
    if (res.exitCode !== 0) {
      return {
        ...base,
        status: "error",
        detail: res.stderr.trim().slice(0, 200) || `shortcuts list exited ${res.exitCode}`,
      };
    }
    const installed = new Set(
      res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const missing = expected.filter((name) => !installed.has(name.trim()));
    if (missing.length > 0) {
      return {
        ...base,
        status: "missing",
        detail: `missing shortcut(s): ${missing.join(", ")}`,
      };
    }
    return { ...base, status: "granted", detail: `${expected.length} shortcut(s) installed` };
  } catch (error) {
    return {
      ...base,
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function probeVaultDir(vaultDir: string): Promise<PermissionProbeResult> {
  const base = {
    id: "notes_vault",
    label: "Notes Vault (Files & Folders)",
    kind: "files_and_folders" as const,
  };
  if (!existsSync(vaultDir)) {
    return { ...base, status: "missing", detail: `${vaultDir} not found` };
  }
  try {
    const entries = await readdir(vaultDir);
    return { ...base, status: "granted", detail: `${entries.length} entries readable` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/EPERM|EACCES|not permitted|permission denied/i.test(msg)) {
      return {
        ...base,
        status: "denied",
        detail:
          "Files & Folders permission required (System Settings > Privacy & Security > Files and Folders)",
      };
    }
    return { ...base, status: "error", detail: msg };
  }
}

export async function runMacosPermissionProbes(
  targets: readonly PermissionTarget[],
  options: {
    platform?: NodeJS.Platform;
    runner?: CommandRunner;
    timeoutMs?: number;
  } = {},
): Promise<PermissionProbeResult[]> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error("macOS TCC permission probes are only supported on macOS (darwin)");
  }
  const runner = options.runner ?? bunCommandRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const results: PermissionProbeResult[] = [];

  for (const target of targets) {
    if (target.kind === "automation" && target.script) {
      try {
        const res = await runJxa<{ count?: number }>(runner, target.script, {}, timeoutMs);
        results.push({
          id: target.id,
          label: target.label,
          kind: target.kind,
          status: "granted",
          detail: `count=${res?.count ?? 0}`,
        });
      } catch (err) {
        const classified = classifyJxaError(err instanceof Error ? err.message : String(err));
        results.push({
          id: target.id,
          label: target.label,
          kind: target.kind,
          ...classified,
        });
      }
    } else if (target.kind === "full_disk_access" && target.path) {
      results.push(probeSqliteDb(target));
    } else if (target.kind === "files_and_folders" && target.path) {
      results.push(await probeVaultDir(target.path));
    } else if (target.kind === "shortcuts") {
      results.push(await probeShortcuts(runner, target, timeoutMs));
    }
  }
  return results;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let root = process.cwd();
  let includeAll = false;
  let jsonOut = false;
  for (const arg of args) {
    if (arg === "--all") includeAll = true;
    else if (arg === "--json") jsonOut = true;
    else if (!arg.startsWith("-")) root = resolve(arg);
  }

  if (process.platform !== "darwin") {
    console.error("macos:permissions is only supported on macOS (darwin).");
    process.exit(1);
  }

  const cfg = loadConfig(root);
  const targets = buildMacosPermissionTargets(cfg.host_tools.macos, {
    includeAll,
    streaks: cfg.host_tools.streaks,
  });
  const relay = relayGrantFindings(root, cfg.host_tools);
  if (targets.length === 0 && relay.length === 0) {
    console.log(
      "No relay.macos integrations or host_tools.followups sweeps enabled (pass --all to probe all macOS targets).",
    );
    process.exit(0);
  }

  const results = targets.length ? await runMacosPermissionProbes(targets) : [];
  if (jsonOut) {
    console.log(JSON.stringify({ probes: results, relay_daemon: relay }, null, 2));
  } else {
    for (const r of results) {
      console.log(`[${r.status.toUpperCase()}] ${r.label}: ${r.detail}`);
    }
    for (const f of relay) {
      console.log(`[${f.status === "ok" ? "OK" : "MISSING"}] ${f.name}: ${f.detail}`);
    }
  }
  const hasFailure =
    results.some((r) => r.status === "denied" || r.status === "error") ||
    relay.some((f) => f.status !== "ok");
  process.exit(hasFailure ? 1 : 0);
}
