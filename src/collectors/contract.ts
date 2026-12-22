/**
 * Uniform Collector plugin contract (`docs/edge-relay-2027.md` §3).
 *
 * Every signal source implements `CollectorModule<TConfig>` and self-registers with
 * `CollectorRegistry`. `NormalizedSignal` carries deterministic factual `tags` for hub-side
 * rules and intentionally carries no trust or taint field: the hub maps the authenticated node
 * to a trust profile and labels.
 */
import type { z } from "zod";
import { registerSourceSchema, reorderSourceSchemas, unregisterSourceSchema } from "../core/config";
import type { HttpCache } from "../core/http";
import { deriveSignalTags, deriveSignalUrgency } from "../core/relay";
import { clip, minimalEnv, type Signal } from "../core/types";

export type UrgencyHint = "low" | "normal" | "high" | "emergency";

export interface NormalizedSignal {
  /** Stable source-unique key for dedupe and cursors. */
  readonly id: string;
  /** Collector kind, e.g. "slack", "github", "linear", "traffic". */
  readonly sourceKind: string;
  /** Named config instance, e.g. "acme". */
  readonly instance: string;
  /** ISO-8601 UTC timestamp. */
  readonly timestamp: string;
  readonly title: string;
  readonly body: string;
  readonly url?: string;
  readonly author?: string;
  readonly channel?: string;
  readonly urgencyHint?: UrgencyHint;
  /** Deterministic event tags for hub-side rules (e.g. "pr_ci_passed", "direct_message"). */
  readonly tags?: readonly string[];
  readonly metadata?: Record<string, string | number | boolean>;
}

export type DoctorCheck = {
  status: "ok" | "warn" | "fail";
  name: string;
  detail: string;
};

/** Optional hooks used by standalone triage for source-specific post-collection features. */
export type CollectorRuntimeHooks = {
  slackMarkRead?: boolean;
  onSlackServer?: (instance: string, server: unknown) => void;
  onMailRead?: (instance: string) => void;
};

export interface CollectorContext<TConfig = unknown> {
  readonly instance: string;
  readonly config: TConfig;
  readonly stateDir: string;
  /** Fail-closed scoped env: safe base vars + only `<secretEnvPrefix><INSTANCE>_*`. */
  readonly env: Record<string, string>;
  /** ISO-8601 UTC lower bound for fetches. */
  readonly since: string;
  /** Lowercased VIP emails, which skip a source's exclusions. */
  readonly vips: ReadonlySet<string>;
  /** Shared conditional-GET ETag/Last-Modified cache persisted by the runner. */
  readonly httpCache?: HttpCache;
  readonly hooks?: CollectorRuntimeHooks;
}

export interface FollowupCandidate {
  /** Stable conversation/item anchor key, e.g. `imessage:personal:<chat_guid>` or `mail:personal:<id>`. */
  readonly anchorKey: string;
  readonly sourceKind: string;
  readonly instance: string;
  readonly channel: string;
  readonly author?: string;
  readonly summary: string;
  readonly details?: string;
  readonly url?: string;
  /** ISO-8601 UTC timestamp of earliest unresolved ask in the thread/item. */
  readonly firstSeenAt: string;
  /** ISO-8601 UTC timestamp of latest unanswered activity (used for dedupe and re-opening). */
  readonly lastActivityAt: string;
  readonly urgencyHint?: UrgencyHint;
  readonly tags?: readonly string[];
}

export interface FollowupResolvedAnchor {
  readonly anchorKey: string;
  readonly reason: string;
}

export interface FollowupSweep {
  readonly sourceKind: string;
  readonly instance: string;
  readonly candidates: readonly FollowupCandidate[];
  /** All currently unresolved anchors within the collector window (enables auto-close when `complete: true`). */
  readonly activeAnchors: readonly string[];
  /** Explicit resolution evidence observed during this sweep (e.g. replied in Messages/Mail). */
  readonly resolvedAnchors?: readonly FollowupResolvedAnchor[];
  readonly syncedAt: string;
  /** True when the sweep covered the full window without hitting truncation caps. */
  readonly complete: boolean;
}

export interface CollectorResult {
  readonly signals: readonly NormalizedSignal[];
  readonly followupSweep?: FollowupSweep;
}

export interface CollectorDoctorContext<TConfig = unknown> {
  readonly root: string;
  readonly stateDir: string;
  readonly instance: string;
  readonly config: TConfig;
  /** Fail-closed scoped env: safe base vars + only `<secretEnvPrefix><INSTANCE>_*`. */
  readonly env: Record<string, string>;
  /** Configured VIP emails (for optional cache cross-checks). */
  readonly vips?: readonly string[];
}

