/**
 * Opt-in local Tell notification escalation host tool (`tell_notify`).
 * Invokes `tell --json notify ... -` argv-only (never a shell) with body on stdin,
 * validates URLs/tags strictly, fails closed when disabled or `--read-only`,
 * scrubs under core egress policy, and logs to mode-0600 `.state/mcp-audit.jsonl`.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { effectiveEgress, registerHostToolSchema } from "../core/config";
import { resolveEgressMode, scrubText } from "../core/egress";
import {
  bunCommandRunner,
  type CommandRunner,
  type HostToolContext,
  runAuditedHostTool,
} from "./runner";

export const TELL_LEVELS = ["low", "normal", "high", "critical"] as const;
export type TellLevel = (typeof TELL_LEVELS)[number];

/** Opt-in local Tell notification escalation tool. */
export const TellConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    default_level: z.enum(TELL_LEVELS).default("normal"),
  })
  .strict();
export type TellConfig = z.infer<typeof TellConfigSchema>;

declare module "../core/config" {
  interface HostToolConfigMap {
    tell: TellConfig;
  }
}

registerHostToolSchema("tell", TellConfigSchema);

export const TELL_NOTIFICATION_TYPES = ["info", "success", "warning", "failure"] as const;
export type TellNotificationType = (typeof TELL_NOTIFICATION_TYPES)[number];

const MAX_URL_LENGTH = 1024;
const TELL_TIMEOUT_MS = 10_000;
const PUSHOVER_TAG_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;

export interface TellAlertOptions {
  title?: string;
  level?: TellLevel | "urgent";
  type?: TellNotificationType;
  url?: string;
  pushover_tag?: string;
  body: string;
}

export interface TellNotifyResult {
  delivered: boolean;
  outcome?: string;
  route?: string;
  receipt?: string;
  reason?: string;
}

export interface TellCancelResult {
  cancelled: boolean;
  reason?: string;
}

/** Normalize Tell urgency levels, mapping legacy `"urgent"` to `"critical"`. */
export function normalizeTellLevel(level: TellLevel | "urgent"): TellLevel {
  return level === "urgent" ? "critical" : level;
}

/** Validate an http(s) notification URL (max 1024 chars, no control chars or whitespace). */
export function validateTellUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** Validate a Pushover alert tag slug (`/^[a-zA-Z0-9._-]{1,64}$/`, no leading `-` flag). */
export function validatePushoverTag(raw: string): string | null {
  if (!PUSHOVER_TAG_RE.test(raw) || raw.startsWith("-")) {
    return null;
  }
  return raw;
}

interface ParsedTellJson {
  outcome?: string;
  route?: string;
  receipt?: string;
  reason?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseTellJsonOutput(stdout: string): ParsedTellJson {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;

    const outcome = nonEmptyString(record.outcome);
    const route = nonEmptyString(record.route);
    let receipt = nonEmptyString(record.receipt);
    let reason = nonEmptyString(record.reason) ?? nonEmptyString(record.error);

    if (Array.isArray(record.attempts)) {
      let attemptReason: string | undefined;
      for (const item of record.attempts) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const attempt = item as Record<string, unknown>;
        if (!receipt) receipt = nonEmptyString(attempt.receipt);
        const r = nonEmptyString(attempt.reason);
        if (r) attemptReason = r;
      }
      if (!reason) reason = attemptReason;
    }

    return { outcome, route, receipt, reason };
  } catch {
    return {};
  }
}

/** Outbound proactive notification bridge delegating to `tell` argv-only. */
export class TellNotifier {
  private readonly enabled: boolean;
  private readonly defaultLevel: TellLevel;
  private readonly runner: CommandRunner;

  constructor(
    config: { enabled: boolean; default_level: TellLevel | "urgent" },
    runner: CommandRunner = bunCommandRunner,
  ) {
    this.enabled = config.enabled;
    this.defaultLevel = normalizeTellLevel(config.default_level);
    this.runner = runner;
  }

