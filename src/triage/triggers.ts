import { createHash } from "node:crypto";
import { join } from "node:path";
import { minimalEnv, recordReplyTargets } from "./actions";
import {
  inWorkHours,
  type StandaloneTriageConfig,
  type Trigger,
  type TriggerWhen,
} from "../core/config";
import { clip } from "./llm";
import { readState, type Signal, sourceId, writeState } from "../collectors/signal";

/** `${triggerName}\0${signalKey}` → epoch ms when the trigger succeeded. */
export type Triggered = Record<string, number>;

export const TRIGGERED_TTL_MS = 7 * 86_400_000;

export const triggerEntryKey = (name: string, signalKey: string) => `${name}\0${signalKey}`;

/** Drops entries older than `TRIGGERED_TTL_MS`. */
export function pruneTriggered(triggered: Triggered, now: number): Triggered {
  return Object.fromEntries(
    Object.entries(triggered).filter(([, at]) => now - at < TRIGGERED_TTL_MS),
  );
}

/** Records successful trigger execution for each signal and prunes expired entries. */
export function recordTriggered(
  triggered: Triggered,
  name: string,
  signals: readonly Signal[],
  now: number,
): Triggered {
  const next = pruneTriggered(triggered, now);
  for (const s of signals) next[triggerEntryKey(name, s.key)] = now;
  return next;
}

export type TriggerRun = {
  name: string;
  trigger: Trigger;
  stream: string;
  key: string;
  signals: Signal[];
};

export type TriggerPlan = {
  runs: TriggerRun[];
  /** Signals matched by a `consume: true` trigger that already fired in an earlier run. */
  alreadyConsumed: Signal[];
};

export type TriggerOutcome = {
  fired: string[];
  loud: TriggerRun[];
  consumed: Signal[];
  failures: string[];
};

