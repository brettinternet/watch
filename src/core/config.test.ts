import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "../collectors/registry";
import "../host-tools/registry";
import { cli as configCheckCli, runConfigCheck } from "../config-check";
import { configCheck } from "../triage/doctor";
import {
  afterWork,
  Config,
  effectiveEgress,
  isBlockedRelayEnv,
  loadConfig,
  nextWorkStart,
  parseConfig,
  unsafeTool,
  V1_MIGRATION_DOC,
} from "./config";

const BASE_V2 = {
  schema_version: 2 as const,
  standalone_triage: {
    llm: {},
    categories: { fyi: "x" },
    notify: {},
  },
};

test("config v2 validates schema_version: 2 and delegates collectors and host_tools to module-owned schemas", () => {
  const parsed = parseConfig({
    schema_version: 2,
    node: { id: "work-mac", egress_mode: "strict" },
    upstream: {
      mode: "push",
      inbox_url: "https://agent.example.test/v1/events",
      transport: "ssh_pq",
      passthrough_priority: "emergency",
      spool_max_events: 5000,
    },
    collectors: {
      slack: { acme: { url: "https://acme.slack.com", mentions_only: true } },
      github: { acme: { repos: ["acme/web"], events: ["review", "ci_failed", "merged"] } },
      traffic: { home: { url: "https://511.example.gov", areas: [{ lat: 0, lon: 0, km: 10 }] } },
    },
    host_tools: {
      herdr: {
        enabled: true,
        forward_blocked: true,
        forward_long_completions: true,
      },
      macos: {
        enabled: false,
        groups: ["calendar", "reminders", "notes"],
      },
      presence: {
        enabled: true,
        interval_seconds: 60,
      },
      repos: {
        enabled: true,
        roots: ["~/dev/acme"],
      },
      tell: {
        enabled: true,
        default_level: "high",
      },
    },
    mcp_proxies: {
      bl: {
        command: ["mise", "exec", "backlog", "--", "bl", "mcp"],
        allow_tools: ["list", "show"],
        read_only: true,
      },
    },
    standalone_triage: {
      enabled: false,
    },
  });

  expect(parsed.schema_version).toBe(2);
  expect(parsed.node.id).toBe("work-mac");
  expect(parsed.node.egress_mode).toBe("strict");
  expect(effectiveEgress(parsed.node)?.default_mode).toBe("scrub_local");
  expect(parsed.upstream.mode).toBe("push");
  expect(parsed.upstream.transport).toBe("ssh_pq");
  expect(parsed.collectors.slack.acme?.mentions_only).toBe(true);
  expect(parsed.host_tools.herdr?.forward?.enabled).toBe(true);
  expect(parsed.host_tools.herdr?.forward?.forward_long_completions).toBe(true);
  expect(parsed.host_tools.macos?.calendar).toBe(true);
  expect(parsed.host_tools.macos?.reminders).toBe(true);
  expect(parsed.host_tools.macos?.notes).toBe(true);
  expect(parsed.host_tools.macos?.mail).toBe(false);
  expect(parsed.host_tools.presence?.interval).toBe(60_000);
  expect(parsed.host_tools.repos?.allowed_roots).toEqual([resolve(homedir(), "dev/acme")]);
  expect(parsed.host_tools.tell?.default_level).toBe("high");
  expect(parsed.mcp_proxies.bl?.read_only).toBe(true);
  expect(parsed.standalone_triage.enabled).toBe(false);

  // Unknown collector or host tool fails closed.
  expect(() => parseConfig({ schema_version: 2, collectors: { bogus: { one: {} } } })).toThrow(
    'unknown collector kind "bogus"',
  );
  expect(() =>
    parseConfig({ schema_version: 2, host_tools: { bogus: { enabled: true } } }),
  ).toThrow('unknown host tool "bogus"');
  // Invalid module-owned host_tools field fails closed.
  expect(() =>
    parseConfig({
      schema_version: 2,
      host_tools: { macos: { enabled: true, groups: ["invalid_group"] } },
    }),
  ).toThrow();
});

