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
const floors = (keys: z.ZodString | z.ZodEmail, key: (k: string) => string) =>
  z
    .record(keys, Floor)
    .default({})
    .transform((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [key(k), v])));

/** A 5-field cron expression or nickname, in local time. */
const Cron = z.string().refine(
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
const Schedule = z.union([Cron, z.literal(false)]).transform((s) => (s === false ? undefined : s));

/** Fields every source accepts. */
const Common = {
  // Trusted guidance for triaging this source's signals, e.g. what to look for or skip
  instructions: z.string().min(1).optional(),
  // Collect at the first run after each occurrence instead of every run
  schedule: Schedule.optional(),
};

const Name = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "use lowercase letters, digits, - or _");
const Argv = z.array(z.string().min(1)).min(1);
const Regex = z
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
const Channels = z
  .array(
    z
      .string()
      .min(1)
      .transform((c) => c.replace(/^#/, "")),
  )
  .min(1);

/** A configured path with `~` for the home directory, made absolute. */
export const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

const SlackSource = z
  .object({
    url: z.url().optional(), // workspace URL, e.g. https://acme.slack.com; enables message links
    channel_types: z.enum(["all", "dm", "group_dm", "partner", "internal"]).default("all"),
    mentions_only: z.boolean().default(false),
    thread_mentions: z.boolean().default(true), // also collect thread replies that mention me or are in my threads
    max_channels: z.number().int().positive().default(30),
    max_messages_per_channel: z.number().int().positive().default(10),
    exclude_channels: z
      .array(
        z
          .string()
          .transform((c) => c.replace(/^#/, ""))
          .pipe(z.string().min(1)),
      )
      .default([]),
    // Channel name (with or without #) → minimum priority for its messages
    priority_channels: floors(z.string().min(1), (k) => k.replace(/^#/, "")),
    // Track Slack "Later" (saved) messages as explicit follow-ups (requires xoxc/xoxd tokens)
    saved: z.boolean().default(false),
    ...Common,
  })
  .strict();
export type SlackSource = z.infer<typeof SlackSource>;

const GithubSource = z
  .object({
    repos: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, "use owner/repo")).min(1),
    author: z.string().min(1).default("@me"),
    events: z
      .array(z.enum(["merged", "ready", "review", "ci_failed", "feedback"]))
      .min(1)
      .default(["merged"]),
    ...Common,
  })
  .strict();
export type GithubSource = z.infer<typeof GithubSource>;

const LinearSource = z.object(Common).strict();

const JiraSource = z
  .object({
    url: z.url(), // Jira Cloud site, e.g. https://acme.atlassian.net
    ...Common,
  })
  .strict();
export type JiraSource = z.infer<typeof JiraSource>;

// Better Stack Uptime/Incidents; filter by team names/IDs and/or app/monitor names, URLs, IDs, or metadata.
const BetterstackSource = z
  .object({
    teams: z.array(z.string().min(1)).min(1).optional(),
    apps: z.array(z.string().min(1)).min(1).optional(),
    include_resolved: z.boolean().default(false),
    ...Common,
  })
  .strict();
export type BetterstackSource = z.infer<typeof BetterstackSource>;

// Rootly incidents; filter by team, service (app), and/or environment names, slugs, or IDs.
const RootlySource = z
  .object({
    teams: z.array(z.string().min(1)).min(1).optional(),
    services: z.array(z.string().min(1)).min(1).optional(),
    environments: z.array(z.string().min(1)).min(1).optional(),
    include_resolved: z.boolean().default(false),
    ...Common,
  })
  .strict();
export type RootlySource = z.infer<typeof RootlySource>;

const Point = { lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) };

// National Weather Service alerts at a point (US only)
const WeatherSource = z.object({ ...Point, ...Common }).strict();
export type WeatherSource = z.infer<typeof WeatherSource>;

const HackernewsSource = z
  .object({ min_points: z.number().int().positive().default(1000), ...Common })
  .strict();
export type HackernewsSource = z.infer<typeof HackernewsSource>;

const FeedSource = z.object({ url: z.url(), ...Common }).strict(); // RSS or Atom
export type FeedSource = z.infer<typeof FeedSource>;

// Per-clone local command returning a JSON array of signals on stdout
const CommandSource = z
  .object({
    command: z.union([z.string().min(1), Argv]),
    timeout: Duration.prefault("30s"),
    cwd: z.string().min(1).transform(expand).optional(),
    ...Common,
  })
  .strict();
export type CommandSource = z.infer<typeof CommandSource>;

// Email in a mailbox. `apple` reads Mail.app's inboxes locally; `outlook` reads the inbox
// rendered in a Chrome already signed in to Outlook on the web, over its DevTools protocol.
const MailCommon = {
  unread_only: z.boolean().default(true), // only unread mail; bounds how much is read each run
  max_messages: z.number().int().positive().default(30),
  ...Common,
};
const AppleMailSource = z.object({ client: z.literal("apple"), ...MailCommon }).strict();
export type AppleMailSource = z.infer<typeof AppleMailSource>;
const OutlookMailSource = z
  .object({
    client: z.literal("outlook"),
    url: z.url().default("https://outlook.cloud.microsoft/mail/"), // the signed-in tab to read
    cdp: z.url().default("http://127.0.0.1:9222"), // Chrome DevTools endpoint
    ...MailCommon,
  })
  .strict();
export type OutlookMailSource = z.infer<typeof OutlookMailSource>;
const MailSource = z.discriminatedUnion("client", [AppleMailSource, OutlookMailSource]);
export type MailSource = z.infer<typeof MailSource>;

// USPS Informed Delivery Daily Digest emails in Apple Mail.app, with local Vision OCR on inline
// mailpiece scan images and an optional post-triage move to Trash.
const UspsSource = z
  .object({
    mailbox: z.string().min(1).optional(), // default: Mail.app unified inbox
    unread_only: z.boolean().default(false),
    max_messages: z.number().int().positive().default(5),
    ocr: z.boolean().default(true),
    trash: z.boolean().default(false),
    ...Common,
  })
  .strict();
export type UspsSource = z.infer<typeof UspsSource>;

const TrafficSource = z
  .object({
    url: z.url(), // 511 site with the IBI developer API (/api/v2/get/event)
    areas: z.array(z.object({ ...Point, km: z.number().positive().default(10) }).strict()).min(1),
    ...Common,
  })
  .strict();
export type TrafficSource = z.infer<typeof TrafficSource>;

const EarthquakeSource = z
  .object({
    ...Point,
    km: z.number().positive().default(150),
    min_magnitude: z.number().positive().default(4),
    ...Common,
  })
  .strict();
export type EarthquakeSource = z.infer<typeof EarthquakeSource>;

// US AQI 48h forecast from Open-Meteo; defaults to 3x/day (override with schedule or false)
const AirQualitySource = z
  .object({ ...Point, ...Common, schedule: Schedule.prefault("0 6,12,18 * * *") })
  .strict();
export type AirQualitySource = z.infer<typeof AirQualitySource>;

// GitHub Dependabot alerts; defaults to every 2 hours (override with schedule or false)
const DependabotSource = z
  .object({
    owners: z.array(z.string().min(1)).min(1),
    ...Common,
    schedule: Schedule.prefault("0 */2 * * *"),
  })
  .strict();
export type DependabotSource = z.infer<typeof DependabotSource>;

// CISA Known Exploited Vulnerabilities; defaults to 3x/day (override with schedule or false)
const KevSource = z
  .object({
    match: z.array(z.string().min(1)).min(1),
    ...Common,
    schedule: Schedule.prefault("0 8,14,20 * * *"),
  })
  .strict();
export type KevSource = z.infer<typeof KevSource>;

// No separators: a name is also the SLACK_<NAME>_ (LINEAR_, JIRA_) env prefix, which must not
// overlap. Names are unique per kind, so one workspace can share a name across kinds.
const SourceName = z.string().regex(/^[a-z][a-z0-9]{0,31}$/, "use lowercase letters and digits");
const byName = <T extends z.ZodType>(source: T) => z.record(SourceName, source).default({});

export const KINDS = [
  "slack",
  "github",
  "linear",
  "jira",
  "betterstack",
  "rootly",
  "mail",
  "usps",
  "weather",
  "traffic",
  "earthquake",
  "airquality",
  "dependabot",
  "kev",
  "hackernews",
  "feed",
  "command",
] as const;

/** Source kinds that can open follow-ups; see src/followups.ts. */
export const FOLLOWUP_KINDS = ["slack", "github", "linear", "jira", "mail"] as const;

/** Source kinds and activity the morning standup reports; see src/standup.ts. */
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

const EnvVarName = z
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
  "ANTHROPIC_",
  "CLAUDE_CODE_",
] as const;

const BLOCKED_RELAY_ENV_NAMES = new Set(["GITHUB_TOKEN", "GH_TOKEN", "WATCH_RELAY_TOKEN"]);

/** Whether an environment variable name is a watch credential that proxied MCP children must never inherit. */
export function isBlockedRelayEnv(name: string, extraBlocked?: ReadonlySet<string>): boolean {
  if (BLOCKED_RELAY_ENV_NAMES.has(name) || extraBlocked?.has(name)) return true;
  return BLOCKED_RELAY_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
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

const RelayMcp = z
  .object({
    proxies: z.record(Name, RelayMcpProxy).default({}),
  })
  .strict()
  .superRefine((mcp, ctx) => {
    const namespaced = new Map<string, string>();
    for (const [proxyName, proxy] of Object.entries(mcp.proxies)) {
      proxy.allow_tools.forEach((tool, i) => {
        const key = `${proxyName}_${tool}`;
        const prev = namespaced.get(key);
        if (prev) {
          ctx.addIssue({
            code: "custom",
            path: ["proxies", proxyName, "allow_tools", i],
            message: `namespaced tool "${key}" collides with ${prev}`,
          });
        } else {
          namespaced.set(key, `${proxyName}.${tool}`);
        }
      });
    }
  });
export type RelayMcp = z.infer<typeof RelayMcp>;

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
    default_mode: EgressMode.default("allow"),
    rules: z.array(RelayEgressRule).default([]),
    custom_patterns: z.array(RelayEgressCustomPattern).default([]),
  })
  .strict();
export type RelayEgress = z.infer<typeof RelayEgress>;

export const HERDR_AGENT_KINDS = ["pi", "claude", "codex"] as const;
export type HerdrAgentKind = (typeof HERDR_AGENT_KINDS)[number];

/** Opt-in Agent Inbox event forwarding for unfocused local blocked Herdr agents. */
const RelayHerdrForward = z
  .object({
    enabled: z.boolean().default(false),
    inbox_url: z
      .url()
      .refine(
        (u) => /^https?:\/\//i.test(u),
        "relay.herdr.forward.inbox_url must use http:// or https://",
      )
      .optional(),
    token_env: EnvVarName.default("AGENT_INBOX_TOKEN"),
    dwell: Duration.prefault("60s"),
    timeout: Duration.prefault("10s"),
    read_lines: z.number().int().min(1).max(200).default(40),
  })
  .strict();
export type RelayHerdrForward = z.infer<typeof RelayHerdrForward>;

/** Opt-in, fail-closed native local Herdr supervision tools for the host relay MCP server. */
const RelayHerdr = z
  .object({
    enabled: z.boolean().default(false),
    session: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "use letters, digits, ., - or _")
      .default("default"),
    allowed_roots: z.array(z.string().min(1).transform(expand)).default([]),
    allowed_kinds: z
      .array(z.enum(HERDR_AGENT_KINDS))
      .min(1)
      .default([...HERDR_AGENT_KINDS]),
    default_kind: z.enum(HERDR_AGENT_KINDS).default("pi"),
    default_worktree: z.boolean().default(true),
    ignore_focused: z.boolean().default(true),
    allow_mutations: z.boolean().default(false),
    forward: RelayHerdrForward.optional(),
  })
  .strict()
  .superRefine((herdr, ctx) => {
    if (!herdr.allowed_kinds.includes(herdr.default_kind)) {
      ctx.addIssue({
        code: "custom",
        path: ["default_kind"],
        message: "default_kind must be listed in allowed_kinds",
      });
    }
    if (herdr.forward?.enabled && !herdr.forward.inbox_url) {
      ctx.addIssue({
        code: "custom",
        path: ["forward", "inbox_url"],
        message: "inbox_url is required when relay.herdr.forward.enabled is true",
      });
    }
  });
