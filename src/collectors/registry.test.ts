import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CommonSourceFields, Config, isBlockedRelayEnv } from "../core/config";
import type { Signal } from "../core/types";
import {
  BUILTIN_COLLECTORS,
  type CollectorModule,
  CollectorRegistry,
  collectorRegistry,
  type NormalizedSignal,
  normalizedToSignal,
  scopedCollectorEnv,
  signalToNormalized,
} from "./registry";
import {
  advanceCursors,
  commitCursors,
  dedupeNormalizedSignals,
  readCursors,
  runCollectors,
  scrubNormalizedSignals,
} from "./runner";

const EXPECTED_18_KINDS = [
  "slack",
  "github",
  "linear",
  "jira",
  "betterstack",
  "rootly",
  "mail",
  "imessage",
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

const EXPECTED_SECRET_PREFIXES: Record<string, string | undefined> = {
  slack: "SLACK_",
  github: "GITHUB_",
  linear: "LINEAR_",
  jira: "JIRA_",
  betterstack: "BETTERSTACK_",
  rootly: "ROOTLY_",
  mail: undefined,
  imessage: undefined,
  usps: undefined,
  weather: undefined,
  traffic: "TRAFFIC_",
  earthquake: undefined,
  airquality: undefined,
  dependabot: "GITHUB_",
  kev: undefined,
  hackernews: undefined,
  feed: undefined,
  command: "COMMAND_",
};

const FORBIDDEN_TRUST_KEYS = ["trust", "taint", "trusted", "trustProfile", "trust_profile"];

test("all 18 built-in sources self-register with Zod configSchema, secretEnvPrefix, and schedules", () => {
  expect(BUILTIN_COLLECTORS.length).toBe(18);
  expect(collectorRegistry.kinds()).toEqual([...EXPECTED_18_KINDS]);

  for (const kind of EXPECTED_18_KINDS) {
    const mod = collectorRegistry.require(kind);
    expect(mod.kind).toBe(kind);
    expect(typeof mod.configSchema.safeParse).toBe("function");
    expect(typeof mod.collect).toBe("function");
    expect(mod.secretEnvPrefix).toBe(EXPECTED_SECRET_PREFIXES[kind]);
    if (mod.secretEnvPrefix) {
      expect(isBlockedRelayEnv(`${mod.secretEnvPrefix}ACME_SECRET`)).toBe(true);
    }
  }

  expect(collectorRegistry.require("airquality").defaultSchedule).toBe("0 6,12,18 * * *");
  expect(collectorRegistry.require("dependabot").defaultSchedule).toBe("0 */2 * * *");
  expect(collectorRegistry.require("kev").defaultSchedule).toBe("0 8,14,20 * * *");
  expect(collectorRegistry.require("slack").requiredTools).toEqual(["slack-mcp-server"]);
  expect(collectorRegistry.require("github").requiredTools).toEqual(["gh"]);
  expect(collectorRegistry.require("dependabot").requiredTools).toEqual(["gh"]);

  // Registry rejects duplicate kinds and malformed secretEnvPrefix.
  const isolated = new CollectorRegistry({ syncConfigSchemas: false });
  const stub: CollectorModule<{ ok: boolean }> = {
    kind: "alpha",
    configSchema: z.object({ ok: z.boolean() }),
    secretEnvPrefix: "ALPHA_",
    async collect() {
      return { signals: [] };
    },
  };
  isolated.register(stub);
  expect(() => isolated.register(stub)).toThrow(/already registered/);
  expect(() => isolated.register({ ...stub, kind: "beta", secretEnvPrefix: "bad_prefix" })).toThrow(
    /secretEnvPrefix/,
  );
  expect(() => isolated.register({ ...stub, kind: "BAD-KIND" })).toThrow(/collector kind/);

  // Reordering normalizes out-of-order registrations into canonical order while preserving extras.
  isolated.register({ ...stub, kind: "gamma", secretEnvPrefix: "GAMMA_" });
  isolated.register({ ...stub, kind: "beta", secretEnvPrefix: "BETA_" });
  isolated.reorder(["beta", "alpha"]);
  expect(isolated.kinds()).toEqual(["beta", "alpha", "gamma"]);
});

test("secret isolation: each collector instance receives only safe base vars and its scoped PREFIX_<INSTANCE>_* env", async () => {
  const fullEnv: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    XDG_CONFIG_HOME: "/tmp/home/.config",
    SLACK_ACME_XOXC_TOKEN: "xoxc-acme",
    SLACK_ACME_XOXD_TOKEN: "xoxd-acme",
    SLACK_ACME2_XOXC_TOKEN: "xoxc-acme2",
    SLACK_BETA_XOXC_TOKEN: "xoxc-beta",
    LINEAR_ACME_API_KEY: "lin-acme",
    JIRA_ACME_API_TOKEN: "jira-acme",
    BETTERSTACK_ACME_API_TOKEN: "bs-acme",
    ROOTLY_ACME_API_KEY: "rootly-acme",
    TRAFFIC_HOME_API_KEY: "traffic-home",
    COMMAND_CI_SECRET: "cmd-ci",
    GITHUB_WORK_TOKEN: "ghp-work",
    GITHUB_PERSONAL_TOKEN: "ghp-personal",
    WATCH_RELAY_TOKEN: "relay-secret",
    PUSHOVER_TOKEN: "pushover-secret",
    NOON_EVENT_FILE: "/tmp/noon-event.json",
  };

  // Verify scopedCollectorEnv for every built-in kind.
  const slackAcme = scopedCollectorEnv(collectorRegistry.require("slack"), "acme", fullEnv);
  expect(slackAcme).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    XDG_CONFIG_HOME: "/tmp/home/.config",
    SLACK_ACME_XOXC_TOKEN: "xoxc-acme",
    SLACK_ACME_XOXD_TOKEN: "xoxd-acme",
  });

  const slackBeta = scopedCollectorEnv(collectorRegistry.require("slack"), "beta", fullEnv);
  expect(slackBeta.SLACK_BETA_XOXC_TOKEN).toBe("xoxc-beta");
  expect(slackBeta.SLACK_ACME_XOXC_TOKEN).toBeUndefined();
  expect(slackBeta.SLACK_ACME2_XOXC_TOKEN).toBeUndefined();

  const githubWork = scopedCollectorEnv(collectorRegistry.require("github"), "work", fullEnv);
  expect(githubWork.GITHUB_WORK_TOKEN).toBe("ghp-work");
  expect(githubWork.GITHUB_PERSONAL_TOKEN).toBeUndefined();
  expect(githubWork.SLACK_ACME_XOXC_TOKEN).toBeUndefined();
  expect(githubWork.WATCH_RELAY_TOKEN).toBeUndefined();

  // Prefix-less collectors receive zero secrets.
  for (const noSecretKind of ["weather", "feed", "mail", "usps", "earthquake", "kev"]) {
    const env = scopedCollectorEnv(collectorRegistry.require(noSecretKind), "acme", fullEnv);
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      XDG_CONFIG_HOME: "/tmp/home/.config",
    });
  }

  // Verify runCollectors passes isolated env per instance during concurrent collection.
  const seenEnvs = new Map<string, Record<string, string>>();
  const testReg = new CollectorRegistry({ syncConfigSchemas: false });
  testReg.register({
    kind: "slack",
    configSchema: z.object(CommonSourceFields),
    secretEnvPrefix: "SLACK_",
    async collect(ctx) {
      seenEnvs.set(`slack/${ctx.instance}`, { ...ctx.env });
      return { signals: [] };
    },
  });
  testReg.register({
    kind: "linear",
    configSchema: z.object(CommonSourceFields),
    secretEnvPrefix: "LINEAR_",
    async collect(ctx) {
      seenEnvs.set(`linear/${ctx.instance}`, { ...ctx.env });
      return { signals: [] };
    },
  });
  testReg.register({
    kind: "weather",
    configSchema: z.object(CommonSourceFields),
    async collect(ctx) {
      seenEnvs.set(`weather/${ctx.instance}`, { ...ctx.env });
      return { signals: [] };
    },
  });

  const cfg = Config.parse({
    schema_version: 2,
    collectors: {
      slack: { acme: {}, beta: {} },
      linear: { acme: {} },
      weather: { home: { lat: 37, lon: -122 } },
    },
  });

  await runCollectors({
    registry: testReg,
    cfg,
    env: fullEnv,
    stateDir: tmpdir(),
    cursors: {},
    minTs: "0",
    since: "2026-06-08T00:00:00.000Z",
  });

  expect(seenEnvs.get("slack/acme")?.SLACK_ACME_XOXC_TOKEN).toBe("xoxc-acme");
  expect(seenEnvs.get("slack/acme")?.SLACK_BETA_XOXC_TOKEN).toBeUndefined();
  expect(seenEnvs.get("slack/acme")?.LINEAR_ACME_API_KEY).toBeUndefined();
  expect(seenEnvs.get("slack/acme")?.WATCH_RELAY_TOKEN).toBeUndefined();

  expect(seenEnvs.get("slack/beta")?.SLACK_BETA_XOXC_TOKEN).toBe("xoxc-beta");
  expect(seenEnvs.get("slack/beta")?.SLACK_ACME_XOXC_TOKEN).toBeUndefined();

  expect(seenEnvs.get("linear/acme")?.LINEAR_ACME_API_KEY).toBe("lin-acme");
  expect(seenEnvs.get("linear/acme")?.SLACK_ACME_XOXC_TOKEN).toBeUndefined();

  expect(seenEnvs.get("weather/home")).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    XDG_CONFIG_HOME: "/tmp/home/.config",
  });
});

