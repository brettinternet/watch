/**
 * Relay daemon follow-up sweeps (`host_tools.followups`): the iMessage (`chat.db`) and Apple Mail
 * stale-conversation readers run here on their own interval and push zero-LLM
 * `followup_candidate` / `followup_sync` events through the durable spool to Agent Inbox, the way
 * presence does. On macOS the daemon runs under the signed relay bundle
 * (`src/host-tools/app-bundle.ts`), so Full Disk Access and Mail automation belong to that bundle
 * rather than the job scheduler. Each sweep records the grant it observed for `task doctor` and
 * `task macos:permissions`. Message text is untrusted and only leaves through egress builders.
 */
import { resolve } from "node:path";
import { z } from "zod";
import { appendAuditLog, mcpAuditPath } from "../core/audit";
import {
  type Config,
  Duration,
  effectiveEgress,
  registerHostToolSchema,
  SourceName,
} from "../core/config";
import { readLease } from "../core/lease";
import {
  type AgentInboxFollowupCandidateEvent,
  type AgentInboxFollowupSyncEvent,
  buildFollowupCandidateEventWithEgress,
  buildFollowupSyncEventWithEgress,
  type FollowupCandidatePayloadInput,
  type FollowupResolvedAnchorInput,
  type FollowupSweepPayloadInput,
  isSpoolPushActive,
  redactSecret,
  relayHost,
  relayInboxUrl,
  relayToken,
  relayTokenEnvName,
} from "../core/relay";
import type { RelayGrantStatus } from "../core/relay-service";
import type { EventSpool } from "../core/spool";
import { type AppleRow, clip, parseSender } from "../core/types";
import { imessageConfigSchema, sweepIMessage } from "./imessage";
import { bunCommandRunner, type CommandRunner } from "./runner";

/** One `host_tools.followups.mail.<name>` Apple Mail sweep; `<name>` becomes the anchor and source name. */
export const mailFollowupsConfigSchema = z
  .object({
    /** Hours an unanswered Inbox email must sit before becoming a follow-up candidate. */
    min_age_hours: z.number().min(0).max(168).default(24),
    /** Maximum age (days) of Inbox emails inspected for follow-ups. */
    max_age_days: z.number().min(1).max(30).default(7),
    /** Treat flagged Inbox emails as follow-up candidates even when bulk headers are present. */
    include_flagged: z.boolean().default(true),
    /** Minimum age (hours) before a flagged Inbox email becomes a follow-up candidate. */
    flagged_min_age_hours: z.number().min(0).max(168).default(12),
    /** Drop newsletters / List-Unsubscribe / Precedence: bulk / noreply automated senders. */
    ignore_bulk: z.boolean().default(true),
    /** Maximum Inbox messages inspected during a follow-up sweep (controls `complete` flag). */
    max_messages: z.number().int().positive().max(200).default(80),
  })
  .strict();
export type MailFollowupsConfig = z.infer<typeof mailFollowupsConfigSchema>;

export const FollowupsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    interval: Duration.prefault("15m"),
    imessage: z.record(SourceName, imessageConfigSchema).default({}),
    mail: z.record(SourceName, mailFollowupsConfigSchema).default({}),
  })
  .strict();
export type FollowupsConfig = z.infer<typeof FollowupsConfigSchema>;

declare module "../core/config" {
  interface HostToolConfigMap {
    followups: FollowupsConfig;
  }
}

registerHostToolSchema("followups", FollowupsConfigSchema);

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAIL_TIMEOUT_MS = 30_000;
const MAIL_SCRIPT = resolve(import.meta.dir, "../../scripts/mail-apple");
const AUTOMATED_SENDER_RE =
  /(?:^|<|\b)(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|alerts?|mailer[-_.]?daemon|newsletter|digest|receipts?|billing|updates?|automated)@/i;
const DENIED_RE =
  /\b(?:EPERM|EACCES|SQLITE_AUTH)\b|operation not permitted|authorization denied|unable to open|requires full disk access|-1743\b|not authori[sz]ed|not permitted/i;

/**
 * Pure Mail stale-follow-up evaluator.
 *
 * Uses `replied` (`wasRepliedTo`), Inbox presence, `flagged`, and `bulk` header classification
 * instead of `readStatus`, so reading an email without replying or archiving does not drop it.
 */