/** Whether a single signal passes all configured signal-level filters of a trigger's `when`. */
export function triggerSignalMatches(when: TriggerWhen, s: Signal): boolean {
  const { sources, channels, to, bot, author, text } = when;
  return (
    (!sources || sources.includes(sourceId(s))) &&
    (!channels || channels.includes(s.channel.replace(/^#/, ""))) &&
    (!to || (s.to !== undefined && to.includes(s.to))) &&
    (bot === undefined || !!s.bot === bot) &&
    (!author ||
      (author instanceof RegExp
        ? author.test(s.author) || (s.email !== undefined && author.test(s.email))
        : author.some((a) => {
            const low = a.toLowerCase();
            return s.author.toLowerCase() === low || s.email?.toLowerCase() === low;
          }))) &&
    (!text || text.test(s.text))
  );
}

/** Deterministic per `(trigger, signals)` so downstream jobs (e.g. `noon run --key`) dedupe. */
export function triggerKey(name: string, signals: readonly Signal[]): string {
  const keys = signals.map((s) => s.key).sort();
  return `trigger-${createHash("sha256")
    .update(`${name}\n${keys.join("\n")}`)
    .digest("hex")
    .slice(0, 16)}`;
}

/**
 * Evaluates triggers against unseen signals, grouping matches per `(triggerName, stream)` and
 * skipping signal keys already recorded in `triggered`.
 */
export function planTriggers(
  triggers: Record<string, Trigger>,
  signals: readonly Signal[],
  triggered: Triggered,
  now: number,
  workHours: StandaloneTriageConfig["work_hours"],
): TriggerPlan {
  const runs: TriggerRun[] = [];
  const alreadyConsumed = new Map<string, Signal>();
  const at = new Date(now);
  const hour = at.getHours();

  for (const [name, trigger] of Object.entries(triggers)) {
    const { when } = trigger;
    if (when.after !== undefined && hour < when.after) continue;
    if (when.work_hours_only && !inWorkHours(workHours, at)) continue;

    const groups = new Map<string, Signal[]>();
    for (const s of signals) {
      if (!triggerSignalMatches(when, s)) continue;
      if (triggered[triggerEntryKey(name, s.key)] !== undefined) {
        if (trigger.consume) alreadyConsumed.set(s.key, s);
        continue;
      }
      const stream = `${sourceId(s)}:${s.stream ?? s.channel}`;
      const list = groups.get(stream);
      if (list) list.push(s);
      else groups.set(stream, [s]);
    }

    for (const [stream, grouped] of groups) {
      runs.push({
        name,
        trigger,
        stream,
        key: triggerKey(name, grouped),
        signals: grouped,
      });
    }
  }

  return { runs, alreadyConsumed: [...alreadyConsumed.values()] };
}

/** Secret-free environment for trigger commands. */
export function triggerEnv(
  env: Record<string, string | undefined>,
  name: string,
  key: string,
): Record<string, string> {
  return {
    ...minimalEnv(env),
    TRIAGE_TRIGGER: name,
    TRIAGE_KEY: key,
  };
}

/** One-line summary for a loud (`quiet: false`) trigger notification. */
export function triggerLine(run: TriggerRun): string {
  const first = run.signals[0]!;
  const snippet = first.text.split("\n")[0]?.trim() ?? "";
  const count = run.signals.length > 1 ? ` (${run.signals.length})` : "";
  const detail = snippet ? `: ${clip(snippet, 80)}` : "";
  return `Trigger ${run.name}${count} · ${first.channel}${detail}`;
}

/**
 * Runs one trigger command with `{ trigger, key, signals }` on stdin and `minimalEnv`.
 * Records Slack targets in `.state/replies.json` beforehand so receiving agents can use
 * `task slack:reply`. Returns an error message on non-zero exit, or undefined on success.
 */
export async function runTrigger(
  root: string,
  run: TriggerRun,
  now = Date.now(),
): Promise<string | undefined> {
  recordReplyTargets(join(root, ".state"), run.key, run.signals, now);
  const argv =
    typeof run.trigger.run === "string" ? ["/bin/sh", "-c", run.trigger.run] : run.trigger.run;
  const proc = Bun.spawn(argv, {
    cwd: root,
    env: triggerEnv(process.env, run.name, run.key),
    stdin: new Blob([JSON.stringify({ trigger: run.name, key: run.key, signals: run.signals })]),
    stdout: "inherit",
    stderr: "inherit",
    timeout: run.trigger.timeout,
  });
  const code = await proc.exited;
  return code === 0 ? undefined : `trigger ${run.name} exited ${code}`;
}

/**
 * Evaluates and executes triggers on unseen signals before `capSignals` and LLM triage.
 * Under `dryRun`, logs what would run and returns would-be consumed/loud sets with zero side effects.
 */
export async function executeTriggers(opts: {
  root: string;
  stateDir: string;
  triggers: Record<string, Trigger>;
  signals: readonly Signal[];
  now: number;
  workHours: StandaloneTriageConfig["work_hours"];
  dryRun: boolean;
  runner?: (root: string, run: TriggerRun, now: number) => Promise<string | undefined>;
}): Promise<TriggerOutcome> {
  const { root, stateDir, triggers, signals, now, workHours, dryRun, runner = runTrigger } = opts;
  if (Object.keys(triggers).length === 0 || signals.length === 0) {
    return { fired: [], loud: [], consumed: [], failures: [] };
  }

  const triggeredPath = join(stateDir, "triggered.json");
  let triggered = pruneTriggered(readState<Triggered>(triggeredPath), now);
  const { runs, alreadyConsumed } = planTriggers(triggers, signals, triggered, now, workHours);

  const consumedByKey = new Map<string, Signal>(alreadyConsumed.map((s) => [s.key, s]));
  const fired: string[] = [];
  const loud: TriggerRun[] = [];
  const failures: string[] = [];

  for (const run of runs) {
    if (dryRun) {
      const noun = run.signals.length === 1 ? "signal" : "signals";
      console.log(`would run trigger ${run.name} for ${run.signals.length} ${noun}`);
      if (run.trigger.consume) {
        for (const s of run.signals) consumedByKey.set(s.key, s);
      }
      if (!run.trigger.quiet) loud.push(run);
      continue;
    }

    const err = await runner(root, run, now);
    if (err) {
      failures.push(err);
      continue;
    }

    triggered = recordTriggered(triggered, run.name, run.signals, now);
    writeState(triggeredPath, triggered);
    fired.push(run.name);
    if (run.trigger.consume) {
      for (const s of run.signals) consumedByKey.set(s.key, s);
    }
    if (!run.trigger.quiet) loud.push(run);
  }

  return {
    fired: [...new Set(fired)],
    loud,
    consumed: [...consumedByKey.values()],
    failures,
  };
}