export type RelayHerdr = z.infer<typeof RelayHerdr>;

const Relay = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(["standalone", "push", "pull"]).optional(),
    url: z
      .url()
      .refine((u) => /^https?:\/\//i.test(u), "relay.url must use http:// or https://")
      .optional(),
    inbox_url: z
      .url()
      .refine((u) => /^https?:\/\//i.test(u), "relay.inbox_url must use http:// or https://")
      .optional(),
    token_env: EnvVarName.default("WATCH_RELAY_TOKEN"),
    host: z.string().min(1).optional(),
    timeout: Duration.prefault("8s"),
    passthrough_priority: Priority.default("emergency"),
    passthrough_after: Duration.optional(),
    passthrough_tell: z.boolean().optional(),
    spool_max_events: z.number().int().positive().optional(),
    standalone_triage: z.boolean().optional(),
    min_priority: Priority.default("low"),
    triage_mode: z.enum(["full", "deterministic_only"]).default("full"),
    mcp: RelayMcp.optional(),
    actions: RelayActions.optional(),
    egress: RelayEgress.optional(),
    herdr: RelayHerdr.optional(),
  })
  .strict()
  .superRefine((relay, ctx) => {
    if (relay.mode === "push" && !relay.inbox_url && !relay.url) {
      ctx.addIssue({
        code: "custom",
        path: ["inbox_url"],
        message: "relay.inbox_url (or relay.url) is required when relay.mode is push",
      });
    }
    for (const [proxyName, proxy] of Object.entries(relay.mcp?.proxies ?? {})) {
      proxy.env_passthrough.forEach((name, i) => {
        if (name === relay.token_env) {
          ctx.addIssue({
            code: "custom",
            path: ["mcp", "proxies", proxyName, "env_passthrough", i],
            message: `${name} matches relay.token_env and cannot be passed to proxied MCP children`,
          });
        }
      });
    }
  });