export interface CollectorModule<TConfig = unknown> {
  readonly kind: string;
  readonly configSchema: z.ZodType<TConfig>;
  /** Explicit env prefix allowlist (e.g. "SLACK_", "LINEAR_"). Undefined = no secrets passed. */
  readonly secretEnvPrefix?: string;
  readonly defaultSchedule?: string | false;
  /** Optional CLI binaries required on PATH when this collector is configured (checked by doctor). */
  readonly requiredTools?: readonly string[];
  /** Whether a single isolated collection failure warns instead of paging. Defaults to false. */
  readonly nonCritical?: boolean;
  readonly collect: (ctx: CollectorContext<TConfig>) => Promise<CollectorResult>;
  readonly prefilter?: (
    signals: readonly NormalizedSignal[],
    config: TConfig,
  ) => NormalizedSignal[];
  readonly doctorChecks?: (ctx: CollectorDoctorContext<TConfig>) => Promise<DoctorCheck[]>;
}

const KIND_RE = /^[a-z][a-z0-9]{0,31}$/;
const SECRET_PREFIX_RE = /^[A-Z][A-Z0-9_]*_$/;

/**
 * Builds a fail-closed environment for one collector instance.
 * Preserves only safe base variables (`minimalEnv`) plus `<secretEnvPrefix><INSTANCE>_*` when
 * the collector declares `secretEnvPrefix`. Collectors without `secretEnvPrefix` receive zero
 * secrets.
 */
export function scopedCollectorEnv(
  module: Pick<CollectorModule, "secretEnvPrefix">,
  instance: string,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out = minimalEnv(env);
  if (!module.secretEnvPrefix) return out;
  const instancePrefix = `${module.secretEnvPrefix}${instance.toUpperCase()}_`;
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.startsWith(instancePrefix)) {
      out[key] = value;
    }
  }
  return out;
}

/** Converts a legacy/triage `Signal` into a `NormalizedSignal` with deterministic tags and no trust/taint fields. */
export function signalToNormalized(s: Signal): NormalizedSignal {
  const firstLine = s.text.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? "";
  const title = clip(firstLine || `${s.author} in ${s.channel}`, 120);
  const urgency = deriveSignalUrgency(s);
  const urgencyHint: UrgencyHint = urgency === "none" ? "low" : urgency;
  const tags = deriveSignalTags(s);

  const metadata: Record<string, string | number | boolean> = { ts: s.ts };
  if (s.stream !== undefined) metadata.stream = s.stream;
  if (s.thread !== undefined) metadata.thread = s.thread;
  if (s.to !== undefined) metadata.to = s.to;
  if (s.bot) metadata.bot = true;
  if (s.fromMe) metadata.fromMe = true;
  if (s.email !== undefined) metadata.email = s.email;
  if (s.authorTitle !== undefined) metadata.authorTitle = s.authorTitle;

  return {
    id: s.key,
    sourceKind: s.kind,
    instance: s.source,
    timestamp: s.time,
    title,
    body: s.text,
    ...(s.url !== undefined ? { url: s.url } : {}),
    ...(s.author ? { author: s.author } : {}),
    ...(s.channel ? { channel: s.channel } : {}),
    urgencyHint,
    tags,
    metadata,
  };
}

/** Converts a `NormalizedSignal` into a `Signal` for cursor/triage consumers. */
export function normalizedToSignal(n: NormalizedSignal): Signal {
  const meta = n.metadata;
  const parsedMs = Date.parse(n.timestamp);
  const fallbackTs = Number.isFinite(parsedMs) ? (parsedMs / 1000).toFixed(3) : "0";
  const ts = typeof meta?.ts === "string" ? meta.ts : fallbackTs;
  return {
    key: n.id,
    source: n.instance,
    kind: n.sourceKind,
    channel: n.channel ?? n.instance,
    ts,
    time: n.timestamp,
    author: n.author ?? n.sourceKind,
    text: n.body || n.title,
    ...(n.url !== undefined ? { url: n.url } : {}),
    ...(typeof meta?.stream === "string" ? { stream: meta.stream } : {}),
    ...(typeof meta?.thread === "string" ? { thread: meta.thread } : {}),
    ...(typeof meta?.to === "string" ? { to: meta.to } : {}),
    ...(meta?.bot === true ? { bot: true as const } : {}),
    ...(meta?.fromMe === true ? { fromMe: true as const } : {}),
    ...(typeof meta?.email === "string" ? { email: meta.email } : {}),
    ...(typeof meta?.authorTitle === "string" ? { authorTitle: meta.authorTitle } : {}),
  };
}

