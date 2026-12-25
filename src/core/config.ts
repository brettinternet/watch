import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

export const PRIORITIES = ["none", "low", "normal", "high", "emergency"] as const;
export const Priority = z.enum(PRIORITIES);
export type Priority = z.infer<typeof Priority>;
export const rank = (p: Priority) => PRIORITIES.indexOf(p);

const UNITS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export const Duration = z
  .string()
  .regex(/^\d+[smhd]$/, "use a duration like 30s, 3m, 24h, or 2d")
  .transform((s) => Number(s.slice(0, -1)) * UNITS[s.at(-1) as keyof typeof UNITS]);

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** A local date, YYYY-MM-DD, or an inclusive range of them, as [from, to]. */
const DayOff = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}(\.\.\d{4}-\d{2}-\d{2})?$/,
    "use a date like 2026-12-24 or 2026-12-24..2027-01-01",
  )
  .transform((s) => s.split("..") as [string] | [string, string])
  .refine((d) => d.every((x) => new Date(`${x}T00:00Z`).toISOString().startsWith(x)), {
    message: "invalid date",
  })
  .refine((d) => d.length === 1 || d[0] <= d[1], { message: "range must not end before it starts" })
  .transform((d) => [d[0], d.at(-1)!] as const);

/** Minimum priority for a VIP or channel. Empty means normal; emergency would page on every message. */
const Floor = z
  .enum(["low", "normal", "high"])
  .nullable()
  .transform((p) => p ?? "normal");
/** Keys normalized with `key`, so lookups need no case or prefix handling. */
export const floors = (keys: z.ZodString | z.ZodEmail, key: (k: string) => string) =>
  z
    .record(keys, Floor)
    .default({})
    .transform((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [key(k), v])));

/** A 5-field cron expression or nickname, in local time. */
export const Cron = z.string().refine(
  (s) => {
    try {
      return Bun.cron.parse(s) !== null;
    } catch {
      return false;
    }
  },
  { message: "use a cron expression like 0 9 * * 1-5" },
);

/** Cron schedule, or `false` to run on every triage pass (clearing a source's default). */
export const Schedule = z
  .union([Cron, z.literal(false)])
  .transform((s) => (s === false ? undefined : s));

/** Fields every collector source accepts. */
export const CommonSourceFields = {
  // Trusted guidance for triaging this source's signals, e.g. what to look for or skip
  instructions: z.string().min(1).optional(),
  // Collect at the first run after each occurrence instead of every run
  schedule: Schedule.optional(),
};

export type CommonSource = {
  instructions?: string;
  schedule?: string;
};