export function buildMailFollowupSweep(opts: {
  name: string;
  rows: readonly AppleRow[];
  followups: MailFollowupsConfig;
  vips?: ReadonlySet<string>;
  now: number;
}): FollowupSweepPayloadInput {
  const { name, rows, followups, now } = opts;
  const vips = opts.vips ?? new Set<string>();
  const minAgeMs = followups.min_age_hours * HOUR_MS;
  const flaggedMinAgeMs = followups.flagged_min_age_hours * HOUR_MS;
  const maxAgeMs = followups.max_age_days * DAY_MS;

  const candidates: FollowupCandidatePayloadInput[] = [];
  const activeAnchors: string[] = [];
  const resolvedAnchors: FollowupResolvedAnchorInput[] = [];

  for (const row of rows) {
    if (!row.id) continue;
    const when = Date.parse(row.date);
    if (Number.isNaN(when)) continue;
    const ageMs = now - when;
    const isFlagged = Boolean(row.flagged && followups.include_flagged);
    const effectiveMaxAgeMs = isFlagged ? maxAgeMs * 2 : maxAgeMs;
    if (ageMs < 0 || ageMs > effectiveMaxAgeMs) continue;

    const anchorKey = `mail:${name}:${row.id}`;
    if (row.replied) {
      resolvedAnchors.push({ anchorKey, reason: "replied in Mail" });
      continue;
    }

    const { name: author, email } = parseSender(row.sender);
    const isVip = Boolean(email && vips.has(email));
    const isBulk = Boolean(row.bulk) || AUTOMATED_SENDER_RE.test(row.sender);
    if (followups.ignore_bulk && isBulk && !isFlagged && !isVip) continue;

    activeAnchors.push(anchorKey);

    const thresholdMs = isFlagged ? flaggedMinAgeMs : minAgeMs;
    if (ageMs < thresholdMs) continue;

    const subject = row.subject?.trim() || "(no subject)";
    const snippet = row.snippet?.replace(/\s+/g, " ").trim() ?? "";
    const summary = clip(`${author || row.sender || "unknown"}: ${subject}`, 280);
    const details = snippet ? `${subject}\nFrom: ${row.sender}\n\n${snippet}` : undefined;
    const tags = ["mail", "email", "stale_unanswered"];
    if (isFlagged) tags.push("flagged");
    tags.push(row.unread ? "unread" : "read");

    candidates.push({
      anchorKey,
      sourceKind: "mail",
      instance: name,
      channel: "Inbox",
      author: author || row.sender || "unknown",
      summary,
      ...(details ? { details: details.slice(0, 3_500) } : {}),
      firstSeenAt: new Date(when).toISOString(),
      lastActivityAt: new Date(when).toISOString(),
      urgencyHint: isFlagged || isVip ? "normal" : "low",
      tags,
    });
  }

  candidates.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  activeAnchors.sort();
  resolvedAnchors.sort((a, b) => a.anchorKey.localeCompare(b.anchorKey));

  return {
    sourceKind: "mail",
    instance: name,
    candidates,
    activeAnchors,
    ...(resolvedAnchors.length > 0 ? { resolvedAnchors } : {}),
    syncedAt: new Date(now).toISOString(),
    complete: rows.length < followups.max_messages,
  };
}

/** Reads Mail.app Inbox rows (read and unread) through scripts/mail-apple with a secret-free env. */
async function readAppleMailRows(
  runner: CommandRunner,
  cfg: Config,
  limit: number,
): Promise<AppleRow[]> {
  const res = await runner.exec(
    ["/usr/bin/osascript", "-l", "JavaScript", MAIL_SCRIPT, "--limit", String(limit)],
    { timeoutMs: MAIL_TIMEOUT_MS, maxOutputBytes: 4 * 1024 * 1024, cfg },
  );
  if (res.exitCode !== 0) {
    throw new Error(`mail-apple: ${res.stderr.trim().slice(0, 300) || `exit ${res.exitCode}`}`);
  }
  const out = res.stdout.trim();
  return out ? (JSON.parse(out) as AppleRow[]) : [];
}

export type FollowupSweeperOptions = {
  root: string;
  cfg: Config;
  spool: EventSpool;
  env?: Record<string, string | undefined>;
  runner?: CommandRunner;
  fetch?: typeof fetch;
  now?: () => number;
  /** Called after each sweep so the daemon can publish fresh grant status. */
  onSweep?: () => void;
  onError?: (message: string) => void;
};

export type FollowupSweeperHandle = {
  sweepOnce(): Promise<void>;
  grants(): RelayGrantStatus[];
  start(): void;
  stop(): void;
};