test("loader fails closed on v1 YAML and legacy triage.yaml files naming the v1-to-v2 mapping", () => {
  expect(() =>
    parseConfig({
      version: 1,
      llm: { agent: "claude" },
      categories: { fyi: "FYI" },
      notify: {},
      sources: { slack: { acme: {} } },
    }),
  ).toThrow(V1_MIGRATION_DOC);

  expect(() => parseConfig({ schema_version: 1 })).toThrow(V1_MIGRATION_DOC);

  expect(() =>
    parseConfig({
      schema_version: 2,
      sources: { slack: { acme: {} } },
    }),
  ).toThrow(V1_MIGRATION_DOC);

  const root = mkdtempSync(join(tmpdir(), "watch-v1-failclosed-"));
  try {
    writeFileSync(
      join(root, "triage.yaml"),
      "version: 1\nllm: {}\ncategories: { fyi: x }\nnotify: {}\n",
    );
    expect(() => loadConfig(root)).toThrow(V1_MIGRATION_DOC);
    expect(() => loadConfig(root)).toThrow("task doctor");

    // Even when relay.yaml exists, an unmigrated triage.local.yaml without relay.local.yaml fails closed.
    rmSync(join(root, "triage.yaml"));
    copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(root, "relay.yaml"));
    writeFileSync(join(root, "triage.local.yaml"), "sources:\n  slack:\n    acme: {}\n");
    expect(() => loadConfig(root)).toThrow(V1_MIGRATION_DOC);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shipped relay.yaml and relay.example.yaml validate cleanly and doctor configCheck accepts a migrated config", () => {
  const repoRoot = resolve(import.meta.dir, "../..");
  const shared = Bun.YAML.parse(readFileSync(join(repoRoot, "relay.yaml"), "utf8"));
  const example = Bun.YAML.parse(readFileSync(join(repoRoot, "relay.example.yaml"), "utf8"));
  expect(() => parseConfig(shared, "relay.yaml")).not.toThrow();
  expect(() => parseConfig(example, "relay.example.yaml")).not.toThrow();

  const root = mkdtempSync(join(tmpdir(), "watch-doctor-v2-"));
  try {
    copyFileSync(join(repoRoot, "relay.yaml"), join(root, "relay.yaml"));
    copyFileSync(join(repoRoot, "relay.example.yaml"), join(root, "relay.local.yaml"));
    const check = configCheck(root);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("schema v2");
    expect(check.detail).toContain("slack/acme");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("research allows only named read tools from listed servers", () => {
  const servers = ["linear", "notion", "sentry", "chrome-devtools", "tell", "hum"];
  for (const tool of [
    "mcp__linear__get_issue",
    "mcp__linear__list_comments",
    "mcp__notion__fetch",
    "mcp__notion__search",
    "mcp__sentry__get_pull_request_status",
    "mcp__chrome-devtools__list_pages",
  ])
    expect(unsafeTool(tool, servers)).toBeUndefined();
  for (const tool of [
    "mcp__linear__create_comment",
    "mcp__linear__update_issue",
    "mcp__notion__updatePage", // camel case
    "mcp__sentry__resolve-issue", // kebab case
    "mcp__linear__*",
    "mcp__sentry__get_issue,mcp__sentry", // one entry, two rules
    "mcp__sentry__get_issue mcp__sentry",
    "mcp__chrome-devtools__new_page", // opens any URL
    "mcp__tell__notify",
    "mcp__hum__input",
    "mcp__linear__get_and_update_issue",
    "mcp__linear", // a whole server
    "mcp__github__get_issue", // server not listed
    "Bash",
  ])
    expect(unsafeTool(tool, servers)).toBeString();
});

test("research repos can't expose watch, the home directory, or the temp directory", () => {
  const base = mkdtempSync(join(tmpdir(), "watch-config-test-"));
  const root = join(base, "watch");
  const api = join(base, "api");
  mkdirSync(root);
  mkdirSync(api);
  const load = (repos: string[]) => {
    writeFileSync(
      join(root, "relay.yaml"),
      JSON.stringify({
        schema_version: 2,
        standalone_triage: {
          llm: {},
          categories: { request: "x" },
          notify: {},
          research: { repos },
        },
      }),
    );
    return () => loadConfig(root);
  };
  try {
    expect(load([api])).not.toThrow();
    for (const repos of [["~"], [base], [root], [join(root, "src")], [tmpdir()]])
      expect(load(repos)).toThrow("research.repos");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("exclude_channels normalizes leading # and rejects empty names", () => {
  const parse = (exclude_channels: string[]) =>
    Config.parse({
      ...BASE_V2,
      collectors: { slack: { acme: { exclude_channels } } },
    });
  expect(parse(["#random", "general"]).collectors.slack.acme!.exclude_channels).toEqual([
    "random",
    "general",
  ]);
  for (const bad of [[""], ["#"]]) expect(() => parse(bad)).toThrow();
});

test("afterWork and nextWorkStart throw instead of looping on pathological work_hours.off", () => {
  const work = Config.parse({
    ...BASE_V2,
    standalone_triage: {
      ...BASE_V2.standalone_triage,
      work_hours: {
        days: ["mon", "tue", "wed", "thu", "fri"],
        start: 8,
        end: 17,
        off: ["2026-01-01..2099-12-31"],
      },
    },
  }).standalone_triage.work_hours;
  const from = new Date(2026, 4, 1, 9, 0).getTime();
  expect(() => afterWork(work, from, 3_600_000)).toThrow("work_hours");
  expect(() => nextWorkStart(work, from)).toThrow("work_hours");
});

test("slow-moving sources default to non-15m schedules and allow cron or false overrides", () => {
  const defaults = Config.parse({
    ...BASE_V2,
    collectors: {
      kev: { mine: { match: ["Apple"] } },
      dependabot: { mine: { owners: ["octocat"] } },
      airquality: { home: { lat: 37, lon: -122 } },
    },
  });
  expect(defaults.collectors.kev.mine?.schedule).toBe("0 8,14,20 * * *");
  expect(defaults.collectors.dependabot.mine?.schedule).toBe("0 */2 * * *");
  expect(defaults.collectors.airquality.home?.schedule).toBe("0 6,12,18 * * *");

  const overridden = Config.parse({
    ...BASE_V2,
    collectors: {
      kev: { mine: { match: ["Apple"], schedule: "*/30 * * * *" } },
      dependabot: { mine: { owners: ["octocat"], schedule: false } },
      airquality: { home: { lat: 37, lon: -122, schedule: false } },
    },
  });
  expect(overridden.collectors.kev.mine?.schedule).toBe("*/30 * * * *");
  expect(overridden.collectors.dependabot.mine?.schedule).toBeUndefined();
  expect(overridden.collectors.airquality.home?.schedule).toBeUndefined();
});

test("github source defaults to [merged] and accepts ci_failed and feedback events", () => {
  const defaults = Config.parse({
    ...BASE_V2,
    collectors: { github: { work: { repos: ["acme/api"] } } },
  });
  expect(defaults.collectors.github.work?.events).toEqual(["merged"]);

  const all = Config.parse({
    ...BASE_V2,
    collectors: {
      github: {
        work: {
          repos: ["acme/api"],
          events: ["merged", "ready", "review", "ci_failed", "feedback"],
        },
      },
    },
  });
  expect(all.collectors.github.work?.events).toEqual([
    "merged",
    "ready",
    "review",
    "ci_failed",
    "feedback",
  ]);

  expect(() =>
    Config.parse({
      ...BASE_V2,
      collectors: { github: { work: { repos: ["acme/api"], events: ["unknown"] } } },
    }),
  ).toThrow();
});

test("triggers parse defaults, require at least one matcher, validate sources, and support null overrides", () => {
  const base = {
    ...BASE_V2,
    collectors: { slack: { acme: {} } },
  };
  const parsed = Config.parse({
    ...base,
    standalone_triage: {
      ...BASE_V2.standalone_triage,
      triggers: {
        smoke: {
          when: { channels: ["#deploys"], bot: true, author: "deploy-bot" },
          run: ["scripts/smoke"],
        },
        noisy: {
          when: { author: ["Sam", "Pat"], work_hours_only: true },
          run: "echo hi",
          timeout: "1m",
          quiet: false,
          consume: true,
        },
      },
    },
  });
  expect(parsed.standalone_triage.triggers.smoke).toMatchObject({
    run: ["scripts/smoke"],
    timeout: 30_000,
    quiet: true,
    consume: false,
  });
  expect(parsed.standalone_triage.triggers.smoke!.when.channels).toEqual(["deploys"]);
  expect(parsed.standalone_triage.triggers.smoke!.when.author).toBeInstanceOf(RegExp);
  expect(parsed.standalone_triage.triggers.smoke!.when.work_hours_only).toBe(false);
  expect(parsed.standalone_triage.triggers.noisy).toMatchObject({
    timeout: 60_000,
    quiet: false,
    consume: true,
  });
  expect(parsed.standalone_triage.triggers.noisy!.when.author).toEqual(["Sam", "Pat"]);
  expect(parsed.standalone_triage.triggers.noisy!.when.work_hours_only).toBe(true);

  // Empty when or work_hours_only alone must be rejected
  for (const when of [
    {},
    { work_hours_only: true },
    { categories: ["fyi"] },
    { min_priority: "high" },
  ])
    expect(() =>
      Config.parse({
        ...base,
        standalone_triage: {
          ...BASE_V2.standalone_triage,
          triggers: { bad: { when, run: "true" } },
        },
      }),
    ).toThrow();

  // Null override in relay.local.yaml and unknown source validation via loadConfig
  const root = mkdtempSync(join(tmpdir(), "watch-triggers-cfg-"));
  try {
    writeFileSync(
      join(root, "relay.yaml"),
      JSON.stringify({
        ...base,
        standalone_triage: {
          ...BASE_V2.standalone_triage,
          triggers: {
            shared: { when: { sources: ["slack/acme"], bot: true }, run: "true" },
          },
        },
      }),
    );
    writeFileSync(
      join(root, "relay.local.yaml"),
      JSON.stringify({ standalone_triage: { triggers: { shared: null } } }),
    );
    expect(loadConfig(root).standalone_triage.triggers).toEqual({});

    writeFileSync(
      join(root, "relay.local.yaml"),
      JSON.stringify({
        standalone_triage: {
          triggers: {
            bad_src: { when: { sources: ["slack/missing"] }, run: "true" },
          },
        },
      }),
    );
    expect(() => loadConfig(root)).toThrow(
      "standalone_triage.triggers.bad_src: unknown source slack/missing",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("command source validates command, timeout, cwd expansion, schedule, and instructions", () => {
  const parsed = Config.parse({
    ...BASE_V2,
    collectors: {
      command: {
        ci: {
          command: ["scripts/check-ci", "--json"],
          cwd: "~/work/ci",
          schedule: "*/30 * * * *",
          instructions: "Failing main is high.",
        },
        disk: {
          command: "df -h",
          timeout: "10s",
        },
      },
    },
  });
  expect(parsed.collectors.command.ci).toEqual({
    command: ["scripts/check-ci", "--json"],
    timeout: 30_000,
    cwd: resolve(homedir(), "work/ci"),
    schedule: "*/30 * * * *",
    instructions: "Failing main is high.",
  });
  expect(parsed.collectors.command.disk).toEqual({
    command: "df -h",
    timeout: 10_000,
  });

  for (const bad of [{ command: "" }, { command: [] }, { command: ["ok"], extra: 1 }]) {
    expect(() => Config.parse({ ...BASE_V2, collectors: { command: { bad } } })).toThrow();
  }
});

test("followups.sources accepts configured trackable sources and rejects unknown or untrackable ones", () => {
  const root = mkdtempSync(join(tmpdir(), "watch-config-followups-"));
  const write = (followups?: { sources?: string[] }) => {
    writeFileSync(
      join(root, "relay.yaml"),
      JSON.stringify({
        schema_version: 2,
        collectors: {
          slack: { acme: {} },
          weather: { home: { lat: 37, lon: -122 } },
        },
        standalone_triage: {
          llm: {},
          categories: { request: "x" },
          notify: {},
          ...(followups ? { followups } : {}),
        },
      }),
    );
  };
  try {
    write({ sources: ["slack/acme"] });
    expect(loadConfig(root).standalone_triage.followups.sources).toEqual(["slack/acme"]);

    write({ sources: ["slack/missing"] });
    expect(() => loadConfig(root)).toThrow(
      "standalone_triage.followups.sources: unknown source slack/missing",
    );

    write({ sources: ["weather/home"] });
    expect(() => loadConfig(root)).toThrow(
      "standalone_triage.followups.sources: unknown source weather/home",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("betterstack and rootly sources validate filters and block credential passthrough", () => {
  const parsed = Config.parse({
    ...BASE_V2,
    collectors: {
      betterstack: {
        acme: { teams: ["Platform", "t10"], apps: ["checkout"] },
      },
      rootly: {
        acme: {
          teams: ["core-platform"],
          services: ["payments-api"],
          environments: ["production"],
          include_resolved: true,
        },
      },
    },
  });
  expect(parsed.collectors.betterstack.acme).toEqual({
    teams: ["Platform", "t10"],
    apps: ["checkout"],
    include_resolved: false,
  });
  expect(parsed.collectors.rootly.acme).toEqual({
    teams: ["core-platform"],
    services: ["payments-api"],
    environments: ["production"],
    include_resolved: true,
  });
  expect(() =>
    Config.parse({
      ...BASE_V2,
      collectors: { betterstack: { acme: { teams: [] } } },
    }),
  ).toThrow();
  expect(() =>
    Config.parse({
      ...BASE_V2,
      collectors: { rootly: { acme: { services: [] } } },
    }),
  ).toThrow();
  expect(isBlockedRelayEnv("BETTERSTACK_ACME_API_TOKEN")).toBe(true);
  expect(isBlockedRelayEnv("ROOTLY_ACME_API_KEY")).toBe(true);
});

test("config:check preflight validates primary checkout local config against branch loader without secrets", () => {
  const shared = mkdtempSync(join(tmpdir(), "watch-preflight-shared-"));
  const primary = mkdtempSync(join(tmpdir(), "watch-preflight-primary-"));
  const repoRoot = resolve(import.meta.dir, "../..");

  try {
    writeFileSync(join(shared, "relay.yaml"), readFileSync(join(repoRoot, "relay.yaml"), "utf8"));

    // 1. Primary without relay.local.yaml validates against shared relay.yaml cleanly.
    expect(runConfigCheck(shared, primary)).toMatchObject({
      schemaVersion: 2,
      hasLocal: false,
      collectors: 0,
      proxies: 0,
    });
    expect(configCheckCli(["--shared", shared, primary])).toBe(0);

    // 2. Primary with valid relay.local.yaml (and no .env.local / secrets) passes.
    writeFileSync(
      join(primary, "relay.local.yaml"),
      [
        "node:",
        "  id: work-mac",
        "collectors:",
        "  github:",
        "    acme:",
        "      repos: [acme/api]",
      ].join("\n"),
    );
    expect(runConfigCheck(shared, primary)).toMatchObject({
      schemaVersion: 2,
      hasLocal: true,
      collectors: 1,
      proxies: 0,
    });
    expect(configCheckCli(["--shared", shared, primary])).toBe(0);

    // 3. Primary with unmigrated triage.local.yaml (no relay.local.yaml) fails closed.
    rmSync(join(primary, "relay.local.yaml"));
    writeFileSync(join(primary, "triage.local.yaml"), "version: 1\nsources: {}\n");
    expect(() => runConfigCheck(shared, primary)).toThrow(/Unsupported v1 configuration/);
    expect(configCheckCli(["--shared", shared, primary])).toBe(1);

    // 4. Primary with invalid v1 key inside relay.local.yaml fails closed.
    rmSync(join(primary, "triage.local.yaml"));
    writeFileSync(join(primary, "relay.local.yaml"), "sources:\n  slack:\n    acme: {}\n");
    expect(() => runConfigCheck(shared, primary)).toThrow(/Unsupported v1 configuration/);
    expect(configCheckCli(["--shared", shared, primary])).toBe(1);
  } finally {
    rmSync(shared, { recursive: true, force: true });
    rmSync(primary, { recursive: true, force: true });
  }

  // Taskfile defines secret-free config:check and AGENTS.md requires running it before breaking config merges.
  const taskfile = readFileSync(join(repoRoot, "Taskfile.dist.yaml"), "utf8");
  const configCheckBlock = taskfile.match(/^  config:check:\n(?:    .*\n)+/m)?.[0] ?? "";
  expect(configCheckBlock).toContain("src/config-check.ts");
  expect(configCheckBlock).not.toContain("varlock");
  expect(configCheckBlock).not.toContain(".env.local");

  const agentsMd = readFileSync(join(repoRoot, "AGENTS.md"), "utf8");
  expect(agentsMd).toMatch(/task config:check/);
  expect(agentsMd).toMatch(/breaking configuration change/i);
});
