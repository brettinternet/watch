/**
 * Centralized collector runner.
 *
 * Runs registered `CollectorModule` instances with fail-closed per-instance secret scoping,
 * optional module prefiltering, stable signal deduplication, cursor filtering/advancement,
 * and `egress.ts` scrubbing.
 */
import { type Config, effectiveEgress, rank, type RelayEgress } from "../core/config";
import {
  mergeRedactions,
  type RedactionCounts,
  resolveEgressMode,
  scrubText,
  totalRedactions,
} from "../core/egress";
import type { HttpCache } from "../core/http";
import {
  type CollectorRegistry,
  type CollectorRuntimeHooks,
  type FollowupSweep,
  isOsPermissionError,
  type NormalizedSignal,
  normalizedToSignal,
  scopedCollectorEnv,
} from "./contract";
import { floorOf } from "./items";
import {
  advance,
  type Cursors,
  prune,
  readState,
  type Signal,
  type SourceFailures,
  sourceId,
  unseen,
  updateSourceFailures,
  type Windows,
  writeState,
} from "./signal";

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads a persisted cursor map from disk (empty object if missing). */
export function readCursors(path: string): Cursors {
  return readState<Cursors>(path);
}

/** Advances and prunes cursors for handled `NormalizedSignal`s or `Signal`s. */
export function advanceCursors(
  cursors: Cursors,
  handled: readonly (NormalizedSignal | Signal)[],
  minTs: string,
  windows: Windows = {},
): Cursors {
  const signals = handled.map((s) => ("sourceKind" in s ? normalizedToSignal(s) : s));
  return prune(advance(cursors, signals), minTs, windows);
}

/** Persists advanced + pruned cursors atomically (mode 0600). */
export function commitCursors(
  path: string,
  cursors: Cursors,
  handled: readonly (NormalizedSignal | Signal)[],
  minTs: string,
  windows: Windows = {},
): Cursors {
  const next = advanceCursors(cursors, handled, minTs, windows);
  writeState(path, next);
  return next;
}