export const Name = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "use lowercase letters, digits, - or _");
export const Argv = z.array(z.string().min(1)).min(1);
export const Regex = z
  .string()
  .min(1)
  .transform((s, ctx) => {
    try {
      return new RegExp(s, "i");
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  });
export const Channels = z
  .array(
    z
      .string()
      .min(1)
      .transform((c) => c.replace(/^#/, "")),
  )
  .min(1);

/** A configured path with `~` for the home directory, made absolute. */
export const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

export const Point = {
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
};

// No separators: a name is also the SLACK_<NAME>_ (LINEAR_, JIRA_) env prefix, which must not
// overlap. Names are unique per kind, so one workspace can share a name across kinds.
export const SourceName = z
  .string()
  .regex(/^[a-z][a-z0-9]{0,31}$/, "use lowercase letters and digits");

/**
 * Type map augmented by each collector module (`declare module "../../core/config"`).
 * Keeps `src/core/config.ts` free of per-source imports while preserving typed `cfg.collectors.<kind>`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SourceConfigMap {}

export type SourcesConfig = {
  [K in keyof SourceConfigMap]: Record<string, SourceConfigMap[K]>;
} & Record<string, Record<string, CommonSource>>;

const sourceSchemas = new Map<string, z.ZodType>();
const registeredSecretPrefixes = new Map<string, number>();

/** Registers a collector's Zod config schema (and optional secret env prefix) for dynamic Config validation. */
export function registerSourceSchema(
  kind: string,
  schema: z.ZodType,
  opts?: { secretEnvPrefix?: string },
): void {
  sourceSchemas.set(kind, schema);
  if (opts?.secretEnvPrefix) {
    registeredSecretPrefixes.set(
      opts.secretEnvPrefix,
      (registeredSecretPrefixes.get(opts.secretEnvPrefix) ?? 0) + 1,
    );
  }
}

/** Removes a dynamically registered source schema (intended for isolated tests). */
export function unregisterSourceSchema(kind: string, secretEnvPrefix?: string): void {
  sourceSchemas.delete(kind);
  if (secretEnvPrefix) {
    const next = (registeredSecretPrefixes.get(secretEnvPrefix) ?? 0) - 1;
    if (next <= 0) registeredSecretPrefixes.delete(secretEnvPrefix);
    else registeredSecretPrefixes.set(secretEnvPrefix, next);
  }
}

export function registeredSourceKinds(): string[] {
  return [...sourceSchemas.keys()];
}

/** Reorders registered source schemas so `kinds` appear first in canonical order, preserving any others after them. */
export function reorderSourceSchemas(kinds: readonly string[]): void {
  const ordered: [string, z.ZodType][] = [];
  const seen = new Set<string>();
  for (const kind of kinds) {
    if (seen.has(kind)) continue;
    const schema = sourceSchemas.get(kind);
    if (schema) {
      ordered.push([kind, schema]);
      seen.add(kind);
    }
  }
  for (const [kind, schema] of sourceSchemas) {
    if (!seen.has(kind)) ordered.push([kind, schema]);
  }
  sourceSchemas.clear();
  for (const [kind, schema] of ordered) sourceSchemas.set(kind, schema);
}

const CollectorsSchema = z.preprocess(
  (v) => (v === null ? {} : v),
  z
    .record(z.string(), z.record(SourceName, z.unknown()))
    .default({})
    .transform((raw, ctx): SourcesConfig => {
      const out: Record<string, Record<string, CommonSource>> = {};
      for (const kind of sourceSchemas.keys()) out[kind] = {};

      for (const [kind, instances] of Object.entries(raw)) {
        // Sweeps that need macOS privacy grants moved into the relay daemon (BL-52).
        if (kind === "imessage" && sourceSchemas.size > 0) {
          ctx.addIssue({
            code: "custom",
            path: [kind],
            message: `moved to host_tools.followups.imessage (with enabled: true); the relay daemon now runs the iMessage sweep. See README "Follow-up sweeps"`,
          });
          continue;
        }
        if (kind === "mail") {
          for (const [name, value] of Object.entries(instances)) {
            if (isPlain(value) && "followups" in value) {
              ctx.addIssue({
                code: "custom",
                path: [kind, name, "followups"],
                message: `moved to host_tools.followups.mail.${name} (drop its enabled key and set host_tools.followups.enabled: true); the relay daemon now runs the Apple Mail follow-up sweep. See README "Follow-up sweeps"`,
              });
            }
          }
        }
        const schema = sourceSchemas.get(kind);
        if (!schema) {
          if (sourceSchemas.size > 0) {
            ctx.addIssue({
              code: "custom",
              path: [kind],
              message: `unknown collector kind "${kind}"`,
            });
            continue;
          }
          out[kind] = instances as Record<string, CommonSource>;
          continue;
        }
        const parsedKind: Record<string, CommonSource> = {};
        for (const [name, value] of Object.entries(instances)) {
          const res = schema.safeParse(value);
          if (!res.success) {
            for (const issue of res.error.issues) {
              ctx.addIssue({
                code: "custom",
                path: [kind, name, ...issue.path],
                message: issue.message,
              });
            }
          } else {
            parsedKind[name] = res.data as CommonSource;
          }
        }
        out[kind] = parsedKind;
      }
      return out as SourcesConfig;
    }),
);

/**
 * Type map augmented by each host-tool module (`declare module "../core/config"`).
 * Keeps `src/core/config.ts` free of host-tool imports while preserving typed `cfg.host_tools.<name>`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface HostToolConfigMap {}

export type HostToolsConfig = {
  [K in keyof HostToolConfigMap]?: HostToolConfigMap[K];
} & Record<string, unknown>;

const hostToolSchemas = new Map<string, z.ZodType>();

/** Registers a host-tool module's Zod config schema for dynamic `host_tools.<name>` validation. */
export function registerHostToolSchema(name: string, schema: z.ZodType): void {
  hostToolSchemas.set(name, schema);
}

/** Removes a dynamically registered host-tool schema (intended for isolated tests). */
export function unregisterHostToolSchema(name: string): void {
  hostToolSchemas.delete(name);
}

export function registeredHostToolNames(): string[] {
  return [...hostToolSchemas.keys()];
}

const HostToolsSchema = z.preprocess(
  (v) => (v === null ? {} : v),
  z
    .record(Name, z.unknown())
    .default({})
    .transform((raw, ctx): HostToolsConfig => {
      const out: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(raw)) {
        const schema = hostToolSchemas.get(name);
        if (!schema) {
          if (hostToolSchemas.size > 0) {
            ctx.addIssue({
              code: "custom",
              path: [name],
              message: `unknown host tool "${name}"`,
            });
            continue;
          }
          out[name] = value;
          continue;
        }
        const res = schema.safeParse(value);
        if (!res.success) {
          for (const issue of res.error.issues) {
            ctx.addIssue({
              code: "custom",
              path: [name, ...issue.path],
              message: issue.message,
            });
          }
        } else {
          out[name] = res.data;
        }
      }
      return out as HostToolsConfig;
    }),
);

/** Source kinds that can open follow-ups; see src/triage/followups.ts. */
export const FOLLOWUP_KINDS = ["slack", "github", "linear", "jira", "mail"] as const;

/** Source kinds and activity the morning standup reports; see src/triage/standup.ts. */
export const STANDUP_KINDS = ["github", "linear", "jira"] as const;
// Previous work day: opened, merged, reviewed PRs and issue status changes. Now: my open PRs and
// in-progress issues.
export const STANDUP_ACTIVITY = [
  "opened",
  "merged",
  "reviewed",
  "issues",
  "open",
  "in_progress",
] as const;

/** What watch itself can do with an item; see `runBuiltins`. */
export const BUILTINS = ["mark_read", "dismiss", "snooze"] as const;

/** Which triaged items an action or research profile applies to; see `whenMatches`. */
const When = z
  .object({
    categories: z.array(Name).min(1).optional(),
    sources: z.array(z.string()).min(1).optional(), // kind/name, e.g. slack/acme
    min_priority: Priority.default("high"),
    max_priority: Priority.optional(),
    after: z.number().int().min(0).max(23).optional(), // local hour
    // Signal filters: one of the item's signals must pass all set filters, and `sources`.
    channels: Channels.optional(),
    to: z.array(z.string().min(1)).min(1).optional(), // e.g. dm, me, my_thread, others
    bot: z.boolean().optional(),
    text: Regex.optional(), // case-insensitive regex
  })
  .strict();
export type When = z.infer<typeof When>;

/** Signal-level matchers for pre-LLM deterministic triggers; requires at least one filter. */
const TriggerWhen = z
  .object({
    sources: z.array(z.string()).min(1).optional(), // kind/name, e.g. slack/acme
    channels: Channels.optional(),
    to: z.array(z.string().min(1)).min(1).optional(), // e.g. dm, me, my_thread, others
    bot: z.boolean().optional(),
    author: z.union([Regex, z.array(z.string().min(1)).min(1)]).optional(),
    text: Regex.optional(), // case-insensitive regex
    after: z.number().int().min(0).max(23).optional(), // local hour
    work_hours_only: z.boolean().default(false),
  })
  .strict()
  .refine(
    (w) =>
      w.sources !== undefined ||
      w.channels !== undefined ||
      w.to !== undefined ||
      w.bot !== undefined ||
      w.author !== undefined ||
      w.text !== undefined ||
      w.after !== undefined,
    { message: "set at least one matcher in when" },
  );
export type TriggerWhen = z.infer<typeof TriggerWhen>;

const Trigger = z
  .object({
    when: TriggerWhen,
    run: z.union([z.string().min(1), Argv]),
    timeout: Duration.prefault("30s"),
    quiet: z.boolean().default(true),
    consume: z.boolean().default(false),
  })
  .strict();
export type Trigger = z.infer<typeof Trigger>;

const Action = z
  .object({
    when: When,
    // Either a command, which gets the item on stdin, or built-ins, which never notify.
    run: z.union([z.string().min(1), Argv]).optional(),
    do: z.array(z.enum(BUILTINS)).min(1).optional(),
    timeout: Duration.prefault("30s"),
    // Runs without forcing a notification, for commands that only tidy up.
    quiet: z.boolean().default(false),
  })
  .strict()
  .refine((a) => !a.run !== !a.do, { message: "set exactly one of run or do" });
export type Action = z.infer<typeof Action>;

// Message text steers the research agent, so a tool it gets must start with a read verb and have
// no word that marks writing, running code, or driving a browser, e.g. add_comment,
// evaluate_script, or new_page. A guardrail on names, not a guarantee: read what each tool does,
// and never allow one that fetches a URL anywhere on the web.
const READ_VERBS = new Set(
  "count describe fetch find get list lookup query read search show status view".split(" "),
);
const UNSAFE_WORDS = new Set(
  (
    "add append approve archive assign browse cancel click close crawl create delete deploy " +
    "disable dismiss drag edit enable eval evaluate exec execute fill insert invoke kill mark " +
    "merge move navigate patch post publish push put reject remove rename resolve restart run " +
    "save schedule scrape send set share snooze start stop submit toggle transition trigger " +
    "update upload upsert write"
  ).split(" "),
);

/** The words of a tool name in snake, kebab, or camel case, lowercased. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Why an allow-listed research tool is refused, or undefined when it's acceptable. */
export function unsafeTool(tool: string, servers: string[]): string | undefined {
  // Only the characters MCP names use: claude splits --allowedTools on commas and spaces, so
  // one entry must not become several rules, such as a whole server's.
  const m = /^mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)$/.exec(tool);
  if (!m) return "name one MCP tool as mcp__<server>__<tool>, without wildcards";
  if (!servers.includes(m[1]!)) return `server ${m[1]} is not in research.servers`;
  const [verb, ...rest] = words(m[2]!);
  if (!READ_VERBS.has(verb ?? ""))
    return `start with a read verb (${[...READ_VERBS].join(", ")}); research tools must only read`;
  const bad = rest.find((w) => UNSAFE_WORDS.has(w));
  return bad
    ? `"${bad}" marks a tool that writes or reaches out; research tools must only read`
    : undefined;
}

/**
 * Agentic look-ups for the items worth it, with read-only tools from this host's Claude MCP
 * servers and local checkouts. Each research run's brief joins the second triage pass as context.
 */
const Research = z
  .object({
    // Extra claude arguments, e.g. [--model, sonnet]
    args: z.array(z.string()).default([]),
    // Server names from this host's user-scope Claude config (~/.claude.json mcpServers)
    servers: z.array(z.string().min(1)).default([]),
    // The only tools the agent may call: mcp__<server>__<tool>, read-only
    tools: z.array(z.string()).default([]),
    // Local checkouts the agent may Read, Grep, and Glob; nothing else on disk
    repos: z.array(z.string().min(1)).default([]),
    // Most items researched per run, highest priority first
    items: z.number().int().min(1).max(5).default(2),
    // Most each research run may spend
    usd: z.number().positive().default(0.5),
    timeout: Duration.prefault("3m"),
    // What to research for matching items; the first matching profile applies
    profiles: z.record(Name, z.object({ when: When, ask: z.string().min(1) }).strict()).default({}),
  })
  .strict()
  .superRefine((r, ctx) => {
    r.tools.forEach((tool, i) => {
      const why = unsafeTool(tool, r.servers);
      if (why) ctx.addIssue({ code: "custom", path: ["tools", i], message: `${tool}: ${why}` });
    });
  });
export type Research = z.infer<typeof Research>;

export const EnvVarName = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, "use an environment variable name like WATCH_RELAY_TOKEN");

