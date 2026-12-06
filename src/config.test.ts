import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterWork, Config, loadConfig, nextWorkStart, unsafeTool } from "./config";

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