test("NormalizedSignal carries deterministic tags, lossless triage metadata, and no trust or taint field", () => {
  const samples: Signal[] = [
    {
      key: "acme:acme/api#42:ready",
      source: "acme",
      kind: "github",
      channel: "acme/api",
      stream: "acme/api#42:ready",
      ts: "1780910000.000",
      time: "2026-06-08T10:00:00.000Z",
      author: "sam",
      text: "Ready to merge: Add collector registry — https://github.com/acme/api/pull/42",
      url: "https://github.com/acme/api/pull/42",
    },
    {
      key: "acme:D1:1780910001.000100",
      source: "acme",
      kind: "slack",
      channel: "@sam",
      ts: "1780910001.000100",
      time: "2026-06-08T10:00:01.000Z",
      author: "Sam",
      email: "sam@acme.example",
      authorTitle: "Staff Engineer",
      text: "Can you review?",
      thread: "1780910000.000001",
      to: "dm",
    },
    {
      key: "home:wx-1",
      source: "home",
      kind: "weather",
      channel: "NWS",
      ts: "1780910002.000",
      time: "2026-06-08T10:00:02.000Z",
      author: "NWS",
      text: "Extreme immediate — Tornado Warning for County\nTake shelter now.",
    },
  ];

  const normalized = samples.map(signalToNormalized);

  expect(normalized[0]!.tags).toEqual(["github", "pr_ci_passed", "pr_ready"]);
  expect(normalized[1]!.tags).toEqual(["direct_message", "slack", "thread_reply"]);
  expect(normalized[2]!.tags).toEqual(["weather", "weather_emergency"]);
  expect(normalized[2]!.urgencyHint).toBe("emergency");

  // Deterministic across repeated conversions and zero trust/taint claims.
  for (let i = 0; i < samples.length; i++) {
    const n = normalized[i]!;
    expect(signalToNormalized(samples[i]!)).toEqual(n);
    for (const forbidden of FORBIDDEN_TRUST_KEYS) {
      expect(forbidden in n).toBe(false);
      expect(n.metadata && forbidden in n.metadata).toBe(false);
    }
    // Round-trip back to Signal preserves exact microsecond ts and triage fields.
    expect(normalizedToSignal(n)).toEqual(samples[i]!);
  }
});