const BLOCKED_RELAY_ENV_PREFIXES = [
  "SLACK_",
  "PUSHOVER_",
  "LINEAR_",
  "JIRA_",
  "BETTERSTACK_",
  "ROOTLY_",
  "WATCH_HEARTBEAT_",
  "WATCH_MCP_HTTP_",
  "ANTHROPIC_",
  "CLAUDE_CODE_",
] as const;

const BLOCKED_RELAY_ENV_NAMES = new Set(["GITHUB_TOKEN", "GH_TOKEN", "WATCH_RELAY_TOKEN"]);

/** Whether an environment variable name is a watch credential that proxied MCP children must never inherit. */
export function isBlockedRelayEnv(name: string, extraBlocked?: ReadonlySet<string>): boolean {
  if (BLOCKED_RELAY_ENV_NAMES.has(name) || extraBlocked?.has(name)) return true;
  if (BLOCKED_RELAY_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  for (const prefix of registeredSecretPrefixes.keys()) {
    if (name.startsWith(prefix)) return true;
  }
  return false;
}

const ExactToolName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    "use an exact tool name without wildcards or whitespace",
  );

const RelayMcpProxy = z
  .object({
    command: Argv,
    cwd: z.string().min(1).transform(expand).optional(),
    allow_tools: z
      .array(ExactToolName)
      .min(1, "allow_tools must list at least one exact tool name"),
    read_only: z.boolean().default(false),
    env_passthrough: z.array(EnvVarName).default([]),
    timeout: Duration.prefault("20s"),
  })
  .strict()
  .superRefine((proxy, ctx) => {
    const seen = new Set<string>();
    proxy.allow_tools.forEach((tool, i) => {
      if (seen.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["allow_tools", i],
          message: `duplicate tool "${tool}"`,
        });
      }
      seen.add(tool);
    });
    proxy.env_passthrough.forEach((name, i) => {
      if (isBlockedRelayEnv(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["env_passthrough", i],
          message: `${name} is a blocked secret environment variable and cannot be passed to proxied MCP children`,
        });
      }
    });
  });
