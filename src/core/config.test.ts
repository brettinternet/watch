import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "../collectors/registry";
import {
  afterWork,
  Config,
  isBlockedRelayEnv,
  loadConfig,
  nextWorkStart,
  unsafeTool,
} from "./config";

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
      join(root, "triage.yaml"),
      JSON.stringify({
        version: 1,
        llm: {},
        categories: { request: "x" },
        notify: {},
        research: { repos },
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
      version: 1,
      llm: {},
      categories: { fyi: "x" },
      notify: {},
      sources: { slack: { acme: { exclude_channels } } },
    });
  expect(parse(["#random", "general"]).sources.slack.acme!.exclude_channels).toEqual([
    "random",
    "general",
  ]);
  for (const bad of [[""], ["#"]]) expect(() => parse(bad)).toThrow();
});

test("afterWork and nextWorkStart throw instead of looping on pathological work_hours.off", () => {
  const work = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "x" },
    notify: {},
    work_hours: {
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: 8,
      end: 17,
      off: ["2026-01-01..2099-12-31"],
    },
  }).work_hours;
  const from = new Date(2026, 4, 1, 9, 0).getTime();
  expect(() => afterWork(work, from, 3_600_000)).toThrow("work_hours");
  expect(() => nextWorkStart(work, from)).toThrow("work_hours");
});

test("slow-moving sources default to non-15m schedules and allow cron or false overrides", () => {
  const base = { version: 1, llm: {}, categories: { fyi: "x" }, notify: {} };
  const defaults = Config.parse({
    ...base,
    sources: {
      kev: { mine: { match: ["Apple"] } },
      dependabot: { mine: { owners: ["octocat"] } },
      airquality: { home: { lat: 37, lon: -122 } },
    },
  });
  expect(defaults.sources.kev.mine?.schedule).toBe("0 8,14,20 * * *");
  expect(defaults.sources.dependabot.mine?.schedule).toBe("0 */2 * * *");
  expect(defaults.sources.airquality.home?.schedule).toBe("0 6,12,18 * * *");

  const overridden = Config.parse({
    ...base,
    sources: {
      kev: { mine: { match: ["Apple"], schedule: "*/30 * * * *" } },
      dependabot: { mine: { owners: ["octocat"], schedule: false } },
      airquality: { home: { lat: 37, lon: -122, schedule: false } },
    },
  });
  expect(overridden.sources.kev.mine?.schedule).toBe("*/30 * * * *");
  expect(overridden.sources.dependabot.mine?.schedule).toBeUndefined();
  expect(overridden.sources.airquality.home?.schedule).toBeUndefined();
});

test("github source defaults to [merged] and accepts ci_failed and feedback events", () => {
  const base = { version: 1, llm: {}, categories: { fyi: "x" }, notify: {} };
  const defaults = Config.parse({
    ...base,
    sources: { github: { work: { repos: ["acme/api"] } } },
  });
  expect(defaults.sources.github.work?.events).toEqual(["merged"]);

  const all = Config.parse({
    ...base,
    sources: {
      github: {
        work: {
          repos: ["acme/api"],
          events: ["merged", "ready", "review", "ci_failed", "feedback"],
        },
      },
    },
  });
  expect(all.sources.github.work?.events).toEqual([
    "merged",
    "ready",
    "review",
    "ci_failed",
    "feedback",
  ]);

  expect(() =>
    Config.parse({
      ...base,
      sources: { github: { work: { repos: ["acme/api"], events: ["unknown"] } } },
    }),
  ).toThrow();
});

