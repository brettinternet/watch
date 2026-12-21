/**
 * Durable owner-only (0600) SQLite WAL spool for outbound Agent Inbox events.
 * Survives sleep, network drops, and process restarts; replays in strict `seq` order
 * with deterministic idempotency keys, exponential backoff, bounded retention
 * (`spool_max_events`), and unreachable-window tracking for emergency Tell passthrough.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UpstreamConfig } from "./config";
import { redactSecret, relayInboxUrl, relayToken, relayTokenEnvName, safeRelayUrl } from "./relay";

export const DEFAULT_SPOOL_MAX_EVENTS = 5_000;
export const DEFAULT_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_BACKOFF_MAX_MS = 3_600_000;

export const spoolPath = (root: string): string => join(root, ".state", "spool.sqlite");

export type SpoolRow = {
  seq: number;
  idempotency_key: string;
  event_json: string;
  created_at_ms: number;
  attempts: number;
  next_retry_ms: number;
  delivered_at_ms: number | null;
  passthrough_notified_at_ms: number | null;
};

export type EnqueueResult = {
  inserted: boolean;
  seq: number;
  dropped: number;
};

export type DrainOpts = {
  endpoint: string;
  token: string;
  timeoutMs?: number;
  now?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
};

export type DrainResult = {
  delivered: number;
  pending: number;
  deferred: number;
  failed: boolean;
  error?: string;
  unreachableSinceMs?: number;
};

export type SpoolStats = {
  pending: number;
  delivered: number;
  total: number;
  oldestPendingMs?: number;
  unreachableSinceMs?: number;
};

export function computeBackoffMs(
  attempts: number,
  baseMs = DEFAULT_BACKOFF_BASE_MS,
  maxMs = DEFAULT_BACKOFF_MAX_MS,
): number {
  const exp = Math.max(0, attempts - 1);
  const delay = baseMs * 2 ** Math.min(exp, 30);
  return Math.min(maxMs, Math.max(baseMs, Math.floor(delay)));
}

function parseRetryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) return Math.max(0, ts - now);
  return undefined;
}

function enforceOwnerOnly(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}

export class EventSpool {
  readonly path: string;
  readonly maxEvents: number;
  private readonly db: Database;

  constructor(path: string, opts: { maxEvents?: number } = {}) {
    this.path = path;
    this.maxEvents = Math.max(1, opts.maxEvents ?? DEFAULT_SPOOL_MAX_EVENTS);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbound_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        event_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_ms INTEGER NOT NULL DEFAULT 0,
        delivered_at_ms INTEGER,
        passthrough_notified_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_outbound_pending
        ON outbound_events (delivered_at_ms, next_retry_ms, seq);
      CREATE TABLE IF NOT EXISTS spool_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    enforceOwnerOnly(this.path);
  }

  journalMode(): string {
    const row = this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode;").get();
    return row?.journal_mode ?? "";
  }

  /**
   * Persists one outbound event with its deterministic `idempotency_key`. Duplicate keys are
   * ignored. Enforces `maxEvents` bounded retention by pruning oldest delivered rows first, then
   * oldest pending rows if still over capacity.
   */
  enqueue(
    event: { idempotency_key: string } & Record<string, unknown>,
    now = Date.now(),
  ): EnqueueResult {
    const json = JSON.stringify(event);
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO outbound_events
          (idempotency_key, event_json, created_at_ms, attempts, next_retry_ms)
         VALUES (?1, ?2, ?3, 0, 0)`,
      )
      .run(event.idempotency_key, json, now);

    const inserted = res.changes > 0;
    const seqRow = this.db
      .query<{ seq: number }, [string]>(
        "SELECT seq FROM outbound_events WHERE idempotency_key = ?1",
      )
      .get(event.idempotency_key);
    const seq = seqRow?.seq ?? Number(res.lastInsertRowid);
    const dropped = inserted ? this.enforceRetention() : 0;
    enforceOwnerOnly(this.path);
    return { inserted, seq, dropped };
  }

  private enforceRetention(): number {
    const countRow = this.db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbound_events")
      .get();
    let excess = (countRow?.count ?? 0) - this.maxEvents;
    if (excess <= 0) return 0;

    let dropped = 0;
    // Prune oldest already-delivered rows first so pending events are preserved when possible.
    const delDelivered = this.db
      .query(
        `DELETE FROM outbound_events
         WHERE seq IN (
           SELECT seq FROM outbound_events
           WHERE delivered_at_ms IS NOT NULL
           ORDER BY seq ASC
           LIMIT ?1
         )`,
      )
      .run(excess);
    dropped += delDelivered.changes;
    excess -= delDelivered.changes;

    if (excess > 0) {
      const delPending = this.db
        .query(
          `DELETE FROM outbound_events
           WHERE seq IN (
             SELECT seq FROM outbound_events
             ORDER BY seq ASC
             LIMIT ?1
           )`,
        )
        .run(excess);
      dropped += delPending.changes;
    }
    return dropped;
  }

  pending(): SpoolRow[] {
    return this.db
      .query<SpoolRow, []>(
        `SELECT seq, idempotency_key, event_json, created_at_ms, attempts, next_retry_ms,
                delivered_at_ms, passthrough_notified_at_ms
         FROM outbound_events
         WHERE delivered_at_ms IS NULL
         ORDER BY seq ASC`,
      )
      .all();
  }

  pendingForPassthrough(): SpoolRow[] {
    return this.db
      .query<SpoolRow, []>(
        `SELECT seq, idempotency_key, event_json, created_at_ms, attempts, next_retry_ms,
                delivered_at_ms, passthrough_notified_at_ms
         FROM outbound_events
         WHERE delivered_at_ms IS NULL AND passthrough_notified_at_ms IS NULL
         ORDER BY seq ASC`,
      )
      .all();
  }

  markPassthroughNotified(seqs: readonly number[], now = Date.now()): void {
    if (seqs.length === 0) return;
    const stmt = this.db.query(
      "UPDATE outbound_events SET passthrough_notified_at_ms = ?1 WHERE seq = ?2",
    );
    const tx = this.db.transaction((ids: readonly number[]) => {
      for (const seq of ids) stmt.run(now, seq);
    });
    tx(seqs);
    enforceOwnerOnly(this.path);
  }

  unreachableSince(): number | undefined {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM spool_meta WHERE key = ?1")
      .get("unreachable_since_ms");
    if (!row) return undefined;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  unreachableDurationMs(now = Date.now()): number {
    const since = this.unreachableSince();
    return since !== undefined ? Math.max(0, now - since) : 0;
  }

  private setUnreachableSince(now: number): number {
    const existing = this.unreachableSince();
    if (existing !== undefined) return existing;
    this.db
      .query(
        "INSERT INTO spool_meta (key, value) VALUES ('unreachable_since_ms', ?1) ON CONFLICT(key) DO NOTHING",
      )
      .run(String(now));
    return now;
  }

  private clearUnreachableSince(): void {
    this.db.query("DELETE FROM spool_meta WHERE key = 'unreachable_since_ms'").run();
  }

  /**
   * Replays pending events strictly in `seq` order to Agent Inbox `POST /v1/events`.
   * Stops at the first event whose `next_retry_ms > now` (backoff) or on upstream failure so
   * ordering is preserved and unreachable endpoints are backed off exponentially.
   */
  async drain(opts: DrainOpts): Promise<DrainResult> {
    const now = opts.now ?? Date.now();
    const timeoutMs = opts.timeoutMs ?? 8_000;
    const baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BACKOFF_BASE_MS;
    const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_BACKOFF_MAX_MS;
    const fetchImpl = opts.fetchImpl ?? fetch;
    const target = safeRelayUrl(opts.endpoint);

    const rows = this.pending();
    let delivered = 0;
    let deferred = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.next_retry_ms > now) {
        deferred = rows.length - i;
        break;
      }

      try {
        const res = await fetchImpl(opts.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${opts.token}`,
            "Idempotency-Key": row.idempotency_key,
          },
          body: row.event_json,
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok) {
          this.db
            .query("UPDATE outbound_events SET delivered_at_ms = ?1 WHERE seq = ?2")
            .run(now, row.seq);
          this.clearUnreachableSince();
          delivered++;
          continue;
        }

        const body = await res.text().catch(() => "");
        const snippet = redactSecret(body.trim().slice(0, 200), opts.token);
        const attempts = row.attempts + 1;
        const retryAfterMs =
          res.status === 429 || res.status === 503
            ? parseRetryAfterMs(res.headers.get("retry-after"), now)
            : undefined;
        const backoffMs = Math.min(
          maxBackoffMs,
          Math.max(computeBackoffMs(attempts, baseBackoffMs, maxBackoffMs), retryAfterMs ?? 0),
        );
        this.db
          .query("UPDATE outbound_events SET attempts = ?1, next_retry_ms = ?2 WHERE seq = ?3")
          .run(attempts, now + backoffMs, row.seq);
        const unreachableSinceMs = this.setUnreachableSince(now);
        enforceOwnerOnly(this.path);
        const error = snippet
          ? `spool push to ${target} failed with HTTP ${res.status}: ${snippet}`
          : `spool push to ${target} failed with HTTP ${res.status}`;
        return {
          delivered,
          pending: rows.length - i,
          deferred: 0,
          failed: true,
          error,
          unreachableSinceMs,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const attempts = row.attempts + 1;
        const backoffMs = computeBackoffMs(attempts, baseBackoffMs, maxBackoffMs);
        this.db
          .query("UPDATE outbound_events SET attempts = ?1, next_retry_ms = ?2 WHERE seq = ?3")
          .run(attempts, now + backoffMs, row.seq);
        const unreachableSinceMs = this.setUnreachableSince(now);
        enforceOwnerOnly(this.path);
        return {
          delivered,
          pending: rows.length - i,
          deferred: 0,
          failed: true,
          error: `spool push to ${target} failed: ${redactSecret(msg, opts.token)}`,
          unreachableSinceMs,
        };
      }
    }

    enforceOwnerOnly(this.path);
    const unreachableSinceMs = this.unreachableSince();
    return {
      delivered,
      pending: rows.length - delivered,
      deferred,
      failed: false,
      ...(unreachableSinceMs !== undefined ? { unreachableSinceMs } : {}),
    };
  }

  stats(): SpoolStats {
    const row = this.db
      .query<
        {
          pending: number;
          delivered: number;
          total: number;
          oldest_pending_ms: number | null;
        },
        []
      >(
        `SELECT
          SUM(CASE WHEN delivered_at_ms IS NULL THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN delivered_at_ms IS NOT NULL THEN 1 ELSE 0 END) AS delivered,
          COUNT(*) AS total,
          MIN(CASE WHEN delivered_at_ms IS NULL THEN created_at_ms ELSE NULL END) AS oldest_pending_ms
         FROM outbound_events`,
      )
      .get();
    const unreachableSinceMs = this.unreachableSince();
    return {
      pending: row?.pending ?? 0,
      delivered: row?.delivered ?? 0,
      total: row?.total ?? 0,
      ...(row?.oldest_pending_ms !== null && row?.oldest_pending_ms !== undefined
        ? { oldestPendingMs: row.oldest_pending_ms }
        : {}),
      ...(unreachableSinceMs !== undefined ? { unreachableSinceMs } : {}),
    };
  }

  close(): void {
    this.db.close();
  }
}

