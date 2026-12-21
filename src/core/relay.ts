/**
 * Upstream agent relay support: LAN snapshot push, fail-open Tell suppression/passthrough,
 * relay state export (`.state/relay-inbox.json`, `.state/relay-followups.json`), and secret
 * stripping/redaction.
 */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  type Config,
  effectiveEgress,
  type EgressMode,
  type NodeConfig,
  type Priority,
  rank,
  type RelayEgress,
  type UpstreamConfig,
} from "./config";
import {
  applyEgressToFollowups,
  applyEgressToInboxItem,
  applyEgressToSnapshot,
  mergeRedactions,
  type RedactionCounts,
  resolveEgressMode,
  scrubText,
  totalRedactions,
} from "./egress";
import type { ConsumerLease } from "./lease";
import {
  clip,
  type Followups,
  type Inbox,
  type InboxItem,
  type InboxSignal,
  type Item,
  itemKey,
  joinSummary,
  type Loop,
  type NotificationPlan,
  type Signal,
  sourceId,
  toInboxSignal,
  type Triage,
  writeState,
} from "./types";

export type RelayMode = "none" | "lease" | "push" | "push+lease";

export type RelayInboxSignal = Omit<InboxSignal, "author"> & {
  author?: string;
};

export type RelayInboxItem = Omit<InboxItem, "signals"> & {
  source?: string;
  channel?: string;
  url?: string;
  signals: RelayInboxSignal[];
};

export type RelayInbox = {
  version: 1;
  host: string;
  at: string;
  min_priority: Priority;
  items: RelayInboxItem[];
};

export type RelayFollowups = {
  version: 1;
  host: string;
  at: string;
  open: Record<string, Loop>;
};

export type RelaySnapshotItem = {
  key: string;
  priority: Priority;
  category: string;
  source?: string;
  channel?: string;
  url?: string;
  reason: string;
  repeat?: true;
  signals: RelayInboxSignal[];
};

export type RelaySnapshotStill = {
  id: string;
  line: string;
  priority: Priority;
  url?: string;
};

export type RelaySnapshotPayload = {
  version: 1;
  host: string;
  at: string;
  after_hours?: Priority;
  priority: Priority;
  title: string;
  summary: string;
  items: RelaySnapshotItem[];
  still: RelaySnapshotStill[];
  followups: Record<string, Loop>;
};

export type PushResult =
  { ok: true; status: number } | { ok: false; status?: number; error: string };

export const relayInboxPath = (root: string): string => join(root, ".state", "relay-inbox.json");
export const relayFollowupsPath = (root: string): string =>
  join(root, ".state", "relay-followups.json");

export function relayHost(node?: NodeConfig): string {
  return node?.id ?? (hostname().split(".")[0] || "unknown");
}

export function relayTokenEnvName(upstream?: UpstreamConfig): string {
  return upstream?.token_env ?? "WATCH_RELAY_TOKEN";
}

export function relayToken(
  upstream: UpstreamConfig | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const val = env[relayTokenEnvName(upstream)]?.trim();
  return val ? val : undefined;
}

/** Returns an env copy with relay token variables removed so child processes never inherit them. */
export function stripRelayEnv(
  env: Record<string, string | undefined>,
  upstream?: UpstreamConfig,
): Record<string, string> {
  const blocked = new Set(["WATCH_RELAY_TOKEN", relayTokenEnvName(upstream)]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !blocked.has(k)) out[k] = v;
  }
  return out;
}

export function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("[REDACTED]");
}

export function safeRelayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[invalid url]";
  }
}

export function normalizeInboxEventsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Agent Inbox URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Agent Inbox URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = cleanPath.endsWith("/v1/events") ? cleanPath : `${cleanPath}/v1/events`;
  return parsed.toString();
}

export function relayInboxUrl(upstream?: UpstreamConfig): string | undefined {
  const raw = upstream?.inbox_url ?? (upstream?.mode === "push" ? upstream.url : undefined);
  return raw ? normalizeInboxEventsUrl(raw) : undefined;
}