export type Relay = z.infer<typeof Relay>;

export const Config = z
  .object({
    version: z.literal(1),
    max_age: Duration.prefault("24h"),
    max_text: z.number().int().positive().default(800),
    max_signals: z.number().int().positive().default(100),
    max_signals_per_channel: z.number().int().positive().default(25),
    llm: z
      .object({
        agent: z.enum(["claude", "pi", "command"]).default("claude"),
        args: z.array(z.string()).default([]),
        fast_args: z.array(z.string()).optional(),
        command: Argv.optional(),
        timeout: Duration.prefault("3m"),
      })
      .strict()
      .refine((l) => l.agent !== "command" || l.command, {
        message: "llm.command is required when llm.agent is command",
      }),
    categories: z.record(Name, z.string().min(1)),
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
    notify: z
      .object({
        min_priority: Priority.default("normal"),
        after_hours_min_priority: Priority.default("high"),
        args: z.partialRecord(Priority, z.array(z.string())).default({}),
      })
      .strict(),
    sources: z
      .object({
        slack: byName(SlackSource),
        github: byName(GithubSource),
        linear: byName(LinearSource),
        jira: byName(JiraSource),
        betterstack: byName(BetterstackSource),
        rootly: byName(RootlySource),
        mail: byName(MailSource),
        usps: byName(UspsSource),
        weather: byName(WeatherSource),
        traffic: byName(TrafficSource),
        earthquake: byName(EarthquakeSource),
        airquality: byName(AirQualitySource),
        dependabot: byName(DependabotSource),
        kev: byName(KevSource),
        hackernews: byName(HackernewsSource),
        feed: byName(FeedSource),
        command: byName(CommandSource),
      })
      .strict()
      .prefault({}),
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
        // kind/name of sources that open follow-ups; default every trackable source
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
    // Optional upstream agent relay config (LAN push & suppression defaults; secrets stay in env).
    relay: Relay.optional(),
  })
  .strict();
