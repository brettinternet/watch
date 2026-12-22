import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  actionRuns,
  type Item,
  itemKey,
  loudPriority,
  loudRuns,
  recordReplies,
  type Run,
  runAction,
} from "./actions";
import { runBuiltins } from "./builtins";
import {
  type Config,
  due,
  effectiveEgress,
  inWorkHours,
  loadConfig,
  type Priority,
  rank,
  sourceEntries,
  sourceIds,
} from "../core/config";
import {
  applyEgressToFollowups,
  mergeRedactions,
  type RedactionCounts,
  totalRedactions,
} from "../core/egress";
import type { HttpCache } from "../core/http";
import { type ConsumerLease, formatLease, readLease } from "../core/lease";
import { formatPause, type PauseState, readPause } from "../core/pause";
import {
  type AgentInboxFollowupCandidateEvent,
  type AgentInboxFollowupSyncEvent,
  type AgentInboxSignalEvent,
  type AgentInboxUpdateEvent,
  buildBriefingInboxEvent,
  buildEmergencyPassthroughNotification,
  buildFollowupCandidateEventWithEgress,
  buildFollowupSyncEventWithEgress,
  buildRelaySnapshotWithEgress,
  buildSignalEventWithEgress,
  effectivePassthroughPriority,
  isSpoolPushActive,
  partitionPlansByPassthrough,
  passthroughTriage,
  pushRelaySnapshot,
  relayHost,
  relayInboxUrl,
  relayMode,
  type RelaySnapshotPayload,
  relayToken,
  relayTokenEnvName,
  safeRelayUrl,
  writeRelayExport,
} from "../core/relay";
import { openSpool, spoolPath } from "../core/spool";
import {
  floorOf,
  itemLine,
  type Notified,
  record,
  repeat,
  retentionFrom,
  toItems,
  type Triaged,
} from "../collectors/items";
import { refreshOwners } from "../collectors/owners";
import {
  type CollectorRuntimeHooks,
  collectorRegistry,
  type FollowupSweep,
  isOsPermissionError,
} from "../collectors/registry";
import { advanceCursors, readCursors, runCollectors } from "../collectors/runner";
import {
  type CollectCtx,
  type Collected,
  type Cursors,
  latest,
  nextCollected,
  readState,
  type Signal,
  type SourceFailures,
  type SourceWindowInput,
  sourceId,
  sourceWindows,
  unseen,
  updateSourceFailures,
  type Windows,
  writeState,
} from "../collectors/signal";
import { type PrOutcome, prOutcome } from "../collectors/sources/github";
import { type JiraOutcome, jiraOutcome } from "../collectors/sources/jira";
import {
  directWebApiAllowed,
  mapLimit,
  myReactions,
  type SavedItem,
  SLACK_CONCURRENCY,
  type SlackServer,
  slackSaved,
  slackSavedMessage,
} from "../collectors/sources/slack";
import { trashUspsMessages, uspsMessageIds } from "../collectors/sources/usps";
import { deterministicTriage } from "./deterministic";
import {
  changes,
  digest,
  due as dueFollowups,
  type Evidence,
  type Followups,
  ledgerPath,
  type Loop,
  remind,
  save as saveFollowups,
  savedLoopId,
  stillOpen,
  syncSaved,
  track,
  update as updateFollowups,
  watchedJira,
  watchedPrs,
  watchedSlackReactions,
} from "./followups";
import { type Inbox, inboxPath, readInbox, recordInbox, writeInbox } from "./inbox";
import { capSignals, joinSummary, triage, type Triage } from "./llm";
import { assembleNotifications, type NotificationPlan, notify, tellArgv } from "./notify";
import { recheck } from "./recheck";
import type { ResearchBrief, ResearchLog } from "./research";
import { appendRunLog, type RunLog } from "./stats";
import { syncTodos } from "./todo";
import { executeTriggers, triggerLine, type TriggerRun } from "./triggers";
import { verify } from "./verify";

export const NOOP = 78; // noon.yaml noop_exit_code: nothing new or nothing worth notifying

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const exitCode = (failures: readonly string[], notified: boolean): number =>
  failures.length > 0 ? 1 : notified ? 0 : NOOP;

export type RunPlan = {
  now: number;
  afterHours: Priority | undefined;
  minPriority: Priority;
  from: number;
  minTs: string;
  since: string;
  cursors: Cursors;
  cursorsFile: "cursors.json" | "after-hours-cursors.json";
  collectedFile: "collected.json" | "after-hours-collected.json";
  ownCollected: Collected;
  sources: SourceWindowInput[];
  hasScheduled: boolean;
  windows: Windows;
  skipped: Set<string>;
  notifiedFrom: number;
  lastWorkRecorded?: number;
};

/** Phase 1 (pure): resolve work-hours mode, lookback windows, due sources, and cursor snapshots. */
export function planRun(opts: {
  cfg: Config;
  now: number;
  handled: Cursors;
  held: Cursors;
  workCollected: Collected;
  afterHoursCollected: Collected;
  lastWorkRecorded?: number;
  pause?: PauseState;
}): RunPlan {
  const { cfg, now, handled, held, workCollected, afterHoursCollected, lastWorkRecorded, pause } =
    opts;
  const pausedAfterHours = pause?.mode === "after_hours";
  const st = cfg.standalone_triage;
  const afterHours =
    !pausedAfterHours && inWorkHours(st.work_hours, new Date(now))
      ? undefined
      : st.notify.after_hours_min_priority;
  const minPriority = afterHours ?? st.notify.min_priority;
  // After hours, scanned messages advance separate cursors, so they stay unhandled until the
  // next work-hours run summarizes them.
  const cursors = afterHours ? latest(handled, held) : handled;
  const cursorsFile = afterHours ? "after-hours-cursors.json" : "cursors.json";
  const collectedFile = afterHours ? "after-hours-collected.json" : "collected.json";
  const ownCollected = afterHours ? afterHoursCollected : workCollected;
  const from = now - st.max_age;
  const minTs = String(Math.floor(from / 1000));
  const since = new Date(from).toISOString();
  const sources = sourceEntries(cfg).map(([id, s]) => ({
    id,
    ...(s.schedule ? { schedule: s.schedule } : {}),
  }));
  const hasScheduled = sources.some((s) => s.schedule !== undefined);
  const { windows, skipped, retentionBounds } = sourceWindows({
    sources,
    workCollected,
    afterHoursCollected: afterHours ? ownCollected : undefined,
    afterHours: Boolean(afterHours),
    from,
    now,
    lastWorkFallback: lastWorkRecorded,
    isDue: due,
  });
  const notifiedFrom = retentionFrom(from, undefined, retentionBounds);
  return {
    now,
    afterHours,
    minPriority,
    from,
    minTs,
    since,
    cursors,
    cursorsFile,
    collectedFile,
    ownCollected,
    sources,
    hasScheduled,
    windows,
    skipped,
    notifiedFrom,
    ...(lastWorkRecorded !== undefined ? { lastWorkRecorded } : {}),
  };
}

export type Collector = [id: string, collect: (ctx: CollectCtx) => Promise<Signal[]>];

export type CollectResult = {
  all: Signal[];
  unseen: Signal[];
  fresh: Signal[];
  dropped: Signal[];
  followupSweeps: FollowupSweep[];
  totalNew: number;
  truncated: number;
  ran: Set<string>;
  sourceCounts: Record<string, number>;
  nextSourceFailures: SourceFailures;
  hardFailures: string[];
  transientWarnings: string[];
};