test("collector runner centralizes prefilter, dedupe, cursor filtering/advancement, and egress scrubbing", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "watch-runner-test-"));
  try {
    const testReg = new CollectorRegistry({ syncConfigSchemas: false });
    testReg.register<{ dropBot?: boolean }>({
      kind: "slack",
      configSchema: z.object({ dropBot: z.boolean().default(false), ...CommonSourceFields }),
      secretEnvPrefix: "SLACK_",
      async collect(ctx) {
        const signals: NormalizedSignal[] = [
          // Duplicate id should be deduplicated by runner.
          {
            id: "s1",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T10:01:00.000Z",
            title: "Patient intake",
            body: "Call jane.doe@clinic.example SSN 123-45-6789",
            author: "jane.doe@clinic.example",
            channel: "eng",
            urgencyHint: "normal",
            tags: ["slack"],
            metadata: { ts: "1780912860.000100" },
          },
          {
            id: "s1",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T10:01:00.000Z",
            title: "Duplicate s1",
            body: "Should be dropped by dedupe",
            author: "dup",
            channel: "eng",
            tags: ["slack"],
            metadata: { ts: "1780912860.000100" },
          },
          // Older than cursor -> filtered by unseen.
          {
            id: "s-old",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T09:00:00.000Z",
            title: "Old",
            body: "Already handled",
            author: "Sam",
            channel: "eng",
            tags: ["slack"],
            metadata: { ts: "1780909200.000000" },
          },
          // Blocked by egress rule.
          {
            id: "s-blocked",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T10:02:00.000Z",
            title: "PHI",
            body: "SECRET_PHI_TEXT",
            author: "Dr. Secret",
            channel: "phi-blocked",
            tags: ["slack"],
            metadata: { ts: "1780912920.000000" },
          },
          // Metadata-only by egress rule.
          {
            id: "s-meta",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T10:03:00.000Z",
            title: "Meta",
            body: "RAW_META_BODY",
            author: "Nurse Meta",
            channel: "ops-meta",
            urgencyHint: "high",
            tags: ["slack"],
            metadata: { ts: "1780912980.000000" },
          },
          // Filtered out by collector's prefilter.
          {
            id: "s-bot",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T10:04:00.000Z",
            title: "Bot noise",
            body: "noisy bot",
            author: "bot",
            channel: "eng",
            tags: ["bot", "slack"],
            metadata: { ts: "1780913040.000000", bot: true },
          },
        ];
        return { signals };
      },
      prefilter(signals) {
        return signals.filter((s) => !s.tags?.includes("bot"));
      },
    });

    const cfg = Config.parse({
      schema_version: 2,
      node: {
        egress: {
          default_mode: "scrub_local",
          rules: [
            { channels: ["#phi-blocked"], mode: "block" },
            { channels: ["#ops-meta"], mode: "metadata_only" },
          ],
        },
      },
      collectors: { slack: { acme: {} } },
    });

    const cursorsFile = join(stateDir, "cursors.json");
    const initialCursors = { "slack/acme": { eng: "1780909200.000000" } };

    const res = await runCollectors({
      registry: testReg,
      cfg,
      env: {},
      stateDir,
      cursors: initialCursors,
      minTs: "1780900000",
      since: "2026-06-08T08:00:00.000Z",
    });

    // Prefilter dropped s-bot, dedupe dropped duplicate s1 -> 4 unique collected, 3 unseen.
    expect(res.allNormalized.map((s) => s.id)).toEqual(["s1", "s-old", "s-blocked", "s-meta"]);
    expect(res.unseenNormalized.map((s) => s.id)).toEqual(["s1", "s-meta", "s-blocked"]);

    // Egress scrubbed s1, metadata_only redacted s-meta, and blocked s-blocked.
    expect(res.egressBlocked).toBe(1);
    expect(res.egressMetadataOnly).toBe(1);
    expect(res.egressTotalRedactions).toBeGreaterThan(0);
    expect(res.scrubbedNormalized.map((s) => s.id)).toEqual(["s1", "s-meta"]);

    const scrubbedS1 = res.scrubbedNormalized[0]!;
    expect(scrubbedS1.body).not.toContain("123-45-6789");
    expect(scrubbedS1.body).not.toContain("jane.doe@clinic.example");
    expect(scrubbedS1.author).not.toContain("jane.doe@clinic.example");

    const scrubbedMeta = res.scrubbedNormalized[1]!;
    expect(scrubbedMeta.body).toBe("");
    expect(scrubbedMeta.author).toBeUndefined();
    expect(scrubbedMeta.title).toContain("redacted on host");

    // Cursor commit advances and persists atomically; re-reading sees updated cursor.
    const nextCursors = commitCursors(
      cursorsFile,
      initialCursors,
      res.unseenNormalized,
      "1780900000",
    );
    expect(nextCursors["slack/acme"]?.eng).toBe("1780912860.000100");
    expect(readCursors(cursorsFile)).toEqual(nextCursors);

    // Direct helper checks for dedupe, advanceCursors, and scrubNormalizedSignals.
    expect(dedupeNormalizedSignals([scrubbedS1, scrubbedS1]).length).toBe(1);
    expect(advanceCursors({}, [scrubbedS1], "1780900000")["slack/acme"]?.eng).toBe(
      "1780912860.000100",
    );
    expect(scrubNormalizedSignals([scrubbedS1], undefined).signals).toEqual([scrubbedS1]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("adding a new collector requires only its module and one registry entry", async () => {
  const smokeSchema = z
    .object({
      endpoint: z.url(),
      min_level: z.enum(["info", "warn", "error"]).default("warn"),
      ...CommonSourceFields,
    })
    .strict();

  let receivedEnv: Record<string, string> | undefined;
  const smokeCollector: CollectorModule<z.infer<typeof smokeSchema>> = {
    kind: "smoke",
    configSchema: smokeSchema,
    secretEnvPrefix: "SMOKE_",
    nonCritical: true,
    async collect(ctx) {
      receivedEnv = { ...ctx.env };
      return {
        signals: [
          {
            id: `${ctx.instance}:1`,
            sourceKind: "smoke",
            instance: ctx.instance,
            timestamp: "2026-06-08T12:00:00.000Z",
            title: "Smoke alert",
            body: `endpoint ${ctx.config.endpoint} (${ctx.config.min_level})`,
            channel: "alerts",
            urgencyHint: "normal",
            tags: ["smoke", "synthetic"],
            metadata: { ts: "1780920000.000" },
          },
        ],
      };
    },
    async doctorChecks(ctx) {
      return [
        {
          status: ctx.env.SMOKE_DEMO_API_KEY ? "ok" : "fail",
          name: `smoke/${ctx.instance}`,
          detail: ctx.config.endpoint,
        },
      ];
    },
  };

  collectorRegistry.register(smokeCollector);
  try {
    // Config validates the new collector's schema without touching src/core/config.ts.
    const cfg = Config.parse({
      schema_version: 2,
      collectors: {
        smoke: { demo: { endpoint: "https://smoke.example.test/events" } },
      },
    });
    expect((cfg.collectors.smoke?.demo as z.infer<typeof smokeSchema>).min_level).toBe("warn");

    // Rejects invalid fields via the module's own Zod schema.
    expect(() =>
      Config.parse({
        schema_version: 2,
        collectors: { smoke: { demo: { endpoint: "not-a-url" } } },
      }),
    ).toThrow();

    // Secret prefix is automatically blocked for relay MCP proxies.
    expect(isBlockedRelayEnv("SMOKE_DEMO_API_KEY")).toBe(true);

    // Runner executes the new collector with fail-closed scoped env.
    const env = {
      PATH: "/usr/bin",
      SMOKE_DEMO_API_KEY: "smoke-secret",
      SMOKE_OTHER_API_KEY: "other-secret",
      SLACK_ACME_XOXC_TOKEN: "slack-secret",
    };
    const res = await runCollectors({
      registry: collectorRegistry,
      cfg,
      env,
      stateDir: tmpdir(),
      cursors: {},
      minTs: "1780900000",
      since: "2026-06-08T00:00:00.000Z",
    });

    expect(res.unseenNormalized.length).toBe(1);
    expect(res.unseenNormalized[0]!.tags).toEqual(["smoke", "synthetic"]);
    expect(receivedEnv).toEqual({ PATH: "/usr/bin", SMOKE_DEMO_API_KEY: "smoke-secret" });

    // Doctor checks run with the same scoped env.
    const checks = await smokeCollector.doctorChecks!({
      root: tmpdir(),
      stateDir: tmpdir(),
      instance: "demo",
      config: cfg.collectors.smoke!.demo as z.infer<typeof smokeSchema>,
      env: scopedCollectorEnv(smokeCollector, "demo", env),
    });
    expect(checks).toEqual([
      { status: "ok", name: "smoke/demo", detail: "https://smoke.example.test/events" },
    ]);
  } finally {
    collectorRegistry.unregister("smoke");
  }
});

test("OS permission errors warn without failing the run or holding a failure streak", async () => {
  const testReg = new CollectorRegistry({ syncConfigSchemas: false });
  testReg.register({
    kind: "imessage",
    configSchema: z.object(CommonSourceFields),
    async collect() {
      throw new Error("authorization denied");
    },
  });
  testReg.register({
    kind: "mail",
    configSchema: z.object(CommonSourceFields),
    async collect() {
      throw new Error("mail-apple: Not authorized to send Apple events to Mail. (-1743)");
    },
  });
  testReg.register({
    kind: "slack",
    configSchema: z.object(CommonSourceFields),
    async collect(ctx) {
      return {
        signals: [
          {
            id: "ok-1",
            sourceKind: "slack",
            instance: ctx.instance,
            timestamp: "2026-06-08T10:01:00.000Z",
            title: "Healthy signal",
            body: "Still delivered while another collector lacks OS permission",
            channel: "eng",
            metadata: { ts: "1780912860.000100" },
          },
        ],
      };
    },
  });

  const cfg = Config.parse({
    schema_version: 2,
    collectors: {
      imessage: { personal: {} },
      mail: { personal: { client: "apple" } },
      slack: { acme: {} },
    },
  });

  // Even when a prior streak existed, missing OS permissions clear it and warn instead of hard-failing.
  const first = await runCollectors({
    registry: testReg,
    cfg,
    env: { PATH: "/usr/bin" },
    stateDir: tmpdir(),
    cursors: {},
    minTs: "1780900000",
    since: "2026-06-08T00:00:00.000Z",
    prevSourceFailures: { "imessage/personal": 5 },
  });
  expect(first.hardFailures).toEqual([]);
  expect(first.nextSourceFailures).toEqual({});
  expect(first.transientWarnings).toHaveLength(2);
  expect(first.transientWarnings.some((w) => w.includes("imessage/personal"))).toBe(true);
  expect(first.transientWarnings.some((w) => w.includes("mail/personal"))).toBe(true);
  expect(first.ran.has("slack/acme")).toBe(true);
  expect(first.unseen).toHaveLength(1);

  // A non-permission failure (e.g. HTTP 403 API token failure) still surfaces as a hard failure.
  testReg.register({
    kind: "linear",
    configSchema: z.object(CommonSourceFields),
    async collect() {
      throw new Error("HTTP 403 Forbidden: invalid API token");
    },
  });
  cfg.collectors.linear = { acme: {} };

  const second = await runCollectors({
    registry: testReg,
    cfg,
    env: { PATH: "/usr/bin" },
    stateDir: tmpdir(),
    cursors: {},
    minTs: "1780900000",
    since: "2026-06-08T00:00:00.000Z",
    prevSourceFailures: first.nextSourceFailures,
  });
  expect(second.hardFailures).toEqual([
    "source linear/acme: HTTP 403 Forbidden: invalid API token",
  ]);
  expect(second.nextSourceFailures).toEqual({ "linear/acme": 1 });
  expect(second.transientWarnings).toHaveLength(2);
});
