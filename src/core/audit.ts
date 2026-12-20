import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { EgressMode } from "./config";

const DAY_MS = 86_400_000;

export const MCP_AUDIT_MAX_BYTES = 2 * 1024 * 1024;
export const MCP_AUDIT_RETENTION_DAYS = 30;

export type McpAuditEntry = {
  at: string;
  server: string;
  tool: string;
  ok: boolean;
  duration_ms: number;
  client?: string;
  item_key?: string;
  draft_id?: string;
  kind?: string;
  source?: string;
  egress_mode?: EgressMode;
  redactions?: number;
  error?: string;
};

export const mcpAuditPath = (stateDir: string): string => join(stateDir, "mcp-audit.jsonl");

function parseAuditLine(line: string): { entry: McpAuditEntry; ts: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const entry = parsed as McpAuditEntry;
    if (typeof entry.at !== "string") return undefined;
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts)) return undefined;
    return { entry, ts };
  } catch {
    return undefined;
  }
}

/** Atomically rewrites `path` keeping only valid audit entries within `retentionDays` of `now`. */
export function pruneAuditLog(
  path: string,
  now = Date.now(),
  retentionDays = MCP_AUDIT_RETENTION_DAYS,
): { kept: number; dropped: number } {
  if (!existsSync(path)) return { kept: 0, dropped: 0 };
  const cutoff = now - retentionDays * DAY_MS;
  const keptLines: string[] = [];
  let dropped = 0;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = parseAuditLine(line);
    if (parsed && parsed.ts >= cutoff) keptLines.push(line);
    else dropped++;
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, keptLines.length ? `${keptLines.join("\n")}\n` : "", { mode: 0o600 });
  renameSync(tmp, path);
  return { kept: keptLines.length, dropped };
}

/** Appends a mode-0600 structured audit line to `.state/mcp-audit.jsonl`, pruning when oversized. */
export function appendAuditLog(
  path: string,
  entry: McpAuditEntry,
  opts: { now?: number; maxBytes?: number; retentionDays?: number } = {},
): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  const maxBytes = opts.maxBytes ?? MCP_AUDIT_MAX_BYTES;
  if (statSync(path).size > maxBytes) {
    pruneAuditLog(path, opts.now ?? Date.now(), opts.retentionDays ?? MCP_AUDIT_RETENTION_DAYS);
    return true;
  }
  return false;
}
