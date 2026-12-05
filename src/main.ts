import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { actionRuns, itemKey, loudPriority, loudRuns, runAction } from "./actions";
import { runBuiltins } from "./builtins";
import {
  type Config,
  due,
  inWorkHours,
  loadConfig,
  type Priority,
  rank,
  sourceEntries,
  sourceIds,
} from "./config";
import {
  changes,
  digest,
  due as dueFollowups,
  type Evidence,
  type Followups,
  ledgerPath,
  remind,
  save as saveFollowups,
  stillOpen,
  track,
  update as updateFollowups,
  watchedPrs,
  watchedSlackReactions,
} from "./followups";
import type { HttpCache } from "./http";
import { floorOf, itemLine, type Notified, record, repeat, retentionFrom, toItems } from "./items";
import { joinSummary, triage, type Triage } from "./llm";
import { assembleNotifications, notify, tellArgv } from "./notify";
import { recheck } from "./recheck";
import {
  advance,
  type CollectCtx,
  type Collected,
  type Cursors,
  latest,
  nextCollected,
  prune,
  readState,
  type Signal,
  type SourceFailures,
  sourceId,
  sourceWindows,
  unseen,
  updateSourceFailures,
  writeState,
} from "./signal";
import { collectAirQuality } from "./sources/airquality";
import { collectDependabot } from "./sources/dependabot";
import { collectEarthquake } from "./sources/earthquake";
import { collectFeed } from "./sources/feed";
import { collectGithub, type PrOutcome, prOutcome } from "./sources/github";
import { collectHackernews } from "./sources/hackernews";
import { collectJira } from "./sources/jira";
import { collectKev } from "./sources/kev";
import { collectLinear } from "./sources/linear";
import { collectMail } from "./sources/mail";
import {
  directWebApiAllowed,
  myReactions,
  openAndCollectSlack,
  type SlackServer,
} from "./sources/slack";
import { collectTraffic } from "./sources/traffic";
import { collectWeather } from "./sources/weather";
import { syncTodos } from "./todo";
import { refreshOwners } from "./owners";
import type { ResearchLog } from "./research";
import { verify } from "./verify";

const NOOP = 78; // noon.yaml noop_exit_code: nothing new or nothing worth notifying

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One line of `.state/runs.jsonl`: what a run collected, decided, and did. No message text. */
type RunLog = {
  at: string;
  exit?: number;
  afterHours?: Priority;
  /** Signals collected per source that ran. */
  sources?: Record<string, number>;
  new?: number;
  priority?: Priority;
  items?: {
    key: string;
    priority: Priority;
    category: string;
    reason: string;
    signals: string[];
    repeat?: true;
  }[];
  notified?: boolean;
  actions?: string[];
  followups?: string[];
  /** Research runs: the item, profile, duration, cost, and any error. */
  research?: ResearchLog[];
  warnings?: string[];
  failures?: string[];
};