export function isSpoolPushActive(
  upstream: UpstreamConfig | undefined,
  lease: ConsumerLease | undefined,
): boolean {
  if (upstream?.mode === "push") return Boolean(upstream.inbox_url || upstream.url);
  if (lease && upstream?.inbox_url) return true;
  return false;
}

export function relayMode(
  upstream: UpstreamConfig | undefined,
  lease: ConsumerLease | undefined,
): RelayMode {
  const hasPush = Boolean(upstream?.url || isSpoolPushActive(upstream, lease));
  const hasLease = Boolean(lease);
  if (hasPush && hasLease) return "push+lease";
  if (hasPush) return "push";
  if (hasLease) return "lease";
  return "none";
}

/**
 * Resolves the effective local Tell passthrough threshold when relay delivery is active.
 * Returns `undefined` when neither a consumer lease nor a successful LAN push is active.
 */
export function effectivePassthroughPriority(
  upstream: UpstreamConfig | undefined,
  lease: ConsumerLease | undefined,
  pushed: boolean,
): Priority | undefined {
  const pushPriority = pushed ? (upstream?.passthrough_priority ?? "emergency") : undefined;
  const leasePriority = lease?.passthrough_priority;
  if (pushPriority && leasePriority) {
    return rank(pushPriority) <= rank(leasePriority) ? pushPriority : leasePriority;
  }
  return leasePriority ?? pushPriority;
}

/** Splits notification plans into those that still notify locally via Tell and those suppressed. */
export function partitionPlansByPassthrough(
  plans: readonly NotificationPlan[],
  passthroughPriority: Priority | undefined,
): { deliverable: NotificationPlan[]; suppressed: NotificationPlan[] } {
  if (!passthroughPriority) return { deliverable: [...plans], suppressed: [] };
  const threshold = rank(passthroughPriority);
  const deliverable: NotificationPlan[] = [];
  const suppressed: NotificationPlan[] = [];
  for (const plan of plans) {
    if (rank(plan.priority) >= threshold) deliverable.push(plan);
    else suppressed.push(plan);
  }
  return { deliverable, suppressed };
}

export function openFollowupsMap(ledger: Followups): Record<string, Loop> {
  return Object.fromEntries(Object.entries(ledger).filter(([, loop]) => !loop.closed));
}

export function writeRelayExport(
  root: string,
  opts: {
    host: string;
    now: number;
    minPriority: Priority;
    inbox: Inbox;
    ledger: Followups;
    egress?: RelayEgress;
  },
): { redactions: RedactionCounts; totalRedactions: number } {
  const at = new Date(opts.now).toISOString();
  const minRank = rank(opts.minPriority);
  const redactions: RedactionCounts = {};
  const items: RelayInboxItem[] = [];
  for (const rawItem of opts.inbox.items) {
    if (rank(rawItem.priority) < minRank) continue;
    const res = applyEgressToInboxItem(rawItem, opts.egress);
    mergeRedactions(redactions, res.redactions);
    if (res.item) items.push(res.item);
  }
  const followupsRes = applyEgressToFollowups(openFollowupsMap(opts.ledger), opts.egress);
  mergeRedactions(redactions, followupsRes.redactions);

  const relayInbox: RelayInbox = {
    version: 1,
    host: opts.host,
    at,
    min_priority: opts.minPriority,
    items,
  };
  const relayFollowups: RelayFollowups = {
    version: 1,
    host: opts.host,
    at,
    open: followupsRes.open,
  };
  writeState(relayInboxPath(root), relayInbox);
  writeState(relayFollowupsPath(root), relayFollowups);
  return { redactions, totalRedactions: totalRedactions(redactions) };
}

export type BuildRelaySnapshotOpts = {
  node?: NodeConfig;
  now: number;
  afterHours?: Priority;
  priority: Priority;
  title: string;
  summary: string;
  items: readonly Item[];
  newsSet: ReadonlySet<Item>;
  minPriority: Priority;
  listed: readonly [string, Loop][];
  still: readonly string[];
  ledger: Followups;
};