/** Deduplicates normalized signals by `(sourceKind, instance, id)`, keeping first occurrence. */
export function dedupeNormalizedSignals(signals: readonly NormalizedSignal[]): NormalizedSignal[] {
  const seen = new Set<string>();
  const out: NormalizedSignal[] = [];
  for (const s of signals) {
    const key = `${s.sourceKind}\0${s.instance}\0${s.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export type ScrubNormalizedResult = {
  signals: NormalizedSignal[];
  redactions: RedactionCounts;
  totalRedactions: number;
  blocked: number;
  metadataOnly: number;
};

/**
 * Applies `egress.ts` policy uniformly to `NormalizedSignal`s:
 * - `block`: signal is dropped
 * - `metadata_only`: author/title/body replaced with redacted metadata summary
 * - `scrub_local`: title, body, and author are deterministically scrubbed
 * - `allow`: signal passes through unchanged
 */
export function scrubNormalizedSignals(
  signals: readonly NormalizedSignal[],
  egress: RelayEgress | undefined,
): ScrubNormalizedResult {
  const out: NormalizedSignal[] = [];
  const redactions: RedactionCounts = {};
  let blocked = 0;
  let metadataOnly = 0;

  for (const s of signals) {
    const mode = resolveEgressMode(egress, {
      kind: s.sourceKind,
      source: s.instance,
      ...(s.channel ? { channel: s.channel } : {}),
    });

    if (mode === "block") {
      blocked++;
      continue;
    }

    if (mode === "metadata_only") {
      metadataOnly++;
      const urgency = s.urgencyHint ?? "normal";
      const channel = s.channel ?? s.instance;
      const summary = `${urgency[0]!.toUpperCase()}${urgency.slice(1)}-priority signal in ${channel} (redacted on host; inspect locally)`;
      const { author: _dropAuthor, ...rest } = s;
      out.push({
        ...rest,
        title: summary,
        body: "",
      });
      continue;
    }

    if (mode === "scrub_local") {
      const titleRes = scrubText(s.title, egress);
      const bodyRes = scrubText(s.body, egress);
      mergeRedactions(redactions, titleRes.byType);
      mergeRedactions(redactions, bodyRes.byType);
      let author = s.author;
      if (author !== undefined) {
        const authorRes = scrubText(author, egress);
        mergeRedactions(redactions, authorRes.byType);
        author = authorRes.text;
      }
      out.push({
        ...s,
        title: titleRes.text,
        body: bodyRes.text,
        ...(author !== undefined ? { author } : {}),
      });
      continue;
    }

    out.push(s);
  }

  return {
    signals: out,
    redactions,
    totalRedactions: totalRedactions(redactions),
    blocked,
    metadataOnly,
  };
}

export type RunCollectorsOpts = {
  registry: CollectorRegistry;
  cfg: Config;
  env: Record<string, string | undefined>;
  stateDir: string;
  cursors: Cursors;
  minTs: string;
  since: string;
  windows?: Windows;
  skipped?: ReadonlySet<string>;
  prevSourceFailures?: SourceFailures;
  httpCache?: HttpCache;
  egress?: RelayEgress;
  hooks?: CollectorRuntimeHooks;
};

export type RunCollectorsResult = {
  allNormalized: NormalizedSignal[];
  unseenNormalized: NormalizedSignal[];
  scrubbedNormalized: NormalizedSignal[];
  egressRedactions: RedactionCounts;
  egressTotalRedactions: number;
  egressBlocked: number;
  egressMetadataOnly: number;
  all: Signal[];
  unseen: Signal[];
  followupSweeps: FollowupSweep[];
  ran: Set<string>;
  sourceCounts: Record<string, number>;
  nextSourceFailures: SourceFailures;
  hardFailures: string[];
  transientWarnings: string[];
};

/**
 * Executes all due configured collectors from `registry` concurrently with fail-closed per-instance
 * secret isolation, runs optional `prefilter`, deduplicates, filters by `cursors`/`minTs`/`windows`,
 * applies priority floors, and produces `egress.ts`-scrubbed normalized signals.
 */
export async function runCollectors(opts: RunCollectorsOpts): Promise<RunCollectorsResult> {
  const {
    registry,
    cfg,
    env,
    stateDir,
    cursors,
    minTs,
    since,
    windows = {},
    skipped = new Set<string>(),
    prevSourceFailures = {},
    httpCache,
    egress = effectiveEgress(cfg.node),
    hooks,
  } = opts;

  const vips = new Set(Object.keys(cfg.standalone_triage.vips));
  const ran = new Set<string>();
  const sourceFailed = new Map<string, string>();
  const permissionWarnings: string[] = [];

  type Entry = { kind: string; instance: string; id: string; config: unknown };
  const entries: Entry[] = [];
  for (const [kind, instances] of Object.entries(cfg.collectors)) {
    for (const [instance, config] of Object.entries(instances)) {
      entries.push({ kind, instance, id: `${kind}/${instance}`, config });
    }
  }

  const followupSweeps: FollowupSweep[] = [];
  const perSource = await Promise.all(
    entries.map(async ({ kind, instance, id, config }): Promise<NormalizedSignal[]> => {
      if (skipped.has(id)) return [];
      const mod = registry.get(kind);
      if (!mod) {
        sourceFailed.set(id, `no collector registered for kind "${kind}"`);
        return [];
      }
      const windowTs = windows[id];
      const effectiveSince = windowTs ? new Date(Number(windowTs) * 1000).toISOString() : since;
      const scopedEnv = scopedCollectorEnv(mod, instance, env);
      try {
        const res = await mod.collect({
          instance,
          config,
          stateDir,
          env: scopedEnv,
          since: effectiveSince,
          vips,
          ...(httpCache ? { httpCache } : {}),
          ...(hooks ? { hooks } : {}),
        });
        const filtered = mod.prefilter ? mod.prefilter(res.signals, config) : [...res.signals];
        if (res.followupSweep) followupSweeps.push(res.followupSweep);
        ran.add(id);
        return filtered;
      } catch (e) {
        if (isOsPermissionError(e)) {
          permissionWarnings.push(
            `source ${id}: missing OS permission (${errorMessage(e)}); run task doctor for details`,
          );
          return [];
        }
        sourceFailed.set(id, errorMessage(e));
        return [];
      }
    }),
  );

  const {
    next: nextSourceFailures,
    hard: hardFailures,
    transient: transientWarnings,
  } = updateSourceFailures({
    previous: prevSourceFailures,
    ran,
    failed: sourceFailed,
    skipped,
    isNonCritical: (kind) => registry.isNonCritical(kind),
  });

  const allNormalized = dedupeNormalizedSignals(perSource.flat());
  const bySignalKey = new Map<string, NormalizedSignal>();
  const all: Signal[] = allNormalized.map((n) => {
    const s = normalizedToSignal(n);
    bySignalKey.set(`${s.kind}\0${s.source}\0${s.key}`, n);
    return s;
  });

  const unseenSignals = unseen(all, cursors, minTs, windows)
    .sort(
      (a, b) =>
        sourceId(a).localeCompare(sourceId(b)) ||
        a.channel.localeCompare(b.channel) ||
        a.time.localeCompare(b.time),
    )
    .map((s) => {
      const floor = floorOf(cfg, s);
      return floor && (!s.floor || rank(floor) > rank(s.floor)) ? { ...s, floor } : s;
    });

  const unseenNormalized = unseenSignals.map((s) => {
    const orig = bySignalKey.get(`${s.kind}\0${s.source}\0${s.key}`)!;
    if (!s.floor) return orig;
    const origUrgency = orig.urgencyHint ?? "normal";
    const nextUrgency = rank(s.floor) > rank(origUrgency) ? s.floor : origUrgency;
    const nextTags = orig.tags?.includes("priority_floor")
      ? orig.tags
      : [...(orig.tags ?? []), "priority_floor"].sort();
    return {
      ...orig,
      ...(nextUrgency !== "none" ? { urgencyHint: nextUrgency } : {}),
      tags: nextTags,
    };
  });

  const scrubbed = scrubNormalizedSignals(unseenNormalized, egress);

  const sourceCounts = Object.fromEntries(
    [...ran].sort().map((id) => [id, all.filter((s) => sourceId(s) === id).length]),
  );

  return {
    allNormalized,
    unseenNormalized,
    scrubbedNormalized: scrubbed.signals,
    egressRedactions: scrubbed.redactions,
    egressTotalRedactions: scrubbed.totalRedactions,
    egressBlocked: scrubbed.blocked,
    egressMetadataOnly: scrubbed.metadataOnly,
    all,
    unseen: unseenSignals,
    followupSweeps,
    ran,
    sourceCounts,
    nextSourceFailures,
    hardFailures,
    transientWarnings: [...permissionWarnings, ...transientWarnings],
  };
}