export function openSpool(path: string, opts?: { maxEvents?: number }): EventSpool {
  return new EventSpool(path, opts);
}

export type SpoolPushOutcome = {
  enqueued: boolean;
  delivered: number;
  pending: number;
  failed: boolean;
  endpoint?: string;
  missingToken?: string;
  error?: string;
};

/**
 * Persists a single outbound event in `.state/spool.sqlite` and attempts to drain it to the
 * configured Agent Inbox endpoint. Leaves the event durably spooled on transient failure.
 */
export async function spoolAndDrainEvent(opts: {
  root: string;
  upstream: UpstreamConfig;
  event: { idempotency_key: string } & Record<string, unknown>;
  env: Record<string, string | undefined>;
  now: number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<SpoolPushOutcome> {
  const endpoint = relayInboxUrl(opts.upstream);
  const token = relayToken(opts.upstream, opts.env);
  const spool = openSpool(spoolPath(opts.root), {
    maxEvents: opts.upstream.spool_max_events,
  });
  try {
    const enq = spool.enqueue(opts.event, opts.now);
    if (endpoint && token) {
      const drainRes = await spool.drain({
        endpoint,
        token,
        timeoutMs: opts.upstream.timeout,
        now: opts.now,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      return {
        enqueued: enq.inserted,
        delivered: drainRes.delivered,
        pending: drainRes.pending,
        failed: drainRes.failed,
        endpoint,
        ...(drainRes.error ? { error: drainRes.error } : {}),
      };
    }
    const pending = spool.stats().pending;
    if (endpoint && !token) {
      return {
        enqueued: enq.inserted,
        delivered: 0,
        pending,
        failed: true,
        endpoint,
        missingToken: relayTokenEnvName(opts.upstream),
      };
    }
    return { enqueued: enq.inserted, delivered: 0, pending, failed: false };
  } finally {
    spool.close();
  }
}