export function buildRelaySnapshotWithEgress(opts: BuildRelaySnapshotOpts): {
  payload: RelaySnapshotPayload;
  redactions: RedactionCounts;
  totalRedactions: number;
  blockedItems: number;
  metadataOnlyItems: number;
} {
  const minRank = rank(opts.minPriority);
  const raw: RelaySnapshotPayload = {
    version: 1,
    host: relayHost(opts.node),
    at: new Date(opts.now).toISOString(),
    ...(opts.afterHours ? { after_hours: opts.afterHours } : {}),
    priority: opts.priority,
    title: opts.title,
    summary: opts.summary,
    items: opts.items
      .filter((item) => rank(item.priority) >= minRank)
      .map((item) => ({
        key: itemKey(item),
        priority: item.priority,
        category: item.category,
        reason: item.reason,
        ...(opts.newsSet.has(item) ? {} : { repeat: true as const }),
        signals: item.signals.map(toInboxSignal),
      })),
    still: opts.listed.map(([id, loop], i) => ({
      id,
      line: opts.still[i] ?? loop.ask,
      priority: loop.priority,
      ...(loop.url ? { url: loop.url } : {}),
    })),
    followups: openFollowupsMap(opts.ledger),
  };
  const applied = applyEgressToSnapshot(raw, effectiveEgress(opts.node));
  return {
    ...applied,
    totalRedactions: totalRedactions(applied.redactions),
  };
}

export function buildRelaySnapshot(opts: BuildRelaySnapshotOpts): RelaySnapshotPayload {
  return buildRelaySnapshotWithEgress(opts).payload;
}

export async function pushRelaySnapshot(
  upstream: UpstreamConfig,
  payload: RelaySnapshotPayload,
  env: Record<string, string | undefined>,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<PushResult> {
  if (!upstream.url) return { ok: false, error: "upstream.url is not configured" };
  const tokenEnv = relayTokenEnvName(upstream);
  const token = relayToken(upstream, env);
  if (!token) return { ok: false, error: `missing bearer token in env ${tokenEnv}` };

  const target = safeRelayUrl(upstream.url);
  try {
    const res = await fetchImpl(upstream.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(upstream.timeout),
    });
    if (res.ok) return { ok: true, status: res.status };
    const body = await res.text().catch(() => "");
    const snippet = redactSecret(body.trim().slice(0, 200), token);
    return {
      ok: false,
      status: res.status,
      error: snippet
        ? `relay push to ${target} failed with HTTP ${res.status}: ${snippet}`
        : `relay push to ${target} failed with HTTP ${res.status}`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      error: `relay push to ${target} failed: ${redactSecret(msg, token)}`,
    };
  }
}

/**
 * Synthesizes a minimal pass-through triage without calling an LLM, used only when
 * `upstream.triage_mode === "deterministic_only"` and hub delivery is active.
 */
export function passthroughTriage(cfg: Config, fresh: readonly Signal[]): Triage {
  const defaultCategory = Object.keys(cfg.standalone_triage.categories)[0] ?? "fyi";
  const items = fresh.map((s, i) => {
    const text = s.text.replace(/\s+/g, " ").trim();
    const reason = clip(`${s.author} in ${s.channel}: ${text || "(no text)"}`, 140);
    return {
      ids: [`m${i + 1}`],
      priority: (s.floor ?? "low") as Priority,
      category: defaultCategory,
      reason,
    };
  });
  const lines = items.map((item) => clip(item.reason, 80));
  const title = clip(`${fresh.length} new signal${fresh.length === 1 ? "" : "s"} for relay`, 60);
  return {
    title,
    summary: joinSummary(lines),
    items,
  };
}

/**
 * Outbound Agent Inbox event for a collector signal (`POST /v1/events`).
 * Carries `node_id` and deterministic `tags`, and intentionally carries no trust or taint claim:
 * the hub maps the authenticated client to its trust profile and labels.
 */
export type AgentInboxSignalEvent = {
  version: 1;
  kind: "signal";
  node_id: string;
  idempotency_key: string;
  timestamp: string;
  source_kind: string;
  source: string;
  source_id: string;
  channel: string;
  signal_key: string;
  ts: string;
  summary: string;
  details?: string;
  author?: string;
  url?: string;
  urgency_hint: Priority;
  tags: string[];
};