/** Central registry for self-registering `CollectorModule` plugins. */
export class CollectorRegistry {
  private readonly modules = new Map<string, CollectorModule<any>>();
  private readonly syncConfigSchemas: boolean;

  constructor(opts: { syncConfigSchemas?: boolean } = {}) {
    this.syncConfigSchemas = opts.syncConfigSchemas ?? true;
  }

  register<TConfig>(module: CollectorModule<TConfig>): this {
    if (!KIND_RE.test(module.kind)) {
      throw new Error(`collector kind "${module.kind}" must match ${KIND_RE}`);
    }
    if (this.modules.has(module.kind)) {
      throw new Error(`collector kind "${module.kind}" is already registered`);
    }
    if (module.secretEnvPrefix !== undefined && !SECRET_PREFIX_RE.test(module.secretEnvPrefix)) {
      throw new Error(
        `collector "${module.kind}" secretEnvPrefix "${module.secretEnvPrefix}" must be uppercase and end with "_"`,
      );
    }
    this.modules.set(module.kind, module);
    if (this.syncConfigSchemas) {
      registerSourceSchema(module.kind, module.configSchema, {
        ...(module.secretEnvPrefix ? { secretEnvPrefix: module.secretEnvPrefix } : {}),
      });
    }
    return this;
  }

  unregister(kind: string): boolean {
    const mod = this.modules.get(kind);
    if (!mod) return false;
    this.modules.delete(kind);
    if (this.syncConfigSchemas) {
      unregisterSourceSchema(kind, mod.secretEnvPrefix);
    }
    return true;
  }

  /** Reorders registered collectors so `kinds` appear first in canonical order, preserving any extra kinds after them. */
  reorder(kinds: readonly string[]): this {
    const ordered: [string, CollectorModule<any>][] = [];
    const seen = new Set<string>();
    for (const kind of kinds) {
      if (seen.has(kind)) continue;
      const mod = this.modules.get(kind);
      if (mod) {
        ordered.push([kind, mod]);
        seen.add(kind);
      }
    }
    for (const [kind, mod] of this.modules) {
      if (!seen.has(kind)) ordered.push([kind, mod]);
    }
    this.modules.clear();
    for (const [kind, mod] of ordered) this.modules.set(kind, mod);
    if (this.syncConfigSchemas) {
      reorderSourceSchemas(this.kinds());
    }
    return this;
  }

  get(kind: string): CollectorModule<any> | undefined {
    return this.modules.get(kind);
  }

  require(kind: string): CollectorModule<any> {
    const mod = this.modules.get(kind);
    if (!mod) throw new Error(`unknown collector kind "${kind}"`);
    return mod;
  }

  has(kind: string): boolean {
    return this.modules.has(kind);
  }

  kinds(): string[] {
    return [...this.modules.keys()];
  }

  all(): CollectorModule<any>[] {
    return [...this.modules.values()];
  }

  isNonCritical(kind: string): boolean {
    return Boolean(this.modules.get(kind)?.nonCritical);
  }
}

/** Singleton central registry that collector modules self-register into on import. */
export const collectorRegistry = new CollectorRegistry();

/**
 * Error indicating a collector lacks a host operating-system permission
 * (e.g. macOS Full Disk Access, Automation / TCC, or filesystem EPERM/EACCES).
 * Collection runners treat this as a warning rather than a hard run failure so
 * one missing OS grant cannot hold a scheduled job in a failure streak.
 */
export class OsPermissionError extends Error {
  readonly permission?: string;
  constructor(message: string, permission?: string) {
    super(message);
    this.name = "OsPermissionError";
    if (permission) this.permission = permission;
  }
}

const OS_PERMISSION_RE =
  /\b(?:EPERM|EACCES|SQLITE_AUTH)\b|operation not permitted|authorization denied|-1743\b|not authorized to send apple events|full disk access/i;

/** Returns true when an error reflects a missing OS permission grant rather than a transient or logic failure. */
export function isOsPermissionError(err: unknown): boolean {
  if (err instanceof OsPermissionError) return true;
  if (typeof err === "object" && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (code === "EPERM" || code === "EACCES" || code === "SQLITE_AUTH") return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return OS_PERMISSION_RE.test(msg);
}