export type Config = z.infer<typeof Config>;

/** Every configured source keyed as kind/name, e.g. slack/acme. */
export const sourceEntries = (cfg: Config) =>
  KINDS.flatMap((kind) =>
    Object.entries(cfg.sources[kind]).map(([name, source]) => [`${kind}/${name}`, source] as const),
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
export function workDay(work: NonNullable<Config["work_hours"]>, at: Date): boolean {
  const date = localDate(at);
  return (
    work.days.includes(DAYS[at.getDay()]!) &&
    !work.off?.some(([from, to]) => date >= from && date <= to)
  );
}

export function inWorkHours(work: Config["work_hours"], at: Date): boolean {
  if (!work) return true;
  const hour = at.getHours();
  return workDay(work, at) && hour >= work.start && hour < work.end;
}

const STEP_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const MAX_WORK_SEARCH_DAYS = 365;

/** The time `ms` of work hours after `from`; the clock stops outside them. */
export function afterWork(work: Config["work_hours"], from: number, ms: number): number {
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
export function nextWorkStart(work: Config["work_hours"], from: number): number {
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

export const CONFIG_FILES = ["triage.yaml", "triage.local.yaml"];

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

export function loadConfig(root: string): Config {
  let raw: unknown = {};
  for (const name of CONFIG_FILES) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    raw = merge(raw, Bun.YAML.parse(readFileSync(path, "utf8")) ?? {});
  }
  // Sources used to be keyed by name with a kind field.
  const sources = isPlain(raw) && isPlain(raw.sources) ? raw.sources : {};
  const flat = Object.entries(sources).filter(([, s]) => isPlain(s) && "kind" in s);
  if (flat.length) {
    const moves = flat.map(([n, s]) => `sources.${n} → sources.${(s as Plain).kind}.${n}`);
    throw new Error(`group sources by kind and drop kind: ${moves.join(", ")}`);
  }
  const parsed = Config.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`,
    );
    throw new Error(`invalid config (${CONFIG_FILES.join(" + ")}):\n${issues.join("\n")}`);
  }
  const filters: readonly (readonly [string, { categories?: string[]; sources?: string[] }])[] = [
    ...Object.entries(parsed.data.actions).map(([n, a]) => [`actions.${n}`, a.when] as const),
    ...Object.entries(parsed.data.triggers).map(([n, t]) => [`triggers.${n}`, t.when] as const),
    ...Object.entries(parsed.data.research?.profiles ?? {}).map(
      ([n, p]) => [`research.profiles.${n}`, p.when] as const,
    ),
  ];
  for (const [at, when] of filters) {
    for (const c of when.categories ?? []) {
      if (!(c in parsed.data.categories)) throw new Error(`${at}: unknown category ${c}`);
    }
    for (const s of when.sources ?? []) {
      if (!sourceIds(parsed.data).includes(s))
        throw new Error(`${at}: unknown source ${s}; use kind/name, e.g. slack/acme`);
    }
  }
  // The research agent can read everything in a repo, so none may be or hold watch (its
  // secrets), the home directory (its configs), or the temp directory (the MCP config).
  const holds = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`);
  const both = (p: string) => [resolve(p), existsSync(p) ? realpathSync(p) : resolve(p)];
  const watch = both(root);
  const guarded = [...watch, ...both(homedir()), ...both(tmpdir())];
  for (const repo of parsed.data.research?.repos ?? []) {
    const dirs = both(expand(repo));
    if (dirs.some((d) => guarded.some((g) => holds(d, g)) || watch.some((w) => holds(w, d))))
      throw new Error(
        `research.repos: ${repo} is or holds watch, the home directory, or the temp directory`,
      );
  }
  for (const s of parsed.data.followups.sources ?? []) {
    const kind = s.split("/")[0] as (typeof FOLLOWUP_KINDS)[number];
    if (!FOLLOWUP_KINDS.includes(kind) || !sourceIds(parsed.data).includes(s))
      throw new Error(
        `followups.sources: unknown source ${s}; use a slack, github, linear, jira, or mail kind/name`,
      );
  }
  for (const s of parsed.data.standup.sources ?? []) {
    const kind = s.split("/")[0] as (typeof STANDUP_KINDS)[number];
    if (!STANDUP_KINDS.includes(kind) || !sourceIds(parsed.data).includes(s))
      throw new Error(
        `standup.sources: unknown source ${s}; use a github, linear, or jira kind/name`,
      );
  }
  return parsed.data;
}