/**
 * Outbound Agent Inbox update event (`POST /v1/events`, standard `InboxEventInput` schema)
 * for scheduled digests such as morning standup and daily agenda.
 */
export type AgentInboxUpdateEvent = {
  kind: "update";
  node_id: string;
  tags: string[];
  urgency: "low" | "normal" | "high";
  summary: string;
  details: string;
  project: string;
  idempotency_key: string;
};

export function buildBriefingInboxEvent(opts: {
  node?: NodeConfig;
  kind: "standup" | "agenda" | "followups" | "trigger" | "draft";
  dateKey: string;
  source?: string;
  title: string;
  body: string;
  tags?: string[];
  urgency?: "low" | "normal" | "high";
}): AgentInboxUpdateEvent {
  const nodeId = relayHost(opts.node);
  const keyParts = [opts.kind, sanitizeIdSegment(nodeId), sanitizeIdSegment(opts.dateKey)];
  if (opts.source) keyParts.push(sanitizeIdSegment(opts.source));
  return {
    kind: "update",
    node_id: nodeId,
    tags: opts.tags ?? ["watch", opts.kind],
    urgency: opts.urgency ?? "normal",
    summary: clip(opts.title, 300),
    details: clip(opts.body, 4096),
    project: opts.kind,
    idempotency_key: keyParts.join(":").slice(0, 128),
  };
}

const EMERGENCY_WEATHER_RE =
  /\b(tornado warning|flash flood emergency|tsunami warning|extreme wind warning)\b/i;

function sanitizeIdSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 40) || "unknown";
}

function capitalizeWord(s: string): string {
  return s ? `${s[0]!.toUpperCase()}${s.slice(1)}` : s;
}

/** Deterministic, zero-LLM urgency hint derived from source facts and configured priority floors. */
export function deriveSignalUrgency(s: Signal): Priority {
  let base: Priority = s.bot ? "low" : "normal";
  switch (s.kind) {
    case "weather": {
      const firstLine = s.text.split("\n")[0]?.trim() ?? "";
      const emergency =
        /^extreme immediate\b/i.test(firstLine) || EMERGENCY_WEATHER_RE.test(firstLine);
      base = emergency ? "emergency" : "high";
      break;
    }
    case "earthquake": {
      const mag = /\bM\s*(\d+(?:\.\d+)?)\b/i.exec(s.text);
      base =
        (mag !== null && Number(mag[1]) >= 5.5) || /\bPAGER\b/i.test(s.text) ? "high" : "normal";
      break;
    }
    case "airquality": {
      base = /\b(very unhealthy|hazardous)\b/i.test(s.text) ? "high" : "normal";
      break;
    }
    case "dependabot": {
      base = /^critical\b/i.test(s.text) ? "high" : "normal";
      break;
    }
    case "kev":
    case "betterstack":
    case "rootly": {
      base = "high";
      break;
    }
    case "github": {
      base = "normal";
      break;
    }
  }
  if (s.floor && rank(s.floor) > rank(base)) return s.floor;
  return base;
}

/** Deterministic factual event tags for hub-side routing rules (never trust or taint claims). */
export function deriveSignalTags(s: Signal): string[] {
  const tags = new Set<string>([s.kind]);
  switch (s.kind) {
    case "github": {
      if (s.text.startsWith("Ready to merge: ") || s.stream?.endsWith(":ready")) {
        tags.add("pr_ready");
        tags.add("pr_ci_passed");
      } else if (s.text.startsWith("Review requested: ") || s.stream?.endsWith(":review")) {
        tags.add("pr_review_requested");
      } else if (s.text.startsWith("CI failed: ") || s.stream?.endsWith(":ci_failed")) {
        tags.add("pr_ci_failed");
      } else if (s.text.startsWith("Merged: ") || s.stream?.endsWith(":merged")) {
        tags.add("pr_merged");
      } else if (s.stream?.endsWith(":feedback")) {
        tags.add("pr_feedback");
      }
      break;
    }
    case "slack": {
      if (s.to === "dm") tags.add("direct_message");
      else if (s.to === "me") tags.add("mention");
      if (s.thread) tags.add("thread_reply");
      break;
    }
    case "weather": {
      const firstLine = s.text.split("\n")[0]?.trim() ?? "";
      const emergency =
        /^extreme immediate\b/i.test(firstLine) || EMERGENCY_WEATHER_RE.test(firstLine);
      tags.add(emergency ? "weather_emergency" : "weather_alert");
      break;
    }
    case "earthquake":
      tags.add("seismic_alert");
      break;
    case "airquality":
      tags.add("air_quality_alert");
      break;
    case "dependabot":
    case "kev":
      tags.add("security_advisory");
      break;
    case "betterstack":
    case "rootly":
      tags.add("incident");
      break;
    case "linear":
    case "jira":
      tags.add("issue_update");
      break;
    case "mail":
      tags.add("email");
      break;
  }
  if (s.bot) tags.add("bot");
  if (s.floor) tags.add("priority_floor");
  return [...tags].sort();
}

