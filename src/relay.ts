/**
 * Upstream agent relay support: LAN snapshot push, fail-open Tell suppression/passthrough,
 * relay state export (`.state/relay-inbox.json`, `.state/relay-followups.json`), and secret
 * stripping/redaction.
 */
import { hostname } from "node:os";
import { join } from "node:path";
import { type Item, itemKey } from "./actions";
import { type Config, type Priority, rank, type Relay, type RelayEgress } from "./config";
import {
  applyEgressToFollowups,
  applyEgressToInboxItem,
  applyEgressToSnapshot,
  mergeRedactions,
  type RedactionCounts,
  totalRedactions,
} from "./egress";
import type { Followups, Loop } from "./followups";
import { type Inbox, type InboxItem, type InboxSignal, toInboxSignal } from "./inbox";
import type { ConsumerLease } from "./lease";
import { clip, joinSummary, type Triage } from "./llm";
import type { NotificationPlan } from "./notify";
import { type Signal, writeState } from "./signal";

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

export function relayHost(relay?: Relay): string {
  return relay?.host ?? (hostname().split(".")[0] || "unknown");
}

export function relayTokenEnvName(relay?: Relay): string {
  return relay?.token_env ?? "WATCH_RELAY_TOKEN";
}

export function relayToken(
  relay: Relay | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const val = env[relayTokenEnvName(relay)]?.trim();
  return val ? val : undefined;
}

/** Returns an env copy with relay token variables removed so child processes never inherit them. */
export function stripRelayEnv(
  env: Record<string, string | undefined>,
  relay?: Relay,
): Record<string, string> {
  const blocked = new Set(["WATCH_RELAY_TOKEN", relayTokenEnvName(relay)]);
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

export function relayMode(relay: Relay | undefined, lease: ConsumerLease | undefined): RelayMode {
  const hasPush = Boolean(relay?.enabled && relay.url);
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
  relay: Relay | undefined,
  lease: ConsumerLease | undefined,
  pushed: boolean,
): Priority | undefined {
  const pushPriority = pushed ? (relay?.passthrough_priority ?? "emergency") : undefined;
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
  relay?: Relay;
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
    host: relayHost(opts.relay),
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
  const applied = applyEgressToSnapshot(raw, opts.relay?.egress);
  return {
    ...applied,
    totalRedactions: totalRedactions(applied.redactions),
  };
}

export function buildRelaySnapshot(opts: BuildRelaySnapshotOpts): RelaySnapshotPayload {
  return buildRelaySnapshotWithEgress(opts).payload;
}

export async function pushRelaySnapshot(
  relay: Relay,
  payload: RelaySnapshotPayload,
  env: Record<string, string | undefined>,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<PushResult> {
  if (!relay.url) return { ok: false, error: "relay.url is not configured" };
  const tokenEnv = relayTokenEnvName(relay);
  const token = relayToken(relay, env);
  if (!token) return { ok: false, error: `missing bearer token in env ${tokenEnv}` };

  const target = safeRelayUrl(relay.url);
  try {
    const res = await fetchImpl(relay.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(relay.timeout),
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
 * `relay.triage_mode === "deterministic_only"` and hub delivery is active.
 */
export function passthroughTriage(cfg: Config, fresh: readonly Signal[]): Triage {
  const defaultCategory = Object.keys(cfg.categories)[0] ?? "fyi";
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