async function main(dryRun: boolean): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const log: RunLog = { at: new Date().toISOString() };
  const servers = new Map<string, SlackServer>();
  try {
    log.exit = await run(root, dryRun, log, servers);
    return log.exit;
  } catch (e) {
    log.exit = 1;
    log.failures = [...(log.failures ?? []), message(e)];
    throw e;
  } finally {
    await closeSlack(servers);
    if (!dryRun) {
      const stateDir = join(root, ".state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      appendFileSync(join(stateDir, "runs.jsonl"), `${JSON.stringify(log)}\n`, { mode: 0o600 });
    }
  }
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
): Promise<number> {
  const cfg: Config = loadConfig(root);
  if (sourceIds(cfg).length === 0)
    throw new Error("no sources configured; add one to triage.local.yaml");

  const now = Date.now();
  const afterHours = inWorkHours(cfg.work_hours, new Date(now))
    ? undefined
    : cfg.notify.after_hours_min_priority;
  const minPriority = afterHours ?? cfg.notify.min_priority;
  log.afterHours = afterHours;
  if (afterHours) console.log(`after hours: holding anything below ${afterHours}`);

  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // After hours, scanned messages advance separate cursors, so they stay unhandled until the
  // next work-hours run summarizes them.
  const handledPath = join(stateDir, "cursors.json");
  const heldPath = join(stateDir, "after-hours-cursors.json");
  const handled = readState<Cursors>(handledPath);
  const cursors = afterHours ? latest(handled, readState<Cursors>(heldPath)) : handled;
  const cursorsPath = afterHours ? heldPath : handledPath;
  const failures: string[] = [];
  log.failures = failures;

  // Each source tracks its own work-hours collection timestamp in collected.json (with one-time
  // migration from legacy last-work-run), so one failing source never freezes `from` or blocks
  // cursor pruning for healthy sources.
  const lastWorkPath = join(stateDir, "last-work-run");
  const lastWorkRecorded = existsSync(lastWorkPath)
    ? Date.parse(readFileSync(lastWorkPath, "utf8")) || undefined
    : undefined;
  const from = now - cfg.max_age;
  const minTs = String(Math.floor(from / 1000));
  const since = new Date(from).toISOString();
  const httpCachePath = join(stateDir, "http-cache.json");
  const httpCache = readState<HttpCache>(httpCachePath);
  const httpCacheBefore = JSON.stringify(httpCache);
  const ctx: CollectCtx = {
    stateDir,
    env: process.env,
    since,
    vips: new Set(Object.keys(cfg.vips)),
    httpCache,
  };

  // A scheduled source runs at the first run after each occurrence and reaches back to its last
  // collection. Like cursors, after-hours collections are tracked separately, so the next
  // work-hours run still collects what they held.
  const collectedPath = join(
    stateDir,
    afterHours ? "after-hours-collected.json" : "collected.json",
  );
  const workCollected = readState<Collected>(join(stateDir, "collected.json"));
  const ownCollected = afterHours ? readState<Collected>(collectedPath) : workCollected;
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
  if (skipped.size) console.log(`not due: ${[...skipped].join(", ")}`);
  const ran = new Set<string>();

  // One slack-mcp-server per source for the whole run: a single Slack session covers
  // collection, the context pass, follow-up checks, and built-in mark_read, instead of
  // re-authenticating between them.
  let all: Signal[] = [];
  let fresh: Signal[] = [];
  let result: Triage | undefined;
  let checked = new Map<string, string[]>();
  const { slack, github, linear, jira, mail, weather, traffic, hackernews, feed } = cfg.sources;
  const { earthquake, airquality, dependabot, kev } = cfg.sources;
  const markRead = Object.values(cfg.actions).some((a) => a.do?.includes("mark_read"));
  const collectors: [string, (ctx: CollectCtx) => Promise<Signal[]>][] = [
    ...Object.entries(slack).map(([name, source]) => [
      `slack/${name}`,
      async (ctx: CollectCtx) => {
        const { server, signals } = await openAndCollectSlack(name, source, ctx, { markRead });
        servers.set(name, server);
        return signals;
      },
    ]),
    ...Object.entries(github).map(([name, source]) => [
      `github/${name}`,
      (ctx: CollectCtx) => collectGithub(name, source, ctx),
    ]),
    ...Object.keys(linear).map((name) => [
      `linear/${name}`,
      (ctx: CollectCtx) => collectLinear(name, ctx),
    ]),
    ...Object.entries(jira).map(([name, source]) => [
      `jira/${name}`,
      (ctx: CollectCtx) => collectJira(name, source, ctx),
    ]),
    ...Object.entries(mail).map(([name, source]) => [
      `mail/${name}`,
      (ctx: CollectCtx) => collectMail(name, source, ctx),
    ]),
    ...Object.entries(weather).map(([name, source]) => [
      `weather/${name}`,
      () => collectWeather(name, source),
    ]),
    ...Object.entries(traffic).map(([name, source]) => [
      `traffic/${name}`,
      (ctx: CollectCtx) => collectTraffic(name, source, ctx),
    ]),
    ...Object.entries(earthquake).map(([name, source]) => [
      `earthquake/${name}`,
      (ctx: CollectCtx) => collectEarthquake(name, source, ctx),
    ]),
    ...Object.entries(airquality).map(([name, source]) => [
      `airquality/${name}`,
      () => collectAirQuality(name, source),
    ]),
    ...Object.entries(dependabot).map(([name, source]) => [
      `dependabot/${name}`,
      (ctx: CollectCtx) => collectDependabot(name, source, ctx),
    ]),
    ...Object.entries(kev).map(([name, source]) => [
      `kev/${name}`,
      (ctx: CollectCtx) => collectKev(name, source, ctx),
    ]),
    ...Object.entries(hackernews).map(([name, source]) => [
      `hackernews/${name}`,
      (ctx: CollectCtx) => collectHackernews(name, source, ctx),
    ]),
    ...Object.entries(feed).map(([name, source]) => [
      `feed/${name}`,
      (ctx: CollectCtx) => collectFeed(name, source, ctx),
    ]),
  ] as [string, (ctx: CollectCtx) => Promise<Signal[]>][];
  const sourceFailed = new Map<string, string>();
  const collected = await Promise.all(
    collectors.map(async ([id, collect]) => {
      if (skipped.has(id)) return [];
      const window = windows[id];
      try {
        const signals = await collect(
          window ? { ...ctx, since: new Date(Number(window) * 1000).toISOString() } : ctx,
        );
        ran.add(id);
        return signals;
      } catch (e) {
        sourceFailed.set(id, message(e));
        return [];
      }
    }),
  );
  const sourceFailuresPath = join(stateDir, "source-failures.json");
  const prevSourceFailures = readState<SourceFailures>(sourceFailuresPath);
  const {
    next: nextSourceFailures,
    hard: hardSourceFailures,
    transient: transientSourceFailures,
  } = updateSourceFailures({
    previous: prevSourceFailures,
    ran,
    failed: sourceFailed,
    skipped,
  });
  failures.push(...hardSourceFailures);
  if (transientSourceFailures.length) {
    log.warnings = transientSourceFailures;
    for (const w of transientSourceFailures) console.warn(w);
  }
  if (!dryRun && JSON.stringify(nextSourceFailures) !== JSON.stringify(prevSourceFailures))
    writeState(sourceFailuresPath, nextSourceFailures);
  all = collected.flat();
  // Each channel's messages stay together in time order, so triage reads them as conversations.
  fresh = unseen(all, cursors, minTs, windows)
    .sort(
      (a, b) =>
        sourceId(a).localeCompare(sourceId(b)) ||
        a.channel.localeCompare(b.channel) ||
        a.time.localeCompare(b.time),
    )
    .map((s) => {
      const floor = floorOf(cfg, s);
      return floor ? { ...s, floor } : s;
    });
  console.log(`${all.length} unread, ${fresh.length} new`);
  log.sources = Object.fromEntries(
    [...ran].sort().map((id) => [id, all.filter((s) => sourceId(s) === id).length]),
  );
  log.new = fresh.length;

  if (fresh.length > 0) {
    try {
      // Stale ownership only costs context, so a failed refresh keeps the last one.
      await refreshOwners(root, cfg, process.env, now).catch((e: unknown) =>
        console.warn(`owners: ${message(e)}`),
      );
      result = await triage(root, cfg, fresh, [], afterHours);
      // Filled as research runs finish, so their cost is logged even if the second pass fails.
      const research: ResearchLog[] = [];
      try {
        const sent = readState<Notified>(join(stateDir, "notified.json"));
        ({ triage: result, checked } = await verify(root, cfg, servers, fresh, result, {
          afterHours,
          sent,
          research,
        }));
      } catch (e) {
        failures.push(`context: ${message(e)}`); // the first pass still stands
      }
      if (research.length) log.research = research;
    } catch (e) {
      failures.push(`llm: ${message(e)}`);
    }
  }
  if (fresh.length > 0 && !result) {
    for (const f of failures) console.error(f);
    console.error("triage failed; signals stay unhandled for the next run");
    return 1;
  }

  // Follow-ups close on what this run collected and the PRs they mention. After hours, held items
  // come back in the work-hours summary, which opens and reminds them.
  const ledgerFile = ledgerPath(root);
  const ledgerBefore = readState<Followups>(ledgerFile);
  const prs = new Map<string, PrOutcome>();
  // My reactions on Slack asks and their thread roots answer them; reading them needs the
  // desktop session's web API.
  const reacted = new Map<string, Map<string, string[]>>();
  const asked = watchedSlackReactions(
    ledgerBefore,
    new Map([...servers].map(([name, server]) => [name, server.me.mine])),
  );
  await Promise.all([
    ...watchedPrs(ledgerBefore, all).map(async (key) => {
      const [, repo, n] = /^github:(.+)#(\d+)$/.exec(key)!;
      try {
        prs.set(key, await prOutcome(repo!, Number(n), process.env));
      } catch (e) {
        console.error(`follow-up look-up ${repo}#${n}: ${message(e)}`);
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
  ]);
  const evidence: Evidence = {
    ran,
    signals: all,
    now,
    slack: new Map(
      [...servers].map(([name, server]) => {
        const { max_channels, max_messages_per_channel } = cfg.sources.slack[name]!;
        const caps = { maxChannels: max_channels, maxMessages: max_messages_per_channel };
        return [name, { mine: server.me.mine, reacted: reacted.get(name) ?? new Map(), ...caps }];
      }),
    ),
    prs,
  };
  let ledger: Followups = updateFollowups(ledgerBefore, evidence, cfg.followups);
  // The digest lists every waiting follow-up at the first work-hours run after each occurrence.
  const lastDigestPath = join(stateDir, "last-digest");
  const lastDigest = existsSync(lastDigestPath)
    ? Date.parse(readFileSync(lastDigestPath, "utf8")) || undefined
    : undefined;
  const { digest: digestAt } = cfg.followups;
  const digesting = !afterHours && digestAt !== false && due(digestAt, lastDigest, now);
  const remindable = (l: Followups) =>
    afterHours ? [] : dueFollowups(l, evidence, fresh, cfg.followups.reminders);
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

  const triaged = result ? toItems(result, fresh, Object.keys(cfg.categories)) : undefined;
  const items = triaged?.items ?? [];
  // An item already notified at its priority doesn't notify again; one that escalates does.
  const notifiedPath = join(stateDir, "notified.json");
  const sent = readState<Notified>(notifiedPath);
  const news = items.filter((i) => !repeat(sent, i));
  const priority = news.reduce<Priority>(
    (p, i) => (rank(i.priority) > rank(p) ? i.priority : p),
    "none",
  );
  if (triaged) {
    log.priority = priority;
    log.items = items.map((i) => ({
      key: itemKey(i),
      priority: i.priority,
      category: i.category,
      reason: i.reason,
      signals: i.signals.map((s) => s.key),
      ...(news.includes(i) ? {} : { repeat: true as const }),
    }));
    console.log(`\n[${priority}] ${triaged.title}\n${triaged.summary}\n`);
    for (const i of items)
      console.log(`- ${i.priority} ${i.category} (${i.signals.length}): ${i.reason}`);
  }
  if (still.length) console.log(`\nstill open:\n${still.map((l) => `- ${l}`).join("\n")}`);

  // After hours, items below the threshold are held for work hours, so their actions wait too.
  // Repeated items still run idempotent built-in actions, but never re-fire command actions.
  const newsSet = new Set(news);
  const runs = actionRuns(
    cfg.actions,
    items.filter((i) => !afterHours || rank(i.priority) >= rank(afterHours)),
    now,
    (i) => !newsSet.has(i),
  );
  const names = (rs: typeof runs) => [...new Set(rs.map((r) => r.name))];
  log.actions = names(runs);

  // Reminders ride along on a notification that goes out anyway; alone they go out quietly
  // unless one was high. A command action notifies unless quiet, so a loud one never runs
  // unannounced; built-in actions never do. Below the threshold, the push covers only the
  // items loud actions apply to, since the LLM's headline may say nothing needs attention.
  let notified = false;
  let stillFailed = false;
  const commands = runs.filter((r) => r.action.run);
  const loud = loudRuns(runs);
  const above = rank(priority) >= rank(minPriority);
  const carrier = !!triaged && (above || loud.length > 0);
  if (carrier || still.length) {
    const announced = [...new Set(loud.map((r) => r.item))].map(itemLine);
    const url = carrier
      ? // Link the newest linkable message of the headline's item.
        (above ? news.find((i) => i.priority === priority) : loud[0]!.item)?.signals.findLast(
          (s) => s.url,
        )?.url
      : undefined;
    const plans = assembleNotifications({
      ...(carrier
        ? {
            carrier: {
              priority: above ? priority : loudPriority(loud),
              title: above ? triaged.title : announced[0]!,
              summary: above ? triaged.summary : joinSummary(announced),
              ...(url ? { url } : {}),
            },
          }
        : {}),
      actions: names(commands),
      still: listed.map(([id, l], i) => ({
        id,
        line: still[i]!,
        ...(l.url ? { url: l.url } : {}),
      })),
      stillPriority: reminders[0]?.[1].priority ?? "low",
    });
    const remindableIds = new Set(reminders.map(([id]) => id));
    const deliveredStillIds: string[] = [];
    for (const plan of plans) {
      const argv = tellArgv(root, cfg.notify, plan.priority, plan.title, plan.body, plan.url);
      if (dryRun) {
        console.log(`\nwould run: ${argv.slice(0, -1).join(" ")} <summary>`);
        continue;
      }
      const { delivered, detail } = await notify(argv);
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
      if (plan.carriesTriage) {
        const carried = [
          ...(above ? items.filter((i) => rank(i.priority) >= rank(minPriority)) : []),
          ...loud.map((r) => r.item),
        ];
        writeState(notifiedPath, record(sent, carried, now, notifiedFrom));
      }
      deliveredStillIds.push(...plan.includedStillIds);
    }
    if (!dryRun && deliveredStillIds.length) {
      // Only reminders delivered in full advance `reminded`; clipped or failed ones stay due.
      const shown = deliveredStillIds.filter((id) => remindableIds.has(id));
      ledger = remind(ledger, shown, now, cfg.work_hours, cfg.followups.again);
    }
  }

  if (triaged) {
    if (!afterHours)
      ledger = track(ledger, items, fresh, {
        notified: carrier,
        minPriority,
        now,
        work: cfg.work_hours,
        first: cfg.followups.first,
        signals: all,
        checked,
        repos: new Set(
          Object.values(cfg.sources.github).flatMap((g) => g.repos.map((r) => r.toLowerCase())),
        ),
      });
    const built = await runBuiltins(
      runs.filter((r) => r.action.do),
      { stateDir, cfg, all, items, ledger, now, dryRun, servers },
    );
    ledger = built.ledger;
    failures.push(...built.failures);
    // Close Slack sessions before command actions, which may run long-lived agents.
    await closeSlack(servers);
    // Saved before commands run, so their agents can dismiss or snooze the loops just opened.
    if (!dryRun && commands.length) saveFollowups(ledgerFile, ledger);
    for (const { name, action, item } of commands) {
      if (dryRun) console.log(`would run action ${name} for: ${item.reason}`);
      else {
        const err = await runAction(root, name, action, item);
        if (err) failures.push(err);
      }
    }
    if (!dryRun) writeState(cursorsPath, prune(advance(cursors, fresh), minTs, windows));
  }
  await closeSlack(servers);
  for (const c of changes(ledgerBefore, ledger)) console.log(`follow-up ${c}`);
  const { todo } = cfg.followups;
  if (todo && dryRun) console.log(`would sync follow-ups with ${todo.join(" ")}`);
  else if (todo) ledger = await syncTodos(root, { ...cfg.followups, todo }, ledger, now);
  if (!dryRun) saveFollowups(ledgerFile, ledger);
  log.followups = changes(ledgerBefore, ledger);
  if (digesting && dryRun) console.log(`would send the follow-up digest (${listed.length})`);
  else if (digesting && !stillFailed)
    writeFileSync(lastDigestPath, new Date(now).toISOString(), { mode: 0o600 });
  if (!dryRun && (!afterHours || hasScheduled)) {
    writeState(
      collectedPath,
      nextCollected({
        sources,
        previous: ownCollected,
        ran,
        afterHours: Boolean(afterHours),
        now,
        lastWorkFallback: lastWorkRecorded,
      }),
    );
    if (!afterHours && existsSync(lastWorkPath)) rmSync(lastWorkPath, { force: true });
  }
  if (!dryRun && !afterHours && JSON.stringify(httpCache) !== httpCacheBefore)
    writeState(httpCachePath, httpCache);

  for (const f of failures) console.error(f);
  return failures.length > 0 ? 1 : notified ? 0 : NOOP;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--dry-run")) {
    console.error("usage: bun src/main.ts [--dry-run]");
    process.exit(2);
  }
  main(args.includes("--dry-run")).then(
    (code) => process.exit(code),
    (e) => {
      console.error(message(e));
      process.exit(1);
    },
  );
}