export function signalIdempotencyKey(nodeId: string, s: Signal): string {
  const hash = createHash("sha256")
    .update(`${nodeId}\0${sourceId(s)}\0${s.key}`)
    .digest("hex")
    .slice(0, 32);
  return `sig:${sanitizeIdSegment(nodeId)}:${hash}`;
}

export function buildSignalEventWithEgress(
  s: Signal,
  opts: { nodeId: string; egress?: RelayEgress },
): {
  event?: AgentInboxSignalEvent;
  mode: EgressMode;
  redactions: RedactionCounts;
} {
  const mode = resolveEgressMode(opts.egress, {
    kind: s.kind,
    source: s.source,
    channel: s.channel,
  });
  const redactions: RedactionCounts = {};
  if (mode === "block") return { mode, redactions };

  const urgency_hint = deriveSignalUrgency(s);
  const tags = deriveSignalTags(s);
  const idempotency_key = signalIdempotencyKey(opts.nodeId, s);
  const base = {
    version: 1 as const,
    kind: "signal" as const,
    node_id: opts.nodeId,
    idempotency_key,
    timestamp: s.time,
    source_kind: s.kind,
    source: s.source,
    source_id: sourceId(s),
    channel: s.channel,
    signal_key: s.key,
    ts: s.ts,
    ...(s.url ? { url: s.url } : {}),
    urgency_hint,
    tags,
  };

  if (mode === "metadata_only") {
    return {
      mode,
      redactions,
      event: {
        ...base,
        summary: `${capitalizeWord(urgency_hint)}-priority signal in ${s.channel} (redacted on host; inspect locally)`,
      },
    };
  }

  if (mode === "scrub_local") {
    const authorRes = scrubText(s.author, opts.egress);
    const textRes = scrubText(s.text, opts.egress);
    mergeRedactions(redactions, authorRes.byType);
    mergeRedactions(redactions, textRes.byType);
    const singleLine = textRes.text.replace(/\s+/g, " ").trim();
    const summary = clip(`${authorRes.text} in ${s.channel}: ${singleLine || "(no text)"}`, 300);
    const details = textRes.text.slice(0, 4_096);
    return {
      mode,
      redactions,
      event: {
        ...base,
        author: authorRes.text,
        summary,
        ...(details ? { details } : {}),
      },
    };
  }

  // allow
  const singleLine = s.text.replace(/\s+/g, " ").trim();
  const summary = clip(`${s.author} in ${s.channel}: ${singleLine || "(no text)"}`, 300);
  const details = s.text.slice(0, 4_096);
  return {
    mode,
    redactions,
    event: {
      ...base,
      author: s.author,
      summary,
      ...(details ? { details } : {}),
    },
  };
}

export type FollowupCandidatePayloadInput = {
  readonly anchorKey: string;
  readonly sourceKind: string;
  readonly instance: string;
  readonly channel: string;
  readonly author?: string;
  readonly summary: string;
  readonly details?: string;
  readonly url?: string;
  readonly firstSeenAt: string;
  readonly lastActivityAt: string;
  readonly urgencyHint?: Priority;
  readonly tags?: readonly string[];
};