/** Phase 2: run due collectors concurrently via `collectorRegistry`, partition failures, and normalize/sort/floor/cap fresh signals. */
export async function collectPhase(opts: {
  cfg: Config;
  plan: RunPlan;
  ctx: CollectCtx;
  collectors?: readonly Collector[];
  hooks?: CollectorRuntimeHooks;
  prevSourceFailures: SourceFailures;
}): Promise<CollectResult> {
  const { cfg, plan, ctx, collectors, hooks, prevSourceFailures } = opts;

  if (!collectors) {
    const result = await runCollectors({
      registry: collectorRegistry,
      cfg,
      env: ctx.env,
      stateDir: ctx.stateDir,
      cursors: plan.cursors,
      minTs: plan.minTs,
      since: plan.since,
      windows: plan.windows,
      skipped: plan.skipped,
      prevSourceFailures,
      httpCache: ctx.httpCache,
      hooks,
    });
    const capped = capSignals(cfg.standalone_triage, result.unseen);
    return {
      all: result.all,
      unseen: result.unseen,
      fresh: capped.signals,
      dropped: capped.dropped,
      followupSweeps: result.followupSweeps,
      totalNew: result.unseen.length,
      truncated: capped.truncated,
      ran: result.ran,
      sourceCounts: result.sourceCounts,
      nextSourceFailures: result.nextSourceFailures,
      hardFailures: result.hardFailures,
      transientWarnings: result.transientWarnings,
    };
  }

  const ran = new Set<string>();
  const sourceFailed = new Map<string, string>();
  const permissionWarnings: string[] = [];
  const collected = await Promise.all(
    collectors.map(async ([id, collect]) => {
      if (plan.skipped.has(id)) return [];
      const window = plan.windows[id];
      try {
        const signals = await collect(
          window ? { ...ctx, since: new Date(Number(window) * 1000).toISOString() } : ctx,
        );
        ran.add(id);
        return signals;
      } catch (e) {
        if (isOsPermissionError(e)) {
          permissionWarnings.push(
            `source ${id}: missing OS permission (${message(e)}); run task doctor for details`,
          );
          return [];
        }
        sourceFailed.set(id, message(e));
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
    skipped: plan.skipped,
    isNonCritical: (kind) => collectorRegistry.isNonCritical(kind),
  });
  const allWarnings = [...permissionWarnings, ...transientWarnings];
  const all = collected.flat();
  // Each channel's messages stay together in time order, so triage reads them as conversations.
  const unseenSignals = unseen(all, plan.cursors, plan.minTs, plan.windows)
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
  const sourceCounts = Object.fromEntries(
    [...ran].sort().map((id) => [id, all.filter((s) => sourceId(s) === id).length]),
  );
  // Cap backlog spikes before triage so m1..mN stay aligned across triage, verify, toItems, and
  // cursor advancement (dropped signals keep their cursors untouched for the next run).
  const capped = capSignals(cfg.standalone_triage, unseenSignals);
  return {
    all,
    unseen: unseenSignals,
    fresh: capped.signals,
    dropped: capped.dropped,
    followupSweeps: [],
    totalNew: unseenSignals.length,
    truncated: capped.truncated,
    ran,
    sourceCounts,
    nextSourceFailures,
    hardFailures,
    transientWarnings: allWarnings,
  };
}

type TriageEvaluation = {
  result?: Triage;
  checked: Map<string, string[]>;
  briefs: Map<string, ResearchBrief>;
  research: ResearchLog[];
  failures: string[];
  usedDeterministicRelayFallback?: boolean;
};

/** Phase 3a: refresh owners, run triage, and verify/research context. */
async function evaluateTriage(opts: {
  root: string;
  cfg: Config;
  servers: Map<string, SlackServer>;
  fresh: Signal[];
  afterHours: Priority | undefined;
  sent: Notified;
  now: number;
  deterministicOnly?: boolean;
}): Promise<TriageEvaluation> {
  const { root, cfg, servers, fresh, afterHours, sent, now, deterministicOnly = false } = opts;
  let result: Triage | undefined;
  let checked = new Map<string, string[]>();
  let briefs = new Map<string, ResearchBrief>();
  const research: ResearchLog[] = [];
  const failures: string[] = [];
  let usedDeterministicRelayFallback = false;
  if (fresh.length === 0) return { checked, briefs, research, failures };
  try {
    result = deterministicTriage(cfg, fresh, afterHours, { now, sent });
    if (result) {
      console.log("triage: deterministic (skipped LLM)");
    } else if (deterministicOnly) {
      result = passthroughTriage(cfg, fresh);
      usedDeterministicRelayFallback = true;
      console.log("triage: deterministic_only relay mode (skipped LLM)");
    } else {
      // Stale ownership only costs context, so a failed refresh keeps the last one.
      await refreshOwners(root, cfg, process.env, now).catch((e: unknown) =>
        console.warn(`owners: ${message(e)}`),
      );
      result = await triage(root, cfg, fresh, [], afterHours, { sent, fast: true });
      // Filled as research runs finish, so their cost is logged even if the second pass fails.
      try {
        ({
          triage: result,
          checked,
          briefs,
        } = await verify(root, cfg, servers, fresh, result, {
          afterHours,
          sent,
          research,
        }));
      } catch (e) {
        failures.push(`context: ${message(e)}`); // the first pass still stands
      }
    }
  } catch (e) {
    failures.push(`llm: ${message(e)}`);
  }
  return {
    result,
    checked,
    briefs,
    research,
    failures,
    ...(usedDeterministicRelayFallback ? { usedDeterministicRelayFallback } : {}),
  };
}

type FollowupsEvaluation = {
  ledgerFile: string;
  ledgerBefore: Followups;
  ledger: Followups;
  digesting: boolean;
  lastDigestPath: string;
  reminders: [string, Loop][];
  listed: [string, Loop][];
  still: string[];
  failures: string[];
};

/** Phase 3b: gather follow-up evidence (PRs, Jira outcomes & Slack reactions), update ledger, and recheck due asks. */
export async function evaluateFollowups(opts: {
  root: string;
  stateDir: string;
  cfg: Config;
  servers: Map<string, SlackServer>;
  ran: Set<string>;
  all: Signal[];
  fresh: Signal[];
  afterHours: Priority | undefined;
  now: number;
  mailRead?: Set<string>;
  fetchJiraOutcome?: typeof jiraOutcome;
}): Promise<FollowupsEvaluation> {
  const {
    root,
    stateDir,
    cfg,
    servers,
    ran,
    all,
    fresh,
    afterHours,
    now,
    mailRead,
    fetchJiraOutcome = jiraOutcome,
  } = opts;
  const failures: string[] = [];
  // Follow-ups close on what this run collected and the PRs/issues they watch. After hours, held
  // items come back in the work-hours summary, which opens and reminds them.
  const ledgerFile = ledgerPath(root);
  const ledgerBefore = readState<Followups>(ledgerFile);
  const prs = new Map<string, PrOutcome>();
  const jira = new Map<string, JiraOutcome>();
  // My reactions on Slack asks and their thread roots answer them; reading them needs the
  // desktop session's web API.
  const reacted = new Map<string, Map<string, string[]>>();
  const savedBySource = new Map<string, Map<string, SavedItem>>();
  const newSaved: { item: SavedItem; signal?: Signal }[] = [];
  const asked = watchedSlackReactions(
    ledgerBefore,
    new Map([...servers].map(([name, server]) => [name, server.me.mine])),
  );
  const jiraTargets = watchedJira(ledgerBefore).filter(
    ({ source }) => ran.has(`jira/${source}`) && Boolean(cfg.collectors.jira[source]),
  );
  const byKey = new Map(all.map((s) => [s.key, s]));
  await Promise.all([
    ...watchedPrs(ledgerBefore, all).map(async (key) => {
      const [, repo, n] = /^github:(.+)#(\d+)$/.exec(key)!;
      try {
        prs.set(key, await prOutcome(repo!, Number(n), process.env));
      } catch (e) {
        console.error(`follow-up look-up ${repo}#${n}: ${message(e)}`);
      }
    }),
    ...jiraTargets.map(async ({ key, source, issue }) => {
      try {
        jira.set(
          key,
          await fetchJiraOutcome(source, cfg.collectors.jira[source]!, issue, process.env),
        );
      } catch (e) {
        console.error(`follow-up jira ${key}: ${message(e)}`);
      }
    }),
    ...[...servers]
      .filter(([name]) => asked.has(name) && directWebApiAllowed(name, process.env))
      .map(async ([name, server]) => {
        try {
          reacted.set(name, await myReactions(name, server, process.env, asked.get(name)!));
        } catch (e) {
          console.error(`follow-up reactions ${name}: ${message(e)}`);
        }
      }),
    ...[...servers]
      .filter(([name]) => cfg.collectors.slack[name]?.saved)
      .map(async ([name, server]) => {
        try {
          const source = cfg.collectors.slack[name]!;
          const items = await slackSaved(name, source, server);
          savedBySource.set(
            name,
            new Map(items.map((item) => [`${item.channel}:${item.ts}`, item])),
          );
          const unseenSaved = items.filter((item) => !ledgerBefore[savedLoopId(item.key)]);
          const hydrated = await mapLimit(unseenSaved, SLACK_CONCURRENCY, async (item) => ({
            item,
            signal: byKey.get(item.key) ?? (await slackSavedMessage(name, source, server, item)),
          }));
          newSaved.push(...hydrated);
        } catch (e) {
          console.error(`follow-up saved ${name}: ${message(e)}`);
        }
      }),
  ]);
  const evidence: Evidence = {
    ran,
    signals: all,
    now,
    slack: new Map(
      [...servers].map(([name, server]) => {
        const { max_channels, max_messages_per_channel } = cfg.collectors.slack[name]!;
        const caps = { maxChannels: max_channels, maxMessages: max_messages_per_channel };
        const saved = savedBySource.get(name);
        return [
          name,
          {
            mine: server.me.mine,
            reacted: reacted.get(name) ?? new Map(),
            ...(saved ? { saved } : {}),
            ...caps,
          },
        ];
      }),
    ),
    prs,
    jira,
    mail: new Map(
      Object.entries(cfg.collectors.mail)
        .filter(([name, source]) => source.unread_only && (!mailRead || mailRead.has(name)))
        .map(([name, source]) => [name, { maxMessages: source.max_messages }]),
    ),
  };
  const st = cfg.standalone_triage;
  let ledger: Followups = updateFollowups(ledgerBefore, evidence, st.followups);
  if (newSaved.length) {
    ledger = syncSaved(ledger, newSaved, {
      now,
      work: st.work_hours,
      first: st.followups.first,
      sources: st.followups.sources ? new Set(st.followups.sources) : undefined,
    });
  }
  // The digest lists every waiting follow-up at the first work-hours run after each occurrence.
  const lastDigestPath = join(stateDir, "last-digest");
  const lastDigest = existsSync(lastDigestPath)
    ? Date.parse(readFileSync(lastDigestPath, "utf8")) || undefined
    : undefined;
  const { digest: digestAt } = st.followups;
  const digesting = !afterHours && digestAt !== false && due(digestAt, lastDigest, now);
  const remindable = (l: Followups) =>
    afterHours ? [] : dueFollowups(l, evidence, fresh, st.followups.reminders);
  const listable = (l: Followups) => (digesting ? digest(l, evidence) : remindable(l));
  // Asks about to remind may have been handled by someone else since.
  try {
    const ids = [...remindable(ledger), ...listable(ledger)].map(([id]) => id);
    if (ids.length) ledger = await recheck(cfg, servers, ledger, ids, now);
  } catch (e) {
    failures.push(`recheck: ${message(e)}`); // reminders go out unchecked
  }
  const reminders = remindable(ledger);
  const listed = listable(ledger);
  const still = stillOpen(
    listed.map(([, l]) => l),
    now,
  );
  return {
    ledgerFile,
    ledgerBefore,
    ledger,
    digesting,
    lastDigestPath,
    reminders,
    listed,
    still,
    failures,
  };
}

export type DeliveryDecision = {
  triaged?: Triaged;
  items: Item[];
  news: Item[];
  priority: Priority;
  runs: Run[];
  actionNames: string[];
  commands: Run[];
  builtins: Run[];
  loud: Run[];
  above: boolean;
  carrier: boolean;
  plans: NotificationPlan[];
  carried: Item[];
  logItems?: NonNullable<RunLog["items"]>;
};

/** Phase 4 (pure): apply repeat suppression, select actions, and assemble notification plans. */
export function decideDelivery(opts: {
  cfg: Config;
  result: Triage | undefined;
  fresh: Signal[];
  sent: Notified;
  afterHours: Priority | undefined;
  minPriority: Priority;
  now: number;
  reminders: readonly [string, Loop][];
  listed: readonly [string, Loop][];
  still: readonly string[];
  loudTriggers?: readonly TriggerRun[];
}): DeliveryDecision {
  const {
    cfg,
    result,
    fresh,
    sent,
    afterHours,
    minPriority,
    now,
    reminders,
    listed,
    still,
    loudTriggers = [],
  } = opts;
  const triaged = result
    ? toItems(result, fresh, Object.keys(cfg.standalone_triage.categories))
    : undefined;
  const items = triaged?.items ?? [];
  // An item already notified at its priority doesn't notify again; one that escalates does.
  const news = items.filter((i) => !repeat(sent, i));
  const newsSet = new Set(news);
  const priority = news.reduce<Priority>(
    (p, i) => (rank(i.priority) > rank(p) ? i.priority : p),
    "none",
  );
  const logItems = triaged
    ? items.map((i) => ({
        key: itemKey(i),
        priority: i.priority,
        category: i.category,
        reason: i.reason,
        signals: i.signals.map((s) => s.key),
        ...(newsSet.has(i) ? {} : { repeat: true as const }),
      }))
    : undefined;

  // After hours, items below the threshold are held for work hours, so their actions wait too.
  // Repeated items still run idempotent built-in actions, but never re-fire command actions.
  const runs = actionRuns(
    cfg.standalone_triage.actions,
    items.filter((i) => !afterHours || rank(i.priority) >= rank(afterHours)),
    now,
    (i) => !newsSet.has(i),
  );
  const names = (rs: readonly Run[]) => [...new Set(rs.map((r) => r.name))];
  const actionNames = names(runs);
  const commands = runs.filter((r) => r.action.run);
  const builtins = runs.filter((r) => r.action.do);
  const loud = loudRuns(runs);
  const above = rank(priority) >= rank(minPriority);
  // Reminders ride along on a notification that goes out anyway; alone they go out quietly
  // unless one was high. A command action notifies unless quiet, so a loud one never runs
  // unannounced; built-in actions never do. Below the threshold, the push covers only the
  // items loud actions apply to, since the LLM's headline may say nothing needs attention.
  const triageCarrier = !!triaged && (above || loud.length > 0);
  const carrier = triageCarrier || loudTriggers.length > 0;
  const carried = [
    ...new Set([
      ...(above ? items.filter((i) => rank(i.priority) >= rank(minPriority)) : []),
      ...loud.map((r) => r.item),
    ]),
  ];
  let plans: NotificationPlan[] = [];
  if (carrier || still.length) {
    const loudTriggerNames = [...new Set(loudTriggers.map((t) => t.name))];
    let carrierInput:
      { priority: Priority; title: string; summary: string; url?: string } | undefined;
    if (triageCarrier) {
      const announced = [...new Set(loud.map((r) => r.item))].map(itemLine);
      // Link the newest linkable message of the headline's item.
      const url = (
        above ? news.find((i) => i.priority === priority) : loud[0]!.item
      )?.signals.findLast((s) => s.url)?.url;
      carrierInput = {
        priority: above ? priority : loudPriority(loud),
        title: above ? triaged.title : announced[0]!,
        summary: above ? triaged.summary : joinSummary(announced),
        ...(url ? { url } : {}),
      };
    } else if (loudTriggers.length > 0) {
      const lines = loudTriggers.map(triggerLine);
      const url = loudTriggers[0]!.signals.findLast((s) => s.url)?.url;
      carrierInput = {
        priority: "low",
        title: lines[0]!,
        summary: joinSummary(lines),
        ...(url ? { url } : {}),
      };
    }
    plans = assembleNotifications({
      ...(carrierInput ? { carrier: carrierInput } : {}),
      actions: names(commands),
      triggers: triageCarrier ? loudTriggerNames : [],
      still: listed.map(([id, l], i) => ({
        id,
        line: still[i]!,
        ...(l.url ? { url: l.url } : {}),
      })),
      stillPriority: reminders[0]?.[1].priority ?? "low",
    });
  }
  return {
    ...(triaged ? { triaged } : {}),
    items,
    news,
    priority,
    runs,
    actionNames,
    commands,
    builtins,
    loud,
    above,
    carrier,
    plans,
    carried,
    ...(logItems ? { logItems } : {}),
  };
}

/** Phase 5: deliver notifications, run built-ins & actions, sync todos, and persist state. */
export async function commitPhase(opts: {
  root: string;
  stateDir: string;
  dryRun: boolean;
  cfg: Config;
  plan: RunPlan;
  collected: CollectResult;
  fresh: Signal[];
  dropped: Signal[];
  consumed: Signal[];
  checked: Map<string, string[]>;
  briefs: Map<string, ResearchBrief>;
  followups: FollowupsEvaluation;
  decision: DeliveryDecision;
  sent: Notified;
  notifiedPath: string;
  httpCache: HttpCache;
  httpCachePath: string;
  httpCacheBefore: string;
  lastWorkPath: string;
  servers: Map<string, SlackServer>;
  failures: string[];
  log: RunLog;
  lease?: ConsumerLease;
  relayPushed?: boolean;
  notifyFn?: typeof notify;
}): Promise<number> {
  const {
    root,
    stateDir,
    dryRun,
    cfg,
    plan,
    collected,
    fresh,
    dropped,
    consumed,
    checked,
    briefs,
    followups,
    decision,
    sent,
    notifiedPath,
    httpCache,
    httpCachePath,
    httpCacheBefore,
    lastWorkPath,
    servers,
    failures,
    log,
    lease,
    relayPushed = false,
    notifyFn = notify,
  } = opts;
  let { ledger } = followups;
  let notified = false;
  let triageDelivered = false;
  let stillFailed = false;
  const remindableIds = new Set(followups.reminders.map(([id]) => id));
  const deliveredStillIds: string[] = [];

  const passthrough = effectivePassthroughPriority(cfg.upstream, lease, relayPushed);
  const { deliverable, suppressed } = partitionPlansByPassthrough(decision.plans, passthrough);
  const suppressedByRelay = suppressed.length > 0;
  if (suppressedByRelay) {
    log.suppressed_by_relay = true;
    const label = lease ? `lease (${lease.consumer})` : "relay push";
    console.log(
      `\nrelay: suppressed ${suppressed.length} local tell notification(s) below ${passthrough} (${label})`,
    );
  }

  for (const notif of deliverable) {
    const argv = tellArgv(
      root,
      cfg.standalone_triage.notify,
      notif.priority,
      notif.title,
      notif.body,
      notif.url,
    );
    if (dryRun) {
      console.log(`\nwould run: ${argv.slice(0, -1).join(" ")} <summary>`);
      continue;
    }
    const { delivered, detail } = await notifyFn(argv, {
      upstream: cfg.upstream,
    });
    console.log(`\ntell: ${detail}`);
    if (!delivered) {
      if (!notified) {
        for (const f of failures) console.error(f);
        console.error("notification not delivered; signals stay unhandled for the next run");
        return 1;
      }
      failures.push(`notify (still open): ${detail}`);
      stillFailed = true;
      continue;
    }
    notified = log.notified = true;
    if (notif.carriesTriage) {
      triageDelivered = true;
      if (decision.carried.length > 0) {
        writeState(notifiedPath, record(sent, decision.carried, plan.now, plan.notifiedFrom));
      }
    }
    deliveredStillIds.push(...notif.includedStillIds);
  }
  const triageSuppressed = suppressed.some((p) => p.carriesTriage);
  if (!dryRun && triageSuppressed && !triageDelivered && decision.carried.length > 0) {
    writeState(notifiedPath, record(sent, decision.carried, plan.now, plan.notifiedFrom));
  }
  if (!dryRun && deliveredStillIds.length) {
    // Only reminders delivered in full advance `reminded`; clipped or failed ones stay due.
    const shown = deliveredStillIds.filter((id) => remindableIds.has(id));
    ledger = remind(
      ledger,
      shown,
      plan.now,
      cfg.standalone_triage.work_hours,
      cfg.standalone_triage.followups.again,
    );
  }

  if (decision.triaged) {
    if (!plan.afterHours)
      ledger = track(ledger, decision.items, fresh, {
        notified: decision.carrier,
        minPriority: plan.minPriority,
        now: plan.now,
        work: cfg.standalone_triage.work_hours,
        first: cfg.standalone_triage.followups.first,
        signals: collected.all,
        checked,
        repos: new Set(
          Object.values(cfg.collectors.github).flatMap((g) => g.repos.map((r) => r.toLowerCase())),
        ),
        unreadMail: new Set(
          Object.entries(cfg.collectors.mail)
            .filter(([, m]) => m.unread_only)
            .map(([name]) => name),
        ),
        sources: cfg.standalone_triage.followups.sources
          ? new Set(cfg.standalone_triage.followups.sources)
          : undefined,
      });
    const built = await runBuiltins(decision.builtins, {
      stateDir,
      cfg,
      all: collected.all,
      items: decision.items,
      ledger,
      now: plan.now,
      dryRun,
      servers,
    });
    ledger = built.ledger;
    failures.push(...built.failures);
    // Close Slack sessions before command actions, which may run long-lived agents.
    await closeSlack(servers);
    // Saved before commands run, so their agents can dismiss or snooze the loops just opened.
    if (!dryRun && decision.commands.length) saveFollowups(followups.ledgerFile, ledger);
    for (const { name, action, item } of decision.commands) {
      if (dryRun) console.log(`would run action ${name} for: ${item.reason}`);
      else {
        const err = await runAction(root, name, action, item, { cfg, checked });
        if (err) failures.push(err);
      }
    }
  }
  const handledSignals = [...consumed, ...(decision.triaged ? fresh : [])];
  if (!dryRun && handledSignals.length > 0)
    writeState(
      join(stateDir, plan.cursorsFile),
      advanceCursors(plan.cursors, handledSignals, plan.minTs, plan.windows),
    );
  const trashableSignals = !decision.triaged
    ? []
    : !plan.afterHours
      ? fresh
      : triageDelivered
        ? decision.carried.flatMap((i) => i.signals)
        : [];
  const toTrash = uspsMessageIds(trashableSignals, cfg.collectors.usps);
  for (const [name, ids] of toTrash) {
    if (dryRun) {
      console.log(`would trash ${ids.length} USPS email(s) for usps/${name}`);
      continue;
    }
    try {
      const res = await trashUspsMessages(cfg.collectors.usps[name]!, ids);
      if (res.trashed.length) console.log(`usps/${name}: trashed ${res.trashed.length} email(s)`);
    } catch (e) {
      failures.push(`usps/${name} trash: ${message(e)}`);
    }
  }
  await closeSlack(servers);
  for (const c of changes(followups.ledgerBefore, ledger)) console.log(`follow-up ${c}`);
  const { todo } = cfg.standalone_triage.followups;
  if (todo && dryRun) console.log(`would sync follow-ups with ${todo.join(" ")}`);
  else if (todo)
    ledger = await syncTodos(root, { ...cfg.standalone_triage.followups, todo }, ledger, plan.now);
  if (!dryRun) saveFollowups(followups.ledgerFile, ledger);
  log.followups = changes(followups.ledgerBefore, ledger);
  if (followups.digesting && dryRun)
    console.log(`would send the follow-up digest (${followups.listed.length})`);
  else if (followups.digesting && !stillFailed)
    writeFileSync(followups.lastDigestPath, new Date(plan.now).toISOString(), { mode: 0o600 });
  if (!dryRun && (!plan.afterHours || plan.hasScheduled)) {
    writeState(
      join(stateDir, plan.collectedFile),
      nextCollected({
        sources: plan.sources,
        previous: plan.ownCollected,
        ran: collected.ran,
        afterHours: Boolean(plan.afterHours),
        now: plan.now,
        ...(plan.lastWorkRecorded !== undefined ? { lastWorkFallback: plan.lastWorkRecorded } : {}),
      }),
    );
    if (!plan.afterHours && existsSync(lastWorkPath)) rmSync(lastWorkPath, { force: true });
  }
  const egress = effectiveEgress(cfg.node);
  const relayExportActive = Boolean(
    lease ||
    cfg.upstream.mode !== "standalone" ||
    cfg.upstream.url ||
    cfg.upstream.inbox_url ||
    egress,
  );
  const relayMinPriority = cfg.upstream.min_priority;
  if (!dryRun && relayExportActive && decision.triaged) {
    for (const item of decision.items) {
      if (rank(item.priority) >= rank(relayMinPriority)) {
        recordReplies(stateDir, item, plan.now, { cfg, checked });
      }
    }
  }
  let updatedInbox: Inbox | undefined;
  if (!dryRun && (decision.triaged || dropped.length > 0)) {
    const path = inboxPath(root);
    const newsSet = new Set(decision.news);
    updatedInbox = recordInbox(readInbox(path), {
      now: plan.now,
      items: decision.items,
      fresh: decision.triaged ? fresh : [],
      dropped,
      notifiedItems: triageDelivered ? new Set(decision.carried) : new Set(),
      repeatItems: new Set(decision.items.filter((i) => !newsSet.has(i))),
      runs: decision.runs,
      minPriority: plan.minPriority,
      researchBriefs: briefs,
    });
    writeInbox(path, updatedInbox);
  }
  if (
    !dryRun &&
    relayExportActive &&
    (decision.triaged || dropped.length > 0 || Object.keys(ledger).length > 0)
  ) {
    const exported = writeRelayExport(root, {
      host: relayHost(cfg.node),
      now: plan.now,
      minPriority: relayMinPriority,
      inbox: updatedInbox ?? readInbox(inboxPath(root)),
      ledger,
      ...(egress ? { egress } : {}),
    });
    if (exported.totalRedactions > 0) {
      const merged: RedactionCounts = { ...(log.egress_redactions_by_type ?? {}) };
      mergeRedactions(merged, exported.redactions);
      log.egress_redactions_by_type = merged;
      log.egress_redactions = totalRedactions(merged);
    }
  }
  if (!dryRun && !plan.afterHours && JSON.stringify(httpCache) !== httpCacheBefore)
    writeState(httpCachePath, httpCache);

  for (const f of failures) console.error(f);
  return exitCode(failures, notified);
}

export type TriageJson = {
  priority: Priority;
  title: string;
  summary: string;
  items: {
    key: string;
    priority: Priority;
    category: string;
    reason: string;
    repeat?: true;
    signals: Signal[];
  }[];
  actions: string[];
  still: string[];
  failures: string[];
};

export function buildTriageJson(opts: {
  decision?: DeliveryDecision;
  still?: readonly string[];
  failures: readonly string[];
}): TriageJson {
  const { decision, still = [], failures } = opts;
  const newsSet = new Set(decision?.news ?? []);
  return {
    priority: decision?.priority ?? "none",
    title: decision?.triaged?.title ?? "",
    summary: decision?.triaged?.summary ?? "",
    items: (decision?.items ?? []).map((i) => ({
      key: itemKey(i),
      priority: i.priority,
      category: i.category,
      reason: i.reason,
      ...(newsSet.has(i) ? {} : { repeat: true as const }),
      signals: i.signals,
    })),
    actions: decision?.actionNames ?? [],
    still: [...still],
    failures: [...failures],
  };
}

export function parseMainArgs(
  args: string[],
): { dryRun: boolean; json: boolean; egressPreview?: boolean } | { error: string } {
  if (args.some((a) => a !== "--dry-run" && a !== "--json" && a !== "--egress-preview")) {
    return { error: "usage: bun src/main.ts [--dry-run] [--json] [--egress-preview]" };
  }
  return {
    dryRun: args.includes("--dry-run"),
    json: args.includes("--json"),
    ...(args.includes("--egress-preview") ? { egressPreview: true } : {}),
  };
}

export async function runMain(opts: {
  dryRun: boolean;
  json?: boolean;
  egressPreview?: boolean;
  root?: string;
  now?: number;
  collectors?: readonly Collector[];
  notifyFn?: typeof notify;
  pushFn?: typeof pushRelaySnapshot;
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  env?: Record<string, string | undefined>;
}): Promise<number> {
  const { dryRun, json = false, egressPreview = false } = opts;
  const root = opts.root ?? resolve(import.meta.dir, "../..");
  const now = opts.now ?? Date.now();
  const log: RunLog = { at: new Date(now).toISOString() };
  const servers = new Map<string, SlackServer>();
  const jsonOut: {
    value?: TriageJson | RelaySnapshotPayload | { events: AgentInboxSignalEvent[] };
  } = {};
  const origLog = console.log;
  if (json) console.log = console.error;
  try {
    log.exit = await run(root, dryRun, log, servers, now, jsonOut, {
      egressPreview,
      json,
      ...(opts.collectors ? { collectorsOverride: opts.collectors } : {}),
      ...(opts.notifyFn ? { notifyFn: opts.notifyFn } : {}),
      ...(opts.pushFn ? { pushFn: opts.pushFn } : {}),
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
    return log.exit;
  } catch (e) {
    log.exit = 1;
    log.failures = [...(log.failures ?? []), message(e)];
    throw e;
  } finally {
    console.log = origLog;
    if (json && jsonOut.value) console.log(JSON.stringify(jsonOut.value, null, 2));
    await closeSlack(servers);
    if (!dryRun) {
      const stateDir = join(root, ".state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      appendRunLog(join(stateDir, "runs.jsonl"), log);
    }
  }
}

export async function main(
  dryRun: boolean,
  root = resolve(import.meta.dir, "../.."),
  now = Date.now(),
): Promise<number> {
  return runMain({ dryRun, root, now });
}

/** Closes the run's Slack sessions; a later call finds none left. */
async function closeSlack(servers: Map<string, SlackServer>): Promise<void> {
  const open = [...servers.values()];
  servers.clear();
  await Promise.all(open.map((s) => s.close().catch(() => {})));
}

async function run(
  root: string,
  dryRun: boolean,
  log: RunLog,
  servers: Map<string, SlackServer>,
  now = Date.now(),
  jsonOut?: {
    value?: TriageJson | RelaySnapshotPayload | { events: AgentInboxSignalEvent[] };
  },
  hooks?: {
    egressPreview?: boolean;
    json?: boolean;
    collectorsOverride?: readonly Collector[];
    notifyFn?: typeof notify;
    pushFn?: typeof pushRelaySnapshot;
    fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
    env?: Record<string, string | undefined>;
  },
): Promise<number> {
  const cfg: Config = loadConfig(root);
  if (sourceIds(cfg).length === 0)
    throw new Error("no collectors configured; add one to relay.local.yaml");

  const runEnv = hooks?.env ?? process.env;
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const failures: string[] = [];
  log.failures = failures;

  // Local pause override: expired pause.json is cleaned up automatically (unless --dry-run).
  const pause = readPause(root, now, { cleanup: !dryRun });
  if (pause) {
    log.paused = pause.mode;
    console.log(formatPause(pause, now));
    if (pause.mode === "all") {
      if (jsonOut) jsonOut.value = buildTriageJson({ failures });
      return NOOP;
    }
  }

  // Upstream agent consumer lease and relay mode.
  const lease = readLease(root, now, { cleanup: !dryRun });
  log.relay_mode = relayMode(cfg.upstream, lease);
  log.relay_pushed = false;
  log.suppressed_by_relay = false;
  if (lease) console.log(formatLease(lease, now));

  // Phase 1: Plan / Window
  const lastWorkPath = join(stateDir, "last-work-run");
  const lastWorkRecorded = existsSync(lastWorkPath)
    ? Date.parse(readFileSync(lastWorkPath, "utf8")) || undefined
    : undefined;
  const plan = planRun({
    cfg,
    now,
    handled: readCursors(join(stateDir, "cursors.json")),
    held: readCursors(join(stateDir, "after-hours-cursors.json")),
    workCollected: readState<Collected>(join(stateDir, "collected.json")),
    afterHoursCollected: readState<Collected>(join(stateDir, "after-hours-collected.json")),
    ...(lastWorkRecorded !== undefined ? { lastWorkRecorded } : {}),
    ...(pause ? { pause } : {}),
  });
  log.afterHours = plan.afterHours;
  if (plan.afterHours) console.log(`after hours: holding anything below ${plan.afterHours}`);
  if (plan.skipped.size) console.log(`not due: ${[...plan.skipped].join(", ")}`);

  // Phase 2: Collect
  const httpCachePath = join(stateDir, "http-cache.json");
  const httpCache = readState<HttpCache>(httpCachePath);
  const httpCacheBefore = JSON.stringify(httpCache);
  const ctx: CollectCtx = {
    stateDir,
    env: runEnv,
    since: plan.since,
    vips: new Set(Object.keys(cfg.standalone_triage.vips)),
    httpCache,
  };
  const sourceFailuresPath = join(stateDir, "source-failures.json");
  const prevSourceFailures = readState<SourceFailures>(sourceFailuresPath);
  const mailRead = new Set<string>();
  const slackMarkRead = Object.values(cfg.standalone_triage.actions).some((a) =>
    a.do?.includes("mark_read"),
  );
  const collected = await collectPhase({
    cfg,
    plan,
    ctx,
    ...(hooks?.collectorsOverride ? { collectors: hooks.collectorsOverride } : {}),
    hooks: {
      slackMarkRead,
      onSlackServer: (name, server) => servers.set(name, server as SlackServer),
      onMailRead: (name) => mailRead.add(name),
    },
    prevSourceFailures,
  });
  failures.push(...collected.hardFailures);
  if (collected.transientWarnings.length) {
    log.warnings = collected.transientWarnings;
    for (const w of collected.transientWarnings) console.warn(w);
  }
  if (
    !dryRun &&
    JSON.stringify(collected.nextSourceFailures) !== JSON.stringify(prevSourceFailures)
  )
    writeState(sourceFailuresPath, collected.nextSourceFailures);
  console.log(`${collected.all.length} unread, ${collected.totalNew} new`);
  log.sources = collected.sourceCounts;
  log.new = collected.totalNew;

  // Phase 2b: Pre-LLM deterministic triggers on unseen signals (before capSignals and LLM triage)
  const triggerOutcome = await executeTriggers({
    root,
    stateDir,
    triggers: cfg.standalone_triage.triggers,
    signals: collected.unseen,
    now: plan.now,
    workHours: cfg.standalone_triage.work_hours,
    dryRun,
  });
  failures.push(...triggerOutcome.failures);
  if (triggerOutcome.fired.length) log.triggers = triggerOutcome.fired;
  const consumedKeys = new Set(triggerOutcome.consumed.map((s) => s.key));
  const remaining =
    consumedKeys.size > 0
      ? collected.unseen.filter((s) => !consumedKeys.has(s.key))
      : collected.unseen;

  // Phase 2c: Durable SQLite spool push to Agent Inbox (`POST /v1/events`).
  // When `upstream.mode: push` (or active lease + `upstream.inbox_url`), signals are egress-scrubbed,
  // tagged, persisted in `.state/spool.sqlite`, and replayed in order. Unless
  // `standalone_triage.enabled` is true for side-by-side comparison, local LLM triage is skipped.
  const egress = effectiveEgress(cfg.node);
  const spoolPushActive = isSpoolPushActive(cfg.upstream, lease);
  if (spoolPushActive) {
    const endpoint = relayInboxUrl(cfg.upstream);
    const nodeId = relayHost(cfg.node);
    const token = relayToken(cfg.upstream, runEnv);
    const events: AgentInboxSignalEvent[] = [];
    const followupEvents: (AgentInboxFollowupCandidateEvent | AgentInboxFollowupSyncEvent)[] = [];
    const extraEvents: AgentInboxUpdateEvent[] = [];
    const redactions: RedactionCounts = {};
    let blockedCount = 0;

    for (const s of remaining) {
      const built = buildSignalEventWithEgress(s, { nodeId, egress });
      mergeRedactions(redactions, built.redactions);
      if (built.event) events.push(built.event);
      else if (built.mode === "block") blockedCount++;
    }

    for (const sweep of collected.followupSweeps) {
      for (const candidate of sweep.candidates) {
        const built = buildFollowupCandidateEventWithEgress(candidate, { nodeId, egress });
        mergeRedactions(redactions, built.redactions);
        if (built.event) followupEvents.push(built.event);
        else if (built.mode === "block") blockedCount++;
      }
      const sync = buildFollowupSyncEventWithEgress(sweep, { nodeId, egress });
      if (sync.event) followupEvents.push(sync.event);
      else if (sync.mode === "block") blockedCount++;
    }

    // In push-only mode (`!standalone_triage.enabled`), also forward loud triggers and due
    // follow-up reminders to Agent Inbox so nothing is silently dropped or sent to Pushover.
    let pushFollowups: FollowupsEvaluation | undefined;
    let pushFollowupRemindedIds: string[] = [];
    if (!cfg.standalone_triage.enabled) {
      if (triggerOutcome.loud.length > 0) {
        const names = [...new Set(triggerOutcome.loud.map((r) => r.name))];
        const label = names.join(", ");
        extraEvents.push(
          buildBriefingInboxEvent({
            node: cfg.node,
            kind: "trigger",
            dateKey: `${Math.floor(plan.now / 60_000)}-${names.join("_")}`,
            title: `Triggers: ${label}`,
            body: `Fired triggers: ${label}`,
            tags: ["watch", "trigger"],
          }),
        );
      }
      const existingLedger = readState<Followups>(ledgerPath(root));
      const hasOpenFollowups = Object.values(existingLedger).some((l) => !l.closed);
      const hasSlackSaved = Object.values(cfg.collectors.slack).some((s) => s.saved);
      if (hasOpenFollowups || hasSlackSaved) {
        pushFollowups = await evaluateFollowups({
          root,
          stateDir,
          cfg,
          servers,
          ran: collected.ran,
          all: collected.all,
          fresh: remaining,
          afterHours: plan.afterHours,
          now: plan.now,
          mailRead,
        });
        failures.push(...pushFollowups.failures);
        if (pushFollowups.listed.length > 0) {
          const openMap = Object.fromEntries(pushFollowups.listed);
          const scrubbed = applyEgressToFollowups(openMap, egress);
          mergeRedactions(redactions, scrubbed.redactions);
          const surviving = Object.entries(scrubbed.open);
          if (surviving.length > 0) {
            const lines = stillOpen(
              surviving.map(([, l]) => l),
              plan.now,
            );
            const remindableSet = new Set(pushFollowups.reminders.map(([id]) => id));
            pushFollowupRemindedIds = surviving
              .map(([id]) => id)
              .filter((id) => remindableSet.has(id));
            const title = `Still open: ${lines.length} follow-up${lines.length === 1 ? "" : "s"}`;
            extraEvents.push(
              buildBriefingInboxEvent({
                node: cfg.node,
                kind: "followups",
                dateKey: `${Math.floor(plan.now / 60_000)}-${surviving.map(([id]) => id).join("_")}`,
                title,
                body: lines.join("\n"),
                tags: ["watch", "followups"],
              }),
            );
          }
        }
      }
    }

    const redactionTotal = totalRedactions(redactions);
    if (redactionTotal > 0) {
      log.egress_redactions = redactionTotal;
      log.egress_redactions_by_type = redactions;
    }

    const outboundEvents: ({ idempotency_key: string } & Record<string, unknown>)[] = [
      ...events,
      ...followupEvents,
      ...extraEvents,
    ];
    let deliveredCount = 0;
    let passthroughNotified = false;
    if (dryRun) {
      if (endpoint) {
        console.log(
          `\nwould spool ${outboundEvents.length} event(s) to ${safeRelayUrl(endpoint)}${blockedCount ? ` (${blockedCount} blocked by egress)` : ""}`,
        );
      }
    } else {
      const spool = openSpool(spoolPath(root), {
        maxEvents: cfg.upstream.spool_max_events,
      });
      try {
        let enqueued = 0;
        let dropped = 0;
        for (const ev of outboundEvents) {
          const res = spool.enqueue(ev, plan.now);
          if (res.inserted) enqueued++;
          dropped += res.dropped;
        }
        log.spool_enqueued = enqueued;
        if (dropped > 0) {
          const warn = `spool retention dropped ${dropped} oldest event(s) (max ${spool.maxEvents})`;
          console.warn(`\n${warn}`);
          log.warnings = [...(log.warnings ?? []), warn];
        }

        if (endpoint && token) {
          const drainRes = await spool.drain({
            endpoint,
            token,
            timeoutMs: cfg.upstream.timeout,
            now: plan.now,
            ...(hooks?.fetchFn ? { fetchImpl: hooks.fetchFn } : {}),
          });
          deliveredCount = drainRes.delivered;
          log.spool_delivered = drainRes.delivered;
          if (drainRes.delivered > 0) {
            log.relay_pushed = true;
            console.log(
              `\nspool: delivered ${drainRes.delivered} event(s) to ${safeRelayUrl(endpoint)} (${drainRes.pending} pending)`,
            );
          }
          if (drainRes.failed && drainRes.error) {
            console.warn(`\n${drainRes.error}`);
            log.warnings = [...(log.warnings ?? []), drainRes.error];
          }
        } else if (endpoint && !token) {
          const warn = `spool push skipped: missing bearer token in env ${relayTokenEnvName(cfg.upstream)}`;
          console.warn(`\n${warn}`);
          log.warnings = [...(log.warnings ?? []), warn];
        }

        // Optional zero-LLM emergency Tell passthrough when upstream stays unreachable past
        // `upstream.passthrough_after` (skipped in side-by-side standalone_triage mode).
        const passthroughPriority = cfg.upstream.passthrough_priority;
        const passthroughEnabled =
          !cfg.standalone_triage.enabled &&
          cfg.upstream.passthrough_tell !== false &&
          passthroughPriority !== "none";
        const passthroughAfterMs = cfg.upstream.passthrough_after ?? 0;
        if (
          passthroughEnabled &&
          spool.unreachableSince() !== undefined &&
          spool.unreachableDurationMs(plan.now) >= passthroughAfterMs
        ) {
          const threshold = rank(passthroughPriority);
          const matchedSeqs: number[] = [];
          const matchedEvents: AgentInboxSignalEvent[] = [];
          for (const row of spool.pendingForPassthrough()) {
            try {
              const parsed = JSON.parse(row.event_json) as Partial<AgentInboxSignalEvent>;
              if (
                parsed.kind === "signal" &&
                parsed.urgency_hint &&
                rank(parsed.urgency_hint) >= threshold
              ) {
                matchedSeqs.push(row.seq);
                matchedEvents.push(parsed as AgentInboxSignalEvent);
              }
            } catch {
              // Ignore malformed JSON rows.
            }
          }
          const planNotif = buildEmergencyPassthroughNotification(matchedEvents);
          if (planNotif) {
            const notifyFn = hooks?.notifyFn ?? notify;
            const argv = tellArgv(
              root,
              cfg.standalone_triage.notify,
              planNotif.priority,
              planNotif.title,
              planNotif.body,
              planNotif.url,
            );
            const { delivered, detail } = await notifyFn(argv, {
              upstream: cfg.upstream,
            });
            console.log(`\ntell (emergency passthrough): ${detail}`);
            if (delivered) {
              spool.markPassthroughNotified(matchedSeqs, plan.now);
              passthroughNotified = true;
              log.notified = true;
              log.spool_passthrough = matchedEvents.length;
            } else {
              failures.push(`emergency passthrough tell: ${detail}`);
            }
          }
        }

        log.spool_pending = spool.stats().pending;
      } finally {
        spool.close();
      }
    }

    if (!cfg.standalone_triage.enabled) {
      if (!dryRun && pushFollowups) {
        let ledger = pushFollowups.ledger;
        if (pushFollowupRemindedIds.length > 0) {
          ledger = remind(
            ledger,
            pushFollowupRemindedIds,
            plan.now,
            cfg.standalone_triage.work_hours,
            cfg.standalone_triage.followups.again,
          );
        }
        if (JSON.stringify(ledger) !== JSON.stringify(pushFollowups.ledgerBefore)) {
          saveFollowups(pushFollowups.ledgerFile, ledger);
        }
        if (pushFollowups.digesting) {
          writeFileSync(pushFollowups.lastDigestPath, new Date(plan.now).toISOString());
        }
      }
      const handledSignals = [...triggerOutcome.consumed, ...remaining];
      if (!dryRun && handledSignals.length > 0) {
        writeState(
          join(stateDir, plan.cursorsFile),
          advanceCursors(plan.cursors, handledSignals, plan.minTs, plan.windows),
        );
      }
      const toTrash = uspsMessageIds(handledSignals, cfg.collectors.usps);
      for (const [name, ids] of toTrash) {
        if (dryRun) {
          console.log(`would trash ${ids.length} USPS email(s) for usps/${name}`);
          continue;
        }
        try {
          const res = await trashUspsMessages(cfg.collectors.usps[name]!, ids);
          if (res.trashed.length) {
            console.log(`usps/${name}: trashed ${res.trashed.length} email(s)`);
          }
        } catch (e) {
          failures.push(`usps/${name} trash: ${message(e)}`);
        }
      }
      if (!dryRun && (!plan.afterHours || plan.hasScheduled)) {
        writeState(
          join(stateDir, plan.collectedFile),
          nextCollected({
            sources: plan.sources,
            previous: plan.ownCollected,
            ran: collected.ran,
            afterHours: Boolean(plan.afterHours),
            now: plan.now,
            ...(plan.lastWorkRecorded !== undefined
              ? { lastWorkFallback: plan.lastWorkRecorded }
              : {}),
          }),
        );
        if (!plan.afterHours && existsSync(lastWorkPath)) rmSync(lastWorkPath, { force: true });
      }
      if (!dryRun && !plan.afterHours && JSON.stringify(httpCache) !== httpCacheBefore) {
        writeState(httpCachePath, httpCache);
      }
      await closeSlack(servers);
      if (hooks?.egressPreview) {
        if (hooks.json && jsonOut) {
          jsonOut.value = { events };
        } else {
          const defaultMode = egress?.default_mode ?? "allow";
          console.log(
            `\n# egress preview (default_mode: ${defaultMode}, ${redactionTotal} redaction(s))\n${JSON.stringify(events, null, 2)}`,
          );
        }
      } else if (jsonOut) {
        jsonOut.value = buildTriageJson({ failures });
      }
      for (const f of failures) console.error(f);
      return exitCode(failures, deliveredCount > 0 || passthroughNotified);
    }
  }

  const capped = capSignals(cfg.standalone_triage, remaining);
  const fresh = capped.signals;
  if (capped.truncated > 0) {
    console.log(
      `prompt capped: truncated ${capped.truncated} signals (kept ${fresh.length} of ${remaining.length})`,
    );
  }

  // Phase 3: Evaluate (triage + verify/research, then follow-up evidence & recheck)
  const notifiedPath = join(stateDir, "notified.json");
  const sent = readState<Notified>(notifiedPath);
  const deterministicOnly = Boolean(
    cfg.upstream.triage_mode === "deterministic_only" && (lease || cfg.upstream.url),
  );
  let triaged = await evaluateTriage({
    root,
    cfg,
    servers,
    fresh,
    afterHours: plan.afterHours,
    sent,
    now: plan.now,
    deterministicOnly,
  });
  failures.push(...triaged.failures);
  if (triaged.research.length) log.research = triaged.research;
  if (fresh.length > 0 && !triaged.result) {
    for (const f of failures) console.error(f);
    console.error("triage failed; signals stay unhandled for the next run");
    if (jsonOut) jsonOut.value = buildTriageJson({ failures });
    return 1;
  }

  const followups = await evaluateFollowups({
    root,
    stateDir,
    cfg,
    servers,
    ran: collected.ran,
    all: collected.all,
    fresh,
    afterHours: plan.afterHours,
    now: plan.now,
    mailRead,
  });
  failures.push(...followups.failures);

  // Phase 4: Decide Delivery
  const makeDecision = (result: Triage | undefined) =>
    decideDelivery({
      cfg,
      result,
      fresh,
      sent,
      afterHours: plan.afterHours,
      minPriority: plan.minPriority,
      now: plan.now,
      reminders: followups.reminders,
      listed: followups.listed,
      still: followups.still,
      loudTriggers: triggerOutcome.loud,
    });
  let decision = makeDecision(triaged.result);

  // Optional direct LAN push to upstream personal agent (fails open to local Tell on error/timeout).
  let relayPushed = false;
  const relayMinPriority = cfg.upstream.min_priority;
  const hasRelayItems = decision.items.some((i) => rank(i.priority) >= rank(relayMinPriority));
  const shouldPush =
    !spoolPushActive &&
    Boolean(cfg.upstream.url) &&
    (decision.plans.length > 0 || hasRelayItems || followups.still.length > 0);
  const buildCurrentSnapshot = () =>
    buildRelaySnapshotWithEgress({
      node: cfg.node,
      now: plan.now,
      ...(plan.afterHours ? { afterHours: plan.afterHours } : {}),
      priority: decision.priority,
      title: decision.triaged?.title ?? "",
      summary: decision.triaged?.summary ?? "",
      items: decision.items,
      newsSet: new Set(decision.news),
      minPriority: relayMinPriority,
      listed: followups.listed,
      still: followups.still,
      ledger: followups.ledger,
    });
  if (shouldPush) {
    if (dryRun) {
      console.log(`\nwould push relay snapshot to ${safeRelayUrl(cfg.upstream.url!)}`);
    } else {
      const snapshot = buildCurrentSnapshot();
      if (snapshot.totalRedactions > 0) {
        log.egress_redactions = snapshot.totalRedactions;
        log.egress_redactions_by_type = snapshot.redactions;
      }
      const blockedAll =
        snapshot.blockedItems > 0 &&
        snapshot.payload.items.length === 0 &&
        snapshot.payload.still.length === 0 &&
        Object.keys(snapshot.payload.followups).length === 0;
      if (blockedAll) {
        console.log("\nrelay: all outbound items blocked by host egress policy; skipping push");
      } else {
        const pushFn = hooks?.pushFn ?? pushRelaySnapshot;
        const pushRes = await pushFn(cfg.upstream, snapshot.payload, runEnv);
        if (pushRes.ok) {
          relayPushed = true;
          log.relay_pushed = true;
          console.log(`\nrelay: pushed snapshot (HTTP ${pushRes.status})`);
        } else {
          console.warn(`\n${pushRes.error}; falling back to local delivery`);
          log.warnings = [...(log.warnings ?? []), pushRes.error];
          // If we skipped the local LLM only because push mode was configured (and no lease is
          // active), fall back to full local LLM triage before local Tell delivery.
          if (triaged.usedDeterministicRelayFallback && !lease) {
            const fallback = await evaluateTriage({
              root,
              cfg,
              servers,
              fresh,
              afterHours: plan.afterHours,
              sent,
              now: plan.now,
              deterministicOnly: false,
            });
            failures.push(...fallback.failures);
            if (fallback.research.length)
              log.research = [...(log.research ?? []), ...fallback.research];
            if (!fallback.result) {
              for (const f of failures) console.error(f);
              console.error("triage failed; signals stay unhandled for the next run");
              if (jsonOut) jsonOut.value = buildTriageJson({ failures });
              return 1;
            }
            triaged = fallback;
            decision = makeDecision(triaged.result);
          }
        }
      }
    }
  }

  if (decision.triaged) {
    log.priority = decision.priority;
    log.items = decision.logItems;
    console.log(
      `\n[${decision.priority}] ${decision.triaged.title}\n${decision.triaged.summary}\n`,
    );
    for (const i of decision.items)
      console.log(`- ${i.priority} ${i.category} (${i.signals.length}): ${i.reason}`);
  }
  if (followups.still.length)
    console.log(`\nstill open:\n${followups.still.map((l) => `- ${l}`).join("\n")}`);
  log.actions = decision.actionNames;

  // Phase 5: Commit
  const code = await commitPhase({
    root,
    stateDir,
    dryRun,
    cfg,
    plan,
    collected,
    fresh,
    dropped: capped.dropped,
    consumed: triggerOutcome.consumed,
    checked: triaged.checked,
    briefs: triaged.briefs,
    followups,
    decision,
    sent,
    notifiedPath,
    httpCache,
    httpCachePath,
    httpCacheBefore,
    lastWorkPath,
    servers,
    failures,
    log,
    ...(lease ? { lease } : {}),
    relayPushed,
    ...(hooks?.notifyFn ? { notifyFn: hooks.notifyFn } : {}),
  });
  if (hooks?.egressPreview) {
    const preview = buildCurrentSnapshot();
    if (hooks.json && jsonOut) {
      jsonOut.value = preview.payload;
    } else {
      const defaultMode = egress?.default_mode ?? "allow";
      console.log(
        `\n# egress preview (default_mode: ${defaultMode}, ${preview.totalRedactions} redaction(s))\n${JSON.stringify(preview.payload, null, 2)}`,
      );
    }
  } else if (jsonOut) {
    jsonOut.value = buildTriageJson({ decision, still: followups.still, failures });
  }
  return code;
}

if (import.meta.main) {
  const parsed = parseMainArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  runMain(parsed).then(
    (code) => process.exit(code),
    (e) => {
      console.error(message(e));
      process.exit(1);
    },
  );
}