test("triggers parse defaults, require at least one matcher, validate sources, and support null overrides", () => {
  const base = {
    version: 1,
    llm: {},
    categories: { fyi: "x" },
    notify: {},
    sources: { slack: { acme: {} } },
  };
  const parsed = Config.parse({
    ...base,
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
  });
  expect(parsed.triggers.smoke).toMatchObject({
    run: ["scripts/smoke"],
    timeout: 30_000,
    quiet: true,
    consume: false,
  });
  expect(parsed.triggers.smoke!.when.channels).toEqual(["deploys"]);
  expect(parsed.triggers.smoke!.when.author).toBeInstanceOf(RegExp);
  expect(parsed.triggers.smoke!.when.work_hours_only).toBe(false);
  expect(parsed.triggers.noisy).toMatchObject({
    timeout: 60_000,
    quiet: false,
    consume: true,
  });
  expect(parsed.triggers.noisy!.when.author).toEqual(["Sam", "Pat"]);
  expect(parsed.triggers.noisy!.when.work_hours_only).toBe(true);

  // Empty when or work_hours_only alone must be rejected
  for (const when of [
    {},
    { work_hours_only: true },
    { categories: ["fyi"] },
    { min_priority: "high" },
  ])
    expect(() => Config.parse({ ...base, triggers: { bad: { when, run: "true" } } })).toThrow();

  // Null override in triage.local.yaml and unknown source validation via loadConfig
  const root = mkdtempSync(join(tmpdir(), "watch-triggers-cfg-"));
  try {
    writeFileSync(
      join(root, "triage.yaml"),
      JSON.stringify({
        ...base,
        triggers: {
          shared: { when: { sources: ["slack/acme"], bot: true }, run: "true" },
        },
      }),
    );
    writeFileSync(join(root, "triage.local.yaml"), JSON.stringify({ triggers: { shared: null } }));
    expect(loadConfig(root).triggers).toEqual({});

    writeFileSync(
      join(root, "triage.local.yaml"),
      JSON.stringify({
        triggers: {
          bad_src: { when: { sources: ["slack/missing"] }, run: "true" },
        },
      }),
    );
    expect(() => loadConfig(root)).toThrow("triggers.bad_src: unknown source slack/missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("command source validates command, timeout, cwd expansion, schedule, and instructions", () => {
  const base = { version: 1, llm: {}, categories: { fyi: "x" }, notify: {} };
  const parsed = Config.parse({
    ...base,
    sources: {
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
  expect(parsed.sources.command.ci).toEqual({
    command: ["scripts/check-ci", "--json"],
    timeout: 30_000,
    cwd: resolve(homedir(), "work/ci"),
    schedule: "*/30 * * * *",
    instructions: "Failing main is high.",
  });
  expect(parsed.sources.command.disk).toEqual({
    command: "df -h",
    timeout: 10_000,
  });

  for (const bad of [{ command: "" }, { command: [] }, { command: ["ok"], extra: 1 }]) {
    expect(() => Config.parse({ ...base, sources: { command: { bad } } })).toThrow();
  }
});

test("followups.sources accepts configured trackable sources and rejects unknown or untrackable ones", () => {
  const root = mkdtempSync(join(tmpdir(), "watch-config-followups-"));
  const write = (followups?: { sources?: string[] }) => {
    writeFileSync(
      join(root, "triage.yaml"),
      JSON.stringify({
        version: 1,
        llm: {},
        categories: { request: "x" },
        notify: {},
        sources: {
          slack: { acme: {} },
          weather: { home: { lat: 37, lon: -122 } },
        },
        ...(followups ? { followups } : {}),
      }),
    );
  };
  try {
    write({ sources: ["slack/acme"] });
    expect(loadConfig(root).followups.sources).toEqual(["slack/acme"]);

    write({ sources: ["slack/missing"] });
    expect(() => loadConfig(root)).toThrow("followups.sources: unknown source slack/missing");

    write({ sources: ["weather/home"] });
    expect(() => loadConfig(root)).toThrow("followups.sources: unknown source weather/home");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("betterstack and rootly sources validate filters and block credential passthrough", () => {
  const parsed = Config.parse({
    version: 1,
    llm: {},
    categories: { incident: "Outage" },
    notify: {},
    sources: {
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
  expect(parsed.sources.betterstack.acme).toEqual({
    teams: ["Platform", "t10"],
    apps: ["checkout"],
    include_resolved: false,
  });
  expect(parsed.sources.rootly.acme).toEqual({
    teams: ["core-platform"],
    services: ["payments-api"],
    environments: ["production"],
    include_resolved: true,
  });
  expect(() =>
    Config.parse({
      version: 1,
      llm: {},
      categories: { incident: "Outage" },
      notify: {},
      sources: { betterstack: { acme: { teams: [] } } },
    }),
  ).toThrow();
  expect(() =>
    Config.parse({
      version: 1,
      llm: {},
      categories: { incident: "Outage" },
      notify: {},
      sources: { rootly: { acme: { services: [] } } },
    }),
  ).toThrow();
  expect(isBlockedRelayEnv("BETTERSTACK_ACME_API_TOKEN")).toBe(true);
  expect(isBlockedRelayEnv("ROOTLY_ACME_API_KEY")).toBe(true);
});