export type FollowupResolvedAnchorInput = {
  readonly anchorKey: string;
  readonly reason: string;
};

export type FollowupSweepPayloadInput = {
  readonly sourceKind: string;
  readonly instance: string;
  readonly candidates: readonly FollowupCandidatePayloadInput[];
  readonly activeAnchors: readonly string[];
  readonly resolvedAnchors?: readonly FollowupResolvedAnchorInput[];
  readonly syncedAt: string;
  readonly complete: boolean;
};

/**
 * Outbound Agent Inbox follow-up candidate event (`POST /v1/events`).
 * Emitted by zero-LLM edge collectors for stale unanswered conversations/items.
 * Intentionally carries no trust or taint claim; the hub owns triage, lifecycle, and trust policy.
 */
export type AgentInboxFollowupCandidateEvent = {
  version: 1;
  kind: "followup_candidate";
  node_id: string;
  idempotency_key: string;
  anchor_key: string;
  source_kind: string;
  source: string;
  channel: string;
  author?: string;
  summary: string;
  details?: string;
  url?: string;
  first_seen_at: string;
  last_activity_at: string;
  urgency_hint: Priority;
  tags: string[];
};

/**
 * Outbound Agent Inbox follow-up sync event (`POST /v1/events`).
 * Reports deterministic local resolution evidence so the hub can auto-close handled loops.
 */
export type AgentInboxFollowupSyncEvent = {
  version: 1;
  kind: "followup_sync";
  node_id: string;
  idempotency_key: string;
  source_kind: string;
  source: string;
  active_anchors: string[];
  resolved_anchors?: Array<{ anchor_key: string; reason: string }>;
  synced_at: string;
  complete: boolean;
};

export function followupCandidateIdempotencyKey(
  nodeId: string,
  candidate: Pick<FollowupCandidatePayloadInput, "anchorKey" | "lastActivityAt">,
): string {
  const hash = createHash("sha256")
    .update(`${nodeId}\0${candidate.anchorKey}\0${candidate.lastActivityAt}`)
    .digest("hex")
    .slice(0, 32);
  return `fup:cand:${sanitizeIdSegment(nodeId)}:${hash}`;
}

export function followupSyncIdempotencyKey(
  nodeId: string,
  sweep: Pick<
    FollowupSweepPayloadInput,
    "sourceKind" | "instance" | "activeAnchors" | "resolvedAnchors" | "syncedAt" | "complete"
  >,
): string {
  const day = sweep.syncedAt.slice(0, 10);
  const active = [...new Set(sweep.activeAnchors)].sort();
  const resolved = [...(sweep.resolvedAnchors ?? [])]
    .map((r) => `${r.anchorKey}\0${r.reason}`)
    .sort();
  const hash = createHash("sha256")
    .update(
      `${nodeId}\0${sweep.sourceKind}\0${sweep.instance}\0${day}\0${sweep.complete ? "1" : "0"}\0${active.join("\n")}\0${resolved.join("\n")}`,
    )
    .digest("hex")
    .slice(0, 32);
  return `fup:sync:${sanitizeIdSegment(nodeId)}:${hash}`;
}