export type RelayMcpProxy = z.infer<typeof RelayMcpProxy>;

const McpProxies = z.preprocess(
  (v) => (v === null ? {} : v),
  z
    .record(Name, RelayMcpProxy)
    .default({})
    .superRefine((proxies, ctx) => {
      const namespaced = new Map<string, string>();
      for (const [proxyName, proxy] of Object.entries(proxies)) {
        proxy.allow_tools.forEach((tool, i) => {
          const key = `${proxyName}_${tool}`;
          const prev = namespaced.get(key);
          if (prev) {
            ctx.addIssue({
              code: "custom",
              path: [proxyName, "allow_tools", i],
              message: `namespaced tool "${key}" collides with ${prev}`,
            });
          } else {
            namespaced.set(key, `${proxyName}.${tool}`);
          }
        });
      }
    }),
);
export type McpProxies = z.infer<typeof McpProxies>;

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

function parseIpv6Hextets(host: string): number[] | undefined {
  const raw = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!raw || raw.includes("%") || raw.includes(".")) return undefined;
  const halves = raw.split("::");
  if (halves.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (side === "") return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]!);
  if (!left) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = parseSide(halves[1]!);
  if (!right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** Whether `bind` is a loopback address (`localhost`, `127.0.0.0/8`, `::1`). */
export function isLoopbackBind(bind: string): boolean {
  const trimmed = bind.trim();
  if (!trimmed || trimmed !== bind) return false;
  if (trimmed.toLowerCase() === "localhost") return true;
  const v4 = parseIpv4Octets(trimmed);
  if (v4) return v4[0] === 127;
  const v6 = parseIpv6Hextets(trimmed);
  if (v6) return v6.slice(0, 7).every((h) => h === 0) && v6[7] === 1;
  return false;
}

/** Whether `bind` is a Tailscale IP (`100.64.0.0/10` CGNAT or `fd7a:115c:a1e0::/48` ULA). */
export function isTailscaleBind(bind: string): boolean {
  const trimmed = bind.trim();
  if (!trimmed || trimmed !== bind) return false;
  const v4 = parseIpv4Octets(trimmed);
  if (v4) return v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127;
  const v6 = parseIpv6Hextets(trimmed);
  if (v6) return v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0;
  return false;
}

/**
 * Fail-closed bind address check for the Streamable HTTP MCP endpoint.
 * Permits only loopback (`localhost`, `127.0.0.0/8`, `::1`) or Tailscale
 * (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) addresses — never wildcards (`0.0.0.0`, `::`)
 * or arbitrary LAN/public addresses.
 */
export function isAllowedMcpHttpBind(bind: string): boolean {
  return isLoopbackBind(bind) || isTailscaleBind(bind);
}

const AllowedOriginHostname = z
  .string()
  .min(1)
  .refine(
    (s) =>
      !/\s/.test(s) &&
      !s.includes("://") &&
      !s.includes("/") &&
      !s.includes("*") &&
      s.toLowerCase() !== "null",
    "use a bare origin hostname without scheme, path, or wildcards (e.g. work-mac.tailnet.ts.net)",
  );

const McpHttpClient = z
  .object({
    token_env: EnvVarName,
    allow_tools: z
      .array(ExactToolName)
      .min(1, "allow_tools must list at least one exact tool name"),
    read_only: z.boolean().default(true),
    no_slack: z.boolean().default(false),
  })
  .strict()
  .superRefine((client, ctx) => {
    const seen = new Set<string>();
    client.allow_tools.forEach((tool, i) => {
      if (seen.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["allow_tools", i],
          message: `duplicate tool "${tool}"`,
        });
      }
      seen.add(tool);
    });
  });
export type McpHttpClientConfig = z.infer<typeof McpHttpClient>;