  async notify(options: TellAlertOptions): Promise<TellNotifyResult> {
    if (!this.enabled) return { delivered: false, reason: "tell disabled" };
    const body = options.body.trim().slice(0, 1000);
    if (!body) return { delivered: false, reason: "empty message" };

    if (options.type !== undefined && !TELL_NOTIFICATION_TYPES.includes(options.type)) {
      return { delivered: false, reason: "invalid notification type" };
    }

    let validUrl: string | undefined;
    if (options.url !== undefined) {
      const checked = validateTellUrl(options.url);
      if (!checked) {
        return {
          delivered: false,
          reason: "invalid url: must be an http(s) URL up to 1024 characters",
        };
      }
      validUrl = checked;
    }

    let validTag: string | undefined;
    if (options.pushover_tag !== undefined) {
      const checked = validatePushoverTag(options.pushover_tag);
      if (!checked) {
        return {
          delivered: false,
          reason: "invalid pushover_tag: must match /^[a-zA-Z0-9._-]{1,64}$/ without leading '-'",
        };
      }
      validTag = checked;
    }

    const level = normalizeTellLevel(options.level ?? this.defaultLevel);
    const argv = ["tell", "--json", "notify", "--level", level];
    if (options.title?.trim()) {
      argv.push("--title", options.title.trim().slice(0, 100));
    }
    if (options.type) {
      argv.push("--type", options.type);
    }
    if (validUrl) {
      argv.push("--url", validUrl);
    }
    if (validTag) {
      argv.push("--pushover-tag", validTag);
    }
    argv.push("-");

    try {
      const result = await this.runner.exec(argv, {
        stdin: body,
        timeoutMs: TELL_TIMEOUT_MS,
        preserveUserEnv: true,
      });
      const parsed = parseTellJsonOutput(result.stdout);

      if (result.exitCode === 0) {
        return {
          delivered: true,
          outcome: parsed.outcome ?? "accepted",
          ...(parsed.route ? { route: parsed.route } : {}),
          ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
        };
      }

      if (result.exitCode === 5) {
        return {
          delivered: false,
          outcome: parsed.outcome ?? "uncertain",
          ...(parsed.route ? { route: parsed.route } : {}),
          ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
          reason: parsed.reason ?? "uncertain delivery (tell exited 5)",
        };
      }

      return {
        delivered: false,
        ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
        ...(parsed.route ? { route: parsed.route } : {}),
        ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
        reason: parsed.reason ?? `tell exited ${result.exitCode}`,
      };
    } catch {
      return { delivered: false, reason: "tell unavailable" };
    }
  }

  async cancelPushoverTag(tag: string): Promise<TellCancelResult> {
    if (!this.enabled) return { cancelled: false, reason: "tell disabled" };
    const validTag = validatePushoverTag(tag);
    if (!validTag) {
      return {
        cancelled: false,
        reason: "invalid pushover_tag: must match /^[a-zA-Z0-9._-]{1,64}$/ without leading '-'",
      };
    }

    const argv = ["tell", "pushover", "cancel", "--tag", validTag];
    try {
      const result = await this.runner.exec(argv, {
        timeoutMs: TELL_TIMEOUT_MS,
        preserveUserEnv: true,
      });
      if (result.exitCode === 0) return { cancelled: true };
      return { cancelled: false, reason: `tell exited ${result.exitCode}` };
    } catch {
      return { cancelled: false, reason: "tell unavailable" };
    }
  }
}

/** Registers `tell_notify` when `host_tools.tell.enabled` is true and the relay is not `--read-only`. */
export function registerTellTools(server: McpServer, ctx: HostToolContext): void {
  const tellCfg = ctx.cfg.host_tools.tell;
  if (!tellCfg?.enabled || ctx.readOnly) return;

  const runner = ctx.runner ?? bunCommandRunner;
  const notifier = new TellNotifier(tellCfg, runner);
  const egress = effectiveEgress(ctx.cfg.node);

  server.registerTool(
    "tell_notify",
    {
      description:
        "Send a local escalation notification via Tell (argv-only; respects desktop/Pushover routing).",
      inputSchema: {
        title: z.string().min(1).max(100).optional(),
        body: z.string().min(1).max(1000),
        level: z.enum(TELL_LEVELS).optional(),
        type: z.enum(TELL_NOTIFICATION_TYPES).optional(),
        url: z.string().min(1).max(1024).optional(),
        pushover_tag: z.string().min(1).max(64).optional(),
      },
    },
    (args) =>
      runAuditedHostTool(ctx, "tell_notify", async () => {
        const mode = resolveEgressMode(egress, { mcpTool: "tell_notify" });
        const title =
          egress && mode === "scrub_local" && args.title
            ? scrubText(args.title, egress).text
            : args.title;
        const body =
          egress && mode === "scrub_local" ? scrubText(args.body, egress).text : args.body;
        const res = await notifier.notify({
          ...args,
          ...(title !== undefined ? { title } : {}),
          body,
        });
        return {
          ...(res.delivered ? {} : { isError: true }),
          content: [{ type: "text", text: JSON.stringify(res) }],
        };
      }),
  );
}
