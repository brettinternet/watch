import { hostname } from "node:os";
import {
  type Priority,
  rank,
  type StandaloneTriageConfig,
  type UpstreamConfig,
} from "../core/config";
import { clip } from "./llm";
import { stripRelayEnv } from "../core/relay";

const HOST = hostname().split(".")[0];

export const PUSHOVER_LIMIT = 1024;
const TITLE_LIMIT = 100;

export type StillOpenEntry = {
  id: string;
  line: string;
  url?: string;
};

export type NotificationPlan = {
  priority: Priority;
  title: string;
  body: string;
  url?: string;
  /** Which `StillOpenEntry.id`s fit in full in `body` (eligible to advance `reminded`). */
  includedStillIds: string[];
  /** True when this notification carries the triage or loud-action summary. */
  carriesTriage?: boolean;
};

export type AssembleNotificationInput = {
  carrier?: {
    priority: Priority;
    title: string;
    summary: string;
    url?: string;
  };
  actions?: string[];
  triggers?: string[];
  still?: StillOpenEntry[];
  stillPriority?: Priority;
  limit?: number;
};

/**
 * Fits `lines` within `limit` characters on line boundaries, appending `… (+N more)` when trailing
 * lines are dropped. `included` counts whole lines preserved intact from the start of `lines`.
 */
export function fitLines(
  lines: readonly string[],
  limit: number,
): { text: string; included: number } {
  if (!lines.length || limit <= 0) return { text: "", included: 0 };
  const full = lines.join("\n");
  if (full.length <= limit) return { text: full, included: lines.length };

  for (let kept = lines.length - 1; kept >= 1; kept--) {
    const suffix = `… (+${lines.length - kept} more)`;
    const candidate = `${lines.slice(0, kept).join("\n")}\n${suffix}`;
    if (candidate.length <= limit) return { text: candidate, included: kept };
  }

  if (lines.length === 1) return { text: clip(lines[0]!, limit), included: 0 };
  const suffix = `… (+${lines.length - 1} more)`;
  if (limit > suffix.length + 2) {
    return { text: `${clip(lines[0]!, limit - suffix.length - 1)}\n${suffix}`, included: 0 };
  }
  return { text: clip(lines[0]!, limit), included: 0 };
}

function assembleStill(
  still: readonly StillOpenEntry[],
  stillPriority: Priority,
  limit: number,
): NotificationPlan {
  const lines = still.length > 1 ? still.map((s) => `• ${s.line}`) : [still[0]!.line];
  const { text, included } = fitLines(lines, limit);
  const url = still.find((s) => s.url)?.url;
  return {
    priority: rank(stillPriority) >= rank("high") ? "high" : "low",
    title: clip(
      `Still open: ${still.length > 1 ? `${still.length} follow-ups` : still[0]!.line}`,
      TITLE_LIMIT,
    ),
    body: text,
    ...(url ? { url } : {}),
    includedStillIds: still.slice(0, included).map((s) => s.id),
  };
}

function assembleCarrier(
  carrier: NonNullable<AssembleNotificationInput["carrier"]>,
  actionsLine: string | undefined,
  limit: number,
): NotificationPlan {
  let body: string;
  if (!actionsLine) {
    body =
      carrier.summary.length <= limit
        ? carrier.summary
        : fitLines(carrier.summary.split("\n"), limit).text;
  } else {
    const summaryBudget = limit - actionsLine.length - 1;
    if (summaryBudget <= 0) {
      body = clip(actionsLine, limit);
    } else if (!carrier.summary) {
      body = actionsLine;
    } else {
      const fitted =
        carrier.summary.length <= summaryBudget
          ? carrier.summary
          : fitLines(carrier.summary.split("\n"), summaryBudget).text;
      body = fitted ? `${fitted}\n${actionsLine}` : actionsLine;
    }
  }
  return {
    priority: carrier.priority,
    title: clip(carrier.title, TITLE_LIMIT),
    body,
    ...(carrier.url ? { url: carrier.url } : {}),
    includedStillIds: [],
    carriesTriage: true,
  };
}

/**
 * Assembles one or two Pushover-budgeted notifications (1024-char ceiling).
 *
 * - Always reserves space for `Actions: ...` when present so it is never silently chopped off.
 * - Sends one combined notification when `summary + actions + still` fits in `limit`.
 * - Splits `Still open:` into its own `low` (or `high` if a high ask waits) notification whenever
 *   combining them would exceed `limit`.
 */
export function assembleNotifications(input: AssembleNotificationInput): NotificationPlan[] {
  const {
    carrier,
    actions = [],
    triggers = [],
    still = [],
    stillPriority = "low",
    limit = PUSHOVER_LIMIT,
  } = input;
  if (!carrier && !still.length) return [];
  if (!carrier) return [assembleStill(still, stillPriority, limit)];

  const footerLines = [
    actions.length ? `Actions: ${actions.join(", ")}` : undefined,
    triggers.length ? `Triggers: ${triggers.join(", ")}` : undefined,
  ].filter((l): l is string => Boolean(l));
  const actionsLine = footerLines.length ? footerLines.join("\n") : undefined;
  if (!still.length) return [assembleCarrier(carrier, actionsLine, limit)];

  const stillBlock = `Still open:\n${still.map((s) => `• ${s.line}`).join("\n")}`;
  const combined = [carrier.summary, actionsLine, stillBlock].filter(Boolean).join("\n");
  if (combined.length <= limit) {
    return [
      {
        priority: carrier.priority,
        title: clip(carrier.title, TITLE_LIMIT),
        body: combined,
        ...(carrier.url ? { url: carrier.url } : {}),
        includedStillIds: still.map((s) => s.id),
        carriesTriage: true,
      },
    ];
  }

  return [assembleCarrier(carrier, actionsLine, limit), assembleStill(still, stillPriority, limit)];
}

const TYPE: Record<Priority, string> = {
  none: "info",
  low: "info",
  normal: "info",
  high: "warning",
  emergency: "failure",
};

export function tellArgv(
  root: string,
  cfg: StandaloneTriageConfig["notify"],
  p: Priority,
  title: string,
  body: string,
  url?: string,
): string[] {
  return [
    "tell",
    "-C",
    root,
    "--json",
    "notify",
    "--title",
    `[${HOST}] ${title}`,
    "--type",
    TYPE[p],
    ...(url ? ["--url", url] : []),
    ...(cfg.args[p] ?? []),
    "--",
    body,
  ];
}

/**
 * Tell exit 0 is accepted and 5 is uncertain (it may have arrived), so neither is resent.
 * Anything else leaves the signals unhandled for the next run.
 */
export async function notify(
  argv: string[],
  opts?: { upstream?: UpstreamConfig },
): Promise<{ delivered: boolean; detail: string }> {
  const proc = Bun.spawn(argv, {
    env: stripRelayEnv(process.env, opts?.upstream),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    delivered: code === 0 || code === 5,
    detail: `exit ${code} ${stdout.trim()} ${stderr.trim()}`.trim(),
  };
}