const McpHttp = z
  .object({
    enabled: z.boolean().default(false),
    bind: z
      .string()
      .min(1)
      .default("127.0.0.1")
      .refine(
        isAllowedMcpHttpBind,
        "mcp_http.bind must be a loopback address (localhost, 127.0.0.0/8, ::1) or Tailscale IP (100.64.0.0/10, fd7a:115c:a1e0::/48)",
      ),
    port: z.number().int().min(0).max(65535).default(8787),
    path: z
      .string()
      .min(1)
      .default("/mcp")
      .refine(
        (p) => p.startsWith("/") && !/\s/.test(p) && !p.includes("?") && !p.includes("#"),
        "mcp_http.path must start with / and contain no whitespace, query, or fragment",
      ),
    allowed_origins: z.array(AllowedOriginHostname).default([]),
    clients: z.record(Name, McpHttpClient).default({}),
  })
  .strict()
  .superRefine((http, ctx) => {
    if (http.enabled && Object.keys(http.clients).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["clients"],
        message:
          "mcp_http.clients must configure at least one client when mcp_http.enabled is true",
      });
    }
    const tokenEnvs = new Map<string, string>();
    for (const [clientName, client] of Object.entries(http.clients)) {
      const prev = tokenEnvs.get(client.token_env);
      if (prev) {
        ctx.addIssue({
          code: "custom",
          path: ["clients", clientName, "token_env"],
          message: `token_env "${client.token_env}" is already used by client "${prev}"; each client must have its own bearer token`,
        });
      } else {
        tokenEnvs.set(client.token_env, clientName);
      }
    }
  });
export type McpHttpConfig = z.infer<typeof McpHttp>;

export const ACTION_KINDS = ["slack", "github", "linear", "jira"] as const;
export const ActionKind = z.enum(ACTION_KINDS);
export type ActionKind = z.infer<typeof ActionKind>;

export const RELAY_ACTION_MODES = ["disabled", "draft_only", "scoped_write"] as const;
export const RelayActionMode = z.enum(RELAY_ACTION_MODES);
export type RelayActionMode = z.infer<typeof RelayActionMode>;

const RelayActions = z
  .object({
    mode: RelayActionMode.default("disabled"),
    allow_kinds: z.array(ActionKind).min(1).optional(),
    allow_mark_read: z.boolean().default(true),
    reply_ttl: Duration.prefault("7d"),
  })
  .strict()
  .superRefine((actions, ctx) => {
    if (!actions.allow_kinds) return;
    const seen = new Set<string>();
    actions.allow_kinds.forEach((kind, i) => {
      if (seen.has(kind)) {
        ctx.addIssue({
          code: "custom",
          path: ["allow_kinds", i],
          message: `duplicate action kind "${kind}"`,
        });
      }
      seen.add(kind);
    });
  });
export type RelayActions = z.infer<typeof RelayActions>;

export const EGRESS_MODES = ["allow", "scrub_local", "metadata_only", "block"] as const;
export const EgressMode = z.enum(EGRESS_MODES);
export type EgressMode = z.infer<typeof EgressMode>;

const RelayEgressCustomPattern = z.union([
  Regex.transform((pattern) => ({ pattern, placeholder: "[REDACTED_CUSTOM]" })),
  z
    .object({
      name: z.string().min(1).optional(),
      pattern: Regex,
      placeholder: z.string().min(1).optional(),
    })
    .strict()
    .transform((p) => ({
      pattern: p.pattern,
      placeholder:
        p.placeholder ??
        (p.name
          ? `[REDACTED_${p.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}]`
          : "[REDACTED_CUSTOM]"),
    })),
]);
export type RelayEgressCustomPattern = z.infer<typeof RelayEgressCustomPattern>;

/**
 * Ordered first-match egress rule. Every specified matcher field (`sources`, `channels`,
 * `mcp_tools`) must match for the rule to apply.
 */
const RelayEgressRule = z
  .object({
    sources: z.array(z.string().min(1)).min(1).optional(),
    channels: Channels.optional(),
    mcp_tools: z.array(z.string().min(1)).min(1).optional(),
    mode: EgressMode,
  })
  .strict()
  .refine((r) => r.sources !== undefined || r.channels !== undefined || r.mcp_tools !== undefined, {
    message: "set at least one matcher (sources, channels, or mcp_tools) in egress rule",
  });
export type RelayEgressRule = z.infer<typeof RelayEgressRule>;

const RelayEgress = z
  .object({
    default_mode: EgressMode.optional(),
    rules: z.array(RelayEgressRule).default([]),
    custom_patterns: z.array(RelayEgressCustomPattern).default([]),
  })
  .strict();

export type RelayEgress = {
  default_mode: EgressMode;
  rules: RelayEgressRule[];
  custom_patterns: RelayEgressCustomPattern[];
};

export const NODE_EGRESS_MODES = ["standard", "strict"] as const;
export const NodeEgressMode = z.enum(NODE_EGRESS_MODES);
export type NodeEgressMode = z.infer<typeof NodeEgressMode>;

const Node = z
  .object({
    id: z.string().min(1).optional(),
    egress_mode: NodeEgressMode.default("standard"),
    egress: RelayEgress.optional(),
  })
  .strict()
  .transform((node) => {
    const egress: RelayEgress | undefined = node.egress
      ? {
          default_mode:
            node.egress.default_mode ?? (node.egress_mode === "strict" ? "scrub_local" : "allow"),
          rules: node.egress.rules,
          custom_patterns: node.egress.custom_patterns,
        }
      : node.egress_mode === "strict"
        ? { default_mode: "scrub_local", rules: [], custom_patterns: [] }
        : undefined;
    return {
      ...(node.id !== undefined ? { id: node.id } : {}),
      egress_mode: node.egress_mode,
      ...(egress !== undefined ? { egress } : {}),
    };
  });