export function buildFollowupCandidateEventWithEgress(
  candidate: FollowupCandidatePayloadInput,
  opts: { nodeId: string; egress?: RelayEgress },
): {
  event?: AgentInboxFollowupCandidateEvent;
  mode: EgressMode;
  redactions: RedactionCounts;
} {
  const mode = resolveEgressMode(opts.egress, {
    kind: candidate.sourceKind,
    source: candidate.instance,
    channel: candidate.channel,
  });
  const redactions: RedactionCounts = {};
  if (mode === "block") return { mode, redactions };

  const urgency_hint: Priority = candidate.urgencyHint ?? "normal";
  const tags = [...new Set([candidate.sourceKind, ...(candidate.tags ?? [])])].sort();
  const base = {
    version: 1 as const,
    kind: "followup_candidate" as const,
    node_id: opts.nodeId,
    idempotency_key: followupCandidateIdempotencyKey(opts.nodeId, candidate),
    anchor_key: candidate.anchorKey.slice(0, 256),
    source_kind: candidate.sourceKind,
    source: candidate.instance,
    channel: clip(candidate.channel, 200),
    ...(candidate.url ? { url: candidate.url.slice(0, 2048) } : {}),
    first_seen_at: candidate.firstSeenAt,
    last_activity_at: candidate.lastActivityAt,
    urgency_hint,
    tags,
  };

  if (mode === "metadata_only") {
    return {
      mode,
      redactions,
      event: {
        ...base,
        summary: clip(
          `${capitalizeWord(urgency_hint)}-priority follow-up candidate in ${candidate.channel} (redacted on host; inspect locally)`,
          300,
        ),
      },
    };
  }

  if (mode === "scrub_local") {
    const summaryRes = scrubText(candidate.summary, opts.egress);
    mergeRedactions(redactions, summaryRes.byType);
    let author: string | undefined;
    if (candidate.author) {
      const authorRes = scrubText(candidate.author, opts.egress);
      mergeRedactions(redactions, authorRes.byType);
      author = clip(authorRes.text, 120);
    }
    let details: string | undefined;
    if (candidate.details) {
      const detailsRes = scrubText(candidate.details, opts.egress);
      mergeRedactions(redactions, detailsRes.byType);
      details = detailsRes.text.slice(0, 4_096);
    }
    return {
      mode,
      redactions,
      event: {
        ...base,
        ...(author ? { author } : {}),
        summary: clip(summaryRes.text.replace(/\s+/g, " ").trim() || "(no text)", 300),
        ...(details ? { details } : {}),
      },
    };
  }

  const singleLine = candidate.summary.replace(/\s+/g, " ").trim();
  const details = candidate.details?.slice(0, 4_096);
  return {
    mode,
    redactions,
    event: {
      ...base,
      ...(candidate.author ? { author: clip(candidate.author, 120) } : {}),
      summary: clip(singleLine || "(no text)", 300),
      ...(details ? { details } : {}),
    },
  };
}

export function buildFollowupSyncEventWithEgress(
  sweep: FollowupSweepPayloadInput,
  opts: { nodeId: string; egress?: RelayEgress },
): {
  event?: AgentInboxFollowupSyncEvent;
  mode: EgressMode;
} {
  const mode = resolveEgressMode(opts.egress, {
    kind: sweep.sourceKind,
    source: sweep.instance,
  });
  if (mode === "block") return { mode };

  const active_anchors = [...new Set(sweep.activeAnchors)].slice(0, 500);
  const resolved_anchors = sweep.resolvedAnchors?.slice(0, 500).map((r) => ({
    anchor_key: r.anchorKey.slice(0, 256),
    reason: clip(r.reason, 160),
  }));

  return {
    mode,
    event: {
      version: 1,
      kind: "followup_sync",
      node_id: opts.nodeId,
      idempotency_key: followupSyncIdempotencyKey(opts.nodeId, sweep),
      source_kind: sweep.sourceKind,
      source: sweep.instance,
      active_anchors,
      ...(resolved_anchors && resolved_anchors.length > 0 ? { resolved_anchors } : {}),
      synced_at: sweep.syncedAt,
      complete: sweep.complete,
    },
  };
}

/**
 * Builds a deterministic, zero-LLM Tell notification for emergency/passthrough events when
 * Agent Inbox has remained unreachable past `relay.passthrough_after`.
 */
export function buildEmergencyPassthroughNotification(
  events: readonly AgentInboxSignalEvent[],
): NotificationPlan | undefined {
  if (events.length === 0) return undefined;
  let highest: Priority = "low";
  for (const ev of events) {
    if (rank(ev.urgency_hint) > rank(highest)) highest = ev.urgency_hint;
  }
  const lines = events.map((ev) => clip(ev.summary, 140));
  const title =
    events.length === 1
      ? clip(events[0]!.summary, 60)
      : clip(`${events.length} urgent events (Agent Inbox unreachable)`, 60);
  const url = events.findLast((ev) => ev.url)?.url;
  return {
    priority: highest,
    title,
    body: joinSummary(lines),
    ...(url ? { url } : {}),
    carriesTriage: false,
    includedStillIds: [],
  };
}
