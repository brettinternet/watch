/**
 * Generic local command source: runs a per-clone watcher command with a strictly scoped
 * environment and parses its stdout JSON array into Signals. Output is untrusted and validated
 * strictly with Zod.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { Argv, CommonSourceFields, Duration, expand, Priority } from "../../core/config";
import { minimalEnv } from "../../core/types";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const commandConfigSchema = z
  .object({
    command: z.union([z.string().min(1), Argv]),
    timeout: Duration.prefault("30s"),
    cwd: z.string().min(1).transform(expand).optional(),
    ...CommonSourceFields,
  })
  .strict();
export type CommandSource = z.infer<typeof commandConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    command: CommandSource;
  }
}

const DEFAULT_CWD = resolve(import.meta.dir, "../../..");

const DecimalTs = z.string().regex(/^\d+(?:\.\d+)?$/, "expected a decimal timestamp string");

const IsoTime = z
  .string()
  .refine((s) => Number.isFinite(Date.parse(s)), "expected a valid ISO timestamp");

const RawCommandSignal = z.object({
  key: z.string().min(1),
  channel: z.string().min(1),
  text: z.string().min(1),
  ts: DecimalTs.optional(),
  time: IsoTime.optional(),
  author: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
  authorTitle: z.string().min(1).optional(),
  thread: z.string().min(1).optional(),
  stream: z.string().min(1).optional(),
  url: z.url().optional(),
  to: z.string().min(1).optional(),
  bot: z.boolean().optional(),
  floor: Priority.optional(),
});

const CommandOutput = z.array(RawCommandSignal);

/**
 * Strictly scoped environment for a command source: minimal baseline plus only
 * `COMMAND_<NAME>_*` variables and non-secret run metadata (`WATCH_SOURCE`, `WATCH_SINCE`).
 */
export function commandEnv(
  name: string,
  env: Record<string, string | undefined>,
  since: string,
): Record<string, string> {
  const prefix = `COMMAND_${name.toUpperCase()}_`;
  const out = minimalEnv(env);
  for (const [k, v] of Object.entries(env)) {
    if (v && k.startsWith(prefix)) out[k] = v;
  }
  out.WATCH_SOURCE = `command/${name}`;
  out.WATCH_SINCE = since;
  return out;
}

/** Validates and normalizes a command source's stdout JSON into Signal[]. */
export function parseCommandOutput(name: string, stdout: string, now = Date.now()): Signal[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (e) {
    throw new Error(`command/${name} invalid JSON: ${(e as Error).message}`);
  }
  const parsed = CommandOutput.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`command/${name} invalid signal output: ${issues}`);
  }
  return parsed.data.map((item): Signal => {
    let ts: string;
    let time: string;
    if (item.ts && item.time) {
      ts = item.ts;
      time = new Date(Date.parse(item.time)).toISOString();
    } else if (item.time) {
      const ms = Date.parse(item.time);
      ts = (ms / 1000).toFixed(3);
      time = new Date(ms).toISOString();
    } else if (item.ts) {
      ts = item.ts;
      const ms = Math.floor(Number(item.ts) * 1000);
      time = Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(now).toISOString();
    } else {
      ts = (now / 1000).toFixed(3);
      time = new Date(now).toISOString();
    }
    return {
      key: item.key,
      source: name,
      kind: "command",
      channel: item.channel,
      ts,
      time,
      author: item.author ?? name,
      text: item.text,
      ...(item.email ? { email: item.email } : {}),
      ...(item.authorTitle ? { authorTitle: item.authorTitle } : {}),
      ...(item.thread ? { thread: item.thread } : {}),
      ...(item.stream ? { stream: item.stream } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.to ? { to: item.to } : {}),
      ...(item.bot ? { bot: true as const } : {}),
      ...(item.floor ? { floor: item.floor } : {}),
    };
  });
}

function readStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const done = (async () => {
    try {
      for (;;) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        buf += dec.decode(value, { stream: true });
      }
      buf += dec.decode();
    } catch {
      // Stream cancelled on timeout.
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    done,
    text: () => buf,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

export async function collectCommand(
  name: string,
  source: CommandSource,
  ctx: CollectCtx,
  now = Date.now(),
): Promise<Signal[]> {
  const argv =
    typeof source.command === "string" ? ["/bin/sh", "-c", source.command] : source.command;
  let timedOut = false;
  const proc = Bun.spawn(argv, {
    cwd: source.cwd ?? DEFAULT_CWD,
    env: commandEnv(name, ctx.env, ctx.since),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = readStream(proc.stdout);
  const stderr = readStream(proc.stderr);
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, source.timeout);
  let code: number;
  try {
    code = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) {
    stdout.cancel();
    stderr.cancel();
  } else {
    await Promise.all([stdout.done, stderr.done]);
  }
  const clipped = stderr.text().trim().slice(-300);
  const detail = clipped ? `: ${clipped}` : "";
  if (timedOut) {
    throw new Error(`command/${name} timed out after ${source.timeout}ms${detail}`);
  }
  if (code !== 0) {
    throw new Error(`command/${name} exited ${code}${detail}`);
  }
  return parseCommandOutput(name, stdout.text(), now);
}

export const commandCollector: CollectorModule<CommandSource> = {
  kind: "command",
  configSchema: commandConfigSchema,
  secretEnvPrefix: "COMMAND_",
  async collect(ctx) {
    const signals = await collectCommand(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `command/${ctx.instance}`;
    const issues: string[] = [];
    if (ctx.config.cwd) {
      if (!existsSync(ctx.config.cwd)) issues.push(`cwd not found: ${ctx.config.cwd}`);
      else if (!statSync(ctx.config.cwd).isDirectory())
        issues.push(`cwd is not a directory: ${ctx.config.cwd}`);
    }
    if (Array.isArray(ctx.config.command)) {
      const bin = ctx.config.command[0]!;
      const found = bin.includes("/")
        ? existsSync(resolve(ctx.config.cwd ?? ctx.root, bin))
        : Boolean(Bun.which(bin));
      if (!found) issues.push(`executable not found: ${bin}`);
    }
    if (issues.length) return [{ status: "fail", name, detail: issues.join("; ") }];
    const what = Array.isArray(ctx.config.command) ? ctx.config.command[0]! : "shell";
    return [
      { status: "ok", name, detail: ctx.config.cwd ? `${what} · cwd ${ctx.config.cwd}` : what },
    ];
  },
};

collectorRegistry.register(commandCollector);