export type NodeConfig = z.infer<typeof Node>;

/** Resolves the effective egress policy for a node (`strict` defaults to `scrub_local`). */
export function effectiveEgress(node?: NodeConfig): RelayEgress | undefined {
  return node?.egress;
}

export const UPSTREAM_MODES = ["standalone", "push", "pull"] as const;
export const UpstreamMode = z.enum(UPSTREAM_MODES);
export type UpstreamMode = z.infer<typeof UpstreamMode>;

export const UPSTREAM_TRANSPORTS = ["https", "ssh_pq"] as const;
export const UpstreamTransport = z.enum(UPSTREAM_TRANSPORTS);
export type UpstreamTransport = z.infer<typeof UpstreamTransport>;

const Upstream = z
  .object({
    mode: UpstreamMode.default("standalone"),
    inbox_url: z
      .url()
      .refine((u) => /^https?:\/\//i.test(u), "upstream.inbox_url must use http:// or https://")
      .optional(),
    url: z
      .url()
      .refine((u) => /^https?:\/\//i.test(u), "upstream.url must use http:// or https://")
      .optional(),
    transport: UpstreamTransport.default("https"),
    token_env: EnvVarName.default("WATCH_RELAY_TOKEN"),
    timeout: Duration.prefault("8s"),
    passthrough_priority: Priority.default("emergency"),
    passthrough_after: Duration.optional(),
    passthrough_tell: z.boolean().optional(),
    spool_max_events: z.number().int().positive().default(5000),
    min_priority: Priority.default("low"),
    triage_mode: z.enum(["full", "deterministic_only"]).default("full"),
    actions: RelayActions.optional(),
  })
  .strict()
  .superRefine((upstream, ctx) => {
    if (upstream.mode === "push" && !upstream.inbox_url && !upstream.url) {
      ctx.addIssue({
        code: "custom",
        path: ["inbox_url"],
        message: "upstream.inbox_url (or upstream.url) is required when upstream.mode is push",
      });
    }
  });
export type UpstreamConfig = z.infer<typeof Upstream>;

const StandaloneTriageLlm = z
  .object({
    agent: z.enum(["claude", "pi", "command"]).default("claude"),
    args: z.array(z.string()).default([]),
    fast_args: z.array(z.string()).optional(),
    command: Argv.optional(),
    timeout: Duration.prefault("3m"),
  })
  .strict()
  .refine((l) => l.agent !== "command" || l.command, {
    message:
      "standalone_triage.llm.command is required when standalone_triage.llm.agent is command",
  });

const StandaloneTriageNotify = z
  .object({
    min_priority: Priority.default("normal"),
    after_hours_min_priority: Priority.default("high"),
    args: z.partialRecord(Priority, z.array(z.string())).default({}),
  })
  .strict();

const StandaloneTriage = z
  .object({
    enabled: z.boolean().optional(),
    max_age: Duration.prefault("24h"),
    max_text: z.number().int().positive().default(800),
    max_signals: z.number().int().positive().default(100),
    max_signals_per_channel: z.number().int().positive().default(25),
    llm: StandaloneTriageLlm.prefault({}),
    categories: z.record(Name, z.string().min(1)).default({}),
    // Outside these local hours only notify.after_hours_min_priority notifies; the rest is held
    // for the first run back in work hours. Omit to treat every hour as work hours.
    work_hours: z
      .object({
        days: z.array(z.enum(DAYS)).min(1),
        start: z.number().int().min(0).max(23),
        end: z.number().int().min(1).max(24),
        // Vacation and holidays: these days are treated like weekend days.
        off: z.array(DayOff).optional(),
      })
      .strict()
      .refine((w) => w.start < w.end, { message: "start must be before end" })
      .optional(),
    notify: StandaloneTriageNotify.prefault({}),
    // Email → minimum priority for messages from that person, in any source
    vips: floors(z.email(), (k) => k.toLowerCase()),
    // A clone drops a shared action by setting it to null.
    actions: z
      .record(Name, Action.nullable())
      .default({})
      .transform((r) =>
        Object.fromEntries(Object.entries(r).filter((e): e is [string, Action] => e[1] !== null)),
      ),
    // Pre-LLM deterministic triggers; a clone drops a shared trigger by setting it to null.
    triggers: z
      .record(Name, Trigger.nullable())
      .default({})
      .transform((r) =>
        Object.fromEntries(Object.entries(r).filter((e): e is [string, Trigger] => e[1] !== null)),
      ),
    research: Research.optional(),
    followups: z
      .object({
        // kind/name of sources that open follow-ups; see src/triage/followups.ts
        sources: z.array(z.string()).min(1).optional(),
        // Mirrors loud follow-ups to a todo app; see scripts/reminders for the protocol
        todo: Argv.optional(),
        timeout: Duration.prefault("30s"),
        // Work hours before the first reminder (at most 1h for high asks), then between reminders
        first: Duration.prefault("4h"),
        again: Duration.prefault("12h"),
        // Reminders per follow-up before it expires; 0 leaves reminding to the digest or todo app
        reminders: z.number().int().min(0).prefault(2),
        // Cron, local time: one "Still open" notification listing every waiting follow-up, at the
        // first work-hours run after each occurrence, or false. With a digest, follow-ups stay open
        // until handled or 7d.
        digest: z.union([Cron, z.literal(false)]).prefault("0 9 * * 1-5"),
      })
      .strict()
      .prefault({}),
    // Morning summary of the previous work day's PRs and issue status changes
    standup: z
      .object({
        // kind/name of github, linear, and jira sources to report; default all of them
        sources: z.array(z.string()).min(1).optional(),
        include: z
          .array(z.enum(STANDUP_ACTIVITY))
          .min(1)
          .default([...STANDUP_ACTIVITY]),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type StandaloneTriageConfig = z.infer<typeof StandaloneTriage>;

export const Config = z
  .object({
    schema_version: z.literal(2),
    node: Node.prefault({}),
    upstream: Upstream.prefault({}),
    collectors: CollectorsSchema,
    host_tools: HostToolsSchema,
    mcp_proxies: McpProxies,
    mcp_http: McpHttp.optional(),
    standalone_triage: StandaloneTriage.prefault({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const presence = cfg.host_tools.presence as
      { enabled?: boolean; inbox_url?: string } | undefined;
    if (presence?.enabled && !presence.inbox_url && !cfg.upstream.inbox_url && !cfg.upstream.url) {
      ctx.addIssue({
        code: "custom",
        path: ["host_tools", "presence", "inbox_url"],
        message:
          "host_tools.presence.inbox_url (or upstream.inbox_url) is required when host_tools.presence.enabled is true",
      });
    }
    const herdr = cfg.host_tools.herdr as
      { forward?: { enabled?: boolean; inbox_url?: string } } | undefined;
    if (herdr?.forward?.enabled && !herdr.forward.inbox_url && !cfg.upstream.inbox_url) {
      ctx.addIssue({
        code: "custom",
        path: ["host_tools", "herdr", "forward", "inbox_url"],
        message:
          "host_tools.herdr.forward.inbox_url (or upstream.inbox_url) is required when Herdr forwarding is enabled",
      });
    }
    const httpTokenEnvs = new Set(
      Object.values(cfg.mcp_http?.clients ?? {}).map((c) => c.token_env),
    );
    for (const [proxyName, proxy] of Object.entries(cfg.mcp_proxies)) {
      proxy.env_passthrough.forEach((name, i) => {
        if (name === cfg.upstream.token_env || httpTokenEnvs.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["mcp_proxies", proxyName, "env_passthrough", i],
            message: `${name} is a relay token env var and cannot be passed to proxied MCP children`,
          });
        }
      });
    }
  });
export type Config = z.infer<typeof Config>;

/** Every configured collector keyed as kind/name, e.g. slack/acme. */
export const sourceEntries = (cfg: Config) =>
  Object.entries(cfg.collectors).flatMap(([kind, instances]) =>
    Object.entries(instances).map(([name, source]) => [`${kind}/${name}`, source] as const),
  );

export const sourceIds = (cfg: Config): string[] => sourceEntries(cfg).map(([id]) => id);

/** Whether a source runs now: unscheduled, never collected, or its schedule fired since `last`. */
export function due(schedule: string | undefined, last: number | undefined, now: number): boolean {
  if (!schedule || last === undefined) return true;
  const next = Bun.cron.parse(schedule, last);
  return next !== null && next.getTime() <= now;
}

const localDate = (at: Date) =>
  `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** Whether `at` falls on a work day: one of work_hours.days and not off. */
export function workDay(
  work: NonNullable<StandaloneTriageConfig["work_hours"]>,
  at: Date,
): boolean {
  const date = localDate(at);
  return (
    work.days.includes(DAYS[at.getDay()]!) &&
    !work.off?.some(([from, to]) => date >= from && date <= to)
  );
}

export function inWorkHours(work: StandaloneTriageConfig["work_hours"], at: Date): boolean {
  if (!work) return true;
  const hour = at.getHours();
  return workDay(work, at) && hour >= work.start && hour < work.end;
}

const STEP_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const MAX_WORK_SEARCH_DAYS = 365;

/** The time `ms` of work hours after `from`; the clock stops outside them. */
export function afterWork(
  work: StandaloneTriageConfig["work_hours"],
  from: number,
  ms: number,
): number {
  if (!work) return from + ms;
  const limit = from + MAX_WORK_SEARCH_DAYS * DAY_MS;
  let at = from;
  for (let left = ms; left > 0; at += STEP_MS) {
    if (at >= limit)
      throw new Error(
        `work_hours: no work hours found within ${MAX_WORK_SEARCH_DAYS} days; check work_hours.off`,
      );
    if (inWorkHours(work, new Date(at))) left -= STEP_MS;
  }
  return at;
}

/** The start of the next work day after `from`'s, or the next midnight without work hours. */
export function nextWorkStart(work: StandaloneTriageConfig["work_hours"], from: number): number {
  const at = new Date(from);
  at.setHours(work?.start ?? 0, 0, 0, 0);
  for (let days = 0; days < MAX_WORK_SEARCH_DAYS; days++) {
    at.setDate(at.getDate() + 1);
    if (!work || workDay(work, at)) return at.getTime();
  }
  throw new Error(
    `work_hours: no work day found within ${MAX_WORK_SEARCH_DAYS} days; check work_hours.off`,
  );
}

export const CONFIG_FILES = ["relay.yaml", "relay.local.yaml"] as const;
export const LEGACY_CONFIG_FILES = ["triage.yaml", "triage.local.yaml"] as const;
export const V1_MIGRATION_DOC = 'README.md ("Migrating from Config v1 to v2")';

const V1_ONLY_KEYS = [
  "version",
  "sources",
  "relay",
  "llm",
  "categories",
  "work_hours",
  "notify",
  "vips",
  "actions",
  "triggers",
  "research",
  "followups",
  "standup",
  "max_age",
  "max_text",
  "max_signals",
  "max_signals_per_channel",
] as const;

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Objects merge by key; arrays and scalars from `over` replace `base`. */
export function merge(base: unknown, over: unknown): unknown {
  if (!isPlain(base) || !isPlain(over)) return over === undefined ? base : over;
  const out: Plain = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

function v1MigrationError(reason: string): Error {
  return new Error(
    `Unsupported v1 configuration (${reason}). Config v1 is no longer supported; migrate to schema_version: 2 (relay.yaml / relay.local.yaml) using the v1-to-v2 key mapping in ${V1_MIGRATION_DOC} and validate with \`task doctor\`.`,
  );
}

function assertNotV1Raw(raw: unknown): void {
  if (!isPlain(raw)) return;
  if (raw.version === 1) throw v1MigrationError("found version: 1");
  if (raw.schema_version === 1) throw v1MigrationError("found schema_version: 1");
  const legacyKeys = V1_ONLY_KEYS.filter((k) => k in raw);
  if (legacyKeys.length > 0) {
    throw v1MigrationError(`found v1 top-level key(s): ${legacyKeys.join(", ")}`);
  }
}

/** Validates an in-memory raw config object as Config v2, failing closed on v1 YAML. */
export function parseConfig(raw: unknown, label = CONFIG_FILES.join(" + ")): Config {
  assertNotV1Raw(raw);
  const parsed = Config.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`,
    );
    throw new Error(`invalid config (${label}):\n${issues.join("\n")}`);
  }
  return parsed.data;
}

export function loadConfig(root: string, opts?: { localRoot?: string }): Config {
  const localRoot = opts?.localRoot ?? root;
  const sharedPath = join(root, "relay.yaml");
  const localPath = join(localRoot, "relay.local.yaml");
  const presentV2Paths: string[] = [];
  if (existsSync(sharedPath)) presentV2Paths.push(sharedPath);
  if (existsSync(localPath)) presentV2Paths.push(localPath);

  const legacyRoots = localRoot === root ? [root] : [root, localRoot];
  const presentLegacy = [
    ...new Set(
      legacyRoots.flatMap((dir) =>
        LEGACY_CONFIG_FILES.filter((name) => existsSync(join(dir, name))),
      ),
    ),
  ];

  if (presentV2Paths.length === 0 && presentLegacy.length > 0) {
    throw v1MigrationError(`found legacy file(s): ${presentLegacy.join(", ")}`);
  }
  if (existsSync(join(localRoot, "triage.local.yaml")) && !existsSync(localPath)) {
    throw v1MigrationError("found unmigrated triage.local.yaml without relay.local.yaml");
  }

  let raw: unknown = {};
  for (const path of presentV2Paths) {
    raw = merge(raw, Bun.YAML.parse(readFileSync(path, "utf8")) ?? {});
  }

  const data = parseConfig(raw, CONFIG_FILES.join(" + "));
  const st = data.standalone_triage;
  const ids = sourceIds(data);

  const filters: readonly (readonly [string, { categories?: string[]; sources?: string[] }])[] = [
    ...Object.entries(st.actions).map(
      ([n, a]) => [`standalone_triage.actions.${n}`, a.when] as const,
    ),
    ...Object.entries(st.triggers).map(
      ([n, t]) => [`standalone_triage.triggers.${n}`, t.when] as const,
    ),
    ...Object.entries(st.research?.profiles ?? {}).map(
      ([n, p]) => [`standalone_triage.research.profiles.${n}`, p.when] as const,
    ),
  ];
  for (const [at, when] of filters) {
    for (const c of when.categories ?? []) {
      if (!(c in st.categories)) throw new Error(`${at}: unknown category ${c}`);
    }
    for (const s of when.sources ?? []) {
      if (!ids.includes(s))
        throw new Error(`${at}: unknown source ${s}; use kind/name, e.g. slack/acme`);
    }
  }
  // The research agent can read everything in a repo, so none may be or hold watch (its
  // secrets), the home directory (its configs), or the temp directory (the MCP config).
  const holds = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`);
  const both = (p: string) => [resolve(p), existsSync(p) ? realpathSync(p) : resolve(p)];
  const watch = localRoot === root ? both(root) : [...both(root), ...both(localRoot)];
  const guarded = [...watch, ...both(homedir()), ...both(tmpdir())];
  for (const repo of st.research?.repos ?? []) {
    const dirs = both(expand(repo));
    if (dirs.some((d) => guarded.some((g) => holds(d, g)) || watch.some((w) => holds(w, d))))
      throw new Error(
        `standalone_triage.research.repos: ${repo} is or holds watch, the home directory, or the temp directory`,
      );
  }
  for (const s of st.followups.sources ?? []) {
    const kind = s.split("/")[0] as (typeof FOLLOWUP_KINDS)[number];
    if (!FOLLOWUP_KINDS.includes(kind) || !ids.includes(s))
      throw new Error(
        `standalone_triage.followups.sources: unknown source ${s}; use a slack, github, linear, jira, or mail kind/name`,
      );
  }
  for (const s of st.standup.sources ?? []) {
    const kind = s.split("/")[0] as (typeof STANDUP_KINDS)[number];
    if (!STANDUP_KINDS.includes(kind) || !ids.includes(s))
      throw new Error(
        `standalone_triage.standup.sources: unknown source ${s}; use a github, linear, or jira kind/name`,
      );
  }
  return data;
}