type FollowupEvent = AgentInboxFollowupCandidateEvent | AgentInboxFollowupSyncEvent;

/** Creates the daemon's follow-up sweeper for the configured iMessage and Apple Mail sweeps. */
export function createFollowupSweeper(opts: FollowupSweeperOptions): FollowupSweeperHandle {
  const fCfg = opts.cfg.host_tools.followups ?? FollowupsConfigSchema.parse({});
  const env = opts.env ?? process.env;
  const runner = opts.runner ?? bunCommandRunner;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const onError = opts.onError ?? ((msg: string) => process.stderr.write(`[followups] ${msg}\n`));
  const nodeId = relayHost(opts.cfg.node);
  const egress = effectiveEgress(opts.cfg.node);
  const vips = new Set(Object.keys(opts.cfg.standalone_triage.vips));
  const auditFile = mcpAuditPath(resolve(opts.root, ".state"));
  const token = relayToken(opts.cfg.upstream, env);

  let lastGrants: RelayGrantStatus[] = [];
  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const runSweep = async (
    sweep: string,
    grant: RelayGrantStatus["grant"],
    read: () => Promise<FollowupSweepPayloadInput>,
    events: FollowupEvent[],
    grants: RelayGrantStatus[],
  ): Promise<void> => {
    const started = now();
    const checked_at = new Date(started).toISOString();
    let error: string | undefined;
    try {
      const result = await read();
      for (const candidate of result.candidates) {
        const built = buildFollowupCandidateEventWithEgress(candidate, { nodeId, egress });
        if (built.event) events.push(built.event);
      }
      const sync = buildFollowupSyncEventWithEgress(result, { nodeId, egress });
      if (sync.event) events.push(sync.event);
      grants.push({ grant, sweep, status: "granted", detail: "read", checked_at });
    } catch (e) {
      error = clip((e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim(), 240);
      const status = DENIED_RE.test(error) ? "denied" : "error";
      grants.push({ grant, sweep, status, detail: error, checked_at });
      onError(`${sweep}: ${error}`);
    }
    try {
      appendAuditLog(
        auditFile,
        {
          at: checked_at,
          server: "followups",
          tool: `followups_${sweep.split("/")[0]}`,
          kind: "followups",
          ok: !error,
          duration_ms: now() - started,
          ...(error ? { error } : {}),
        },
        { now: now() },
      );
    } catch {
      // Audit failure must never stop a sweep.
    }
  };

  const sweepOnce = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const at = now();
      if (!isSpoolPushActive(opts.cfg.upstream, readLease(opts.root, at, { cleanup: false }))) {
        return;
      }
      const events: FollowupEvent[] = [];
      const grants: RelayGrantStatus[] = [];
      for (const [name, config] of Object.entries(fCfg.imessage)) {
        await runSweep(
          `imessage/${name}`,
          "full_disk_access",
          () => sweepIMessage({ instance: name, config, runner, now: at }),
          events,
          grants,
        );
      }
      for (const [name, followups] of Object.entries(fCfg.mail)) {
        await runSweep(
          `mail/${name}`,
          "mail_automation",
          async () =>
            buildMailFollowupSweep({
              name,
              rows: await readAppleMailRows(runner, opts.cfg, followups.max_messages),
              followups,
              vips,
              now: at,
            }),
          events,
          grants,
        );
      }
      if (stopped) return;
      lastGrants = grants;

      for (const ev of events) opts.spool.enqueue(ev, at);
      const endpoint = relayInboxUrl(opts.cfg.upstream);
      if (!endpoint) return;
      if (!token) {
        onError(
          `spool push skipped: missing bearer token in env ${relayTokenEnvName(opts.cfg.upstream)}`,
        );
        return;
      }
      const res = await opts.spool.drain({
        endpoint,
        token,
        timeoutMs: opts.cfg.upstream.timeout,
        now: at,
        fetchImpl: fetchImpl as (input: string, init?: RequestInit) => Promise<Response>,
      });
      if (res.failed) onError(redactSecret(res.error ?? "followups spool drain failed", token));
    } finally {
      running = false;
      if (!stopped) opts.onSweep?.();
    }
  };

  const tick = () => {
    sweepOnce().catch((e) => onError(e instanceof Error ? e.message : String(e)));
  };

  return {
    sweepOnce,
    grants: () => lastGrants,
    start() {
      if (timer) return;
      stopped = false;
      tick();
      timer = setInterval(tick, Math.max(60_000, fCfg.interval));
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
