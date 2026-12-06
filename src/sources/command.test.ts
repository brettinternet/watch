import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollectCtx } from "../signal";
import { collectCommand, commandEnv, parseCommandOutput } from "./command";

const baseCtx = (env: Record<string, string | undefined> = process.env): CollectCtx => ({
  stateDir: tmpdir(),
  env,
  since: "2026-05-01T10:00:00.000Z",
  vips: new Set(),
});

test("commandEnv exposes only minimalEnv, COMMAND_<NAME>_*, WATCH_SOURCE, and WATCH_SINCE", () => {
  const env = commandEnv(
    "ci",
    {
      PATH: "/usr/bin",
      HOME: "/Users/me",
      XDG_CONFIG_HOME: "/Users/me/.config",
      COMMAND_CI_TOKEN: "ci-secret",
      COMMAND_CI_ORG: "acme",
      COMMAND_OTHER_TOKEN: "other-secret",
      SLACK_ACME_XOXC_TOKEN: "xoxc-secret",
      PUSHOVER_TOKEN: "pushover-secret",
      LINEAR_ACME_API_KEY: "linear-secret",
      JIRA_ACME_API_TOKEN: "jira-secret",
      NOON_JOB: "triage",
    },
    "2026-05-01T10:00:00.000Z",
  );

  expect(env).toEqual({
    PATH: "/usr/bin",
    HOME: "/Users/me",
    XDG_CONFIG_HOME: "/Users/me/.config",
    COMMAND_CI_TOKEN: "ci-secret",
    COMMAND_CI_ORG: "acme",
    WATCH_SOURCE: "command/ci",
    WATCH_SINCE: "2026-05-01T10:00:00.000Z",
  });
});

test("parseCommandOutput handles empty output, full fields, and ts/time/author defaults", () => {
  const now = Date.parse("2026-05-01T12:00:00.000Z");
  expect(parseCommandOutput("ci", "", now)).toEqual([]);
  expect(parseCommandOutput("ci", "  \n ", now)).toEqual([]);
  expect(parseCommandOutput("ci", "[]", now)).toEqual([]);

  const signals = parseCommandOutput(
    "ci",
    JSON.stringify([
      {
        key: "build-1",
        channel: "main",
        text: "Build #42 failed on main",
        time: "2026-05-01T11:30:00Z",
        author: "Buildkite",
        email: "ci@acme.com",
        authorTitle: "CI Bot",
        thread: "t-42",
        stream: "builds/main",
        url: "https://buildkite.com/acme/api/builds/42",
        to: "me",
        bot: true,
        floor: "high",
        ignoredExtra: "dropped",
      },
      {
        key: "build-2",
        channel: "deploy",
        text: "Deploy queued",
        ts: "1777636800.500",
        bot: false,
      },
      {
        key: "build-3",
        channel: "health",
        text: "Disk at 92%",
      },
    ]),
    now,
  );

  expect(signals).toEqual([
    {
      key: "build-1",
      source: "ci",
      kind: "command",
      channel: "main",
      ts: (Date.parse("2026-05-01T11:30:00Z") / 1000).toFixed(3),
      time: "2026-05-01T11:30:00.000Z",
      author: "Buildkite",
      email: "ci@acme.com",
      authorTitle: "CI Bot",
      text: "Build #42 failed on main",
      thread: "t-42",
      stream: "builds/main",
      url: "https://buildkite.com/acme/api/builds/42",
      to: "me",
      bot: true,
      floor: "high",
    },
    {
      key: "build-2",
      source: "ci",
      kind: "command",
      channel: "deploy",
      ts: "1777636800.500",
      time: new Date(Math.floor(1777636800.5 * 1000)).toISOString(),
      author: "ci",
      text: "Deploy queued",
    },
    {
      key: "build-3",
      source: "ci",
      kind: "command",
      channel: "health",
      ts: (now / 1000).toFixed(3),
      time: "2026-05-01T12:00:00.000Z",
      author: "ci",
      text: "Disk at 92%",
    },
  ]);
});

test("parseCommandOutput rejects malformed JSON and invalid signal shapes", () => {
  expect(() => parseCommandOutput("ci", "{not json")).toThrow("command/ci invalid JSON");
  expect(() => parseCommandOutput("ci", '{"key":"k"}')).toThrow("command/ci invalid signal output");
  expect(() => parseCommandOutput("ci", JSON.stringify([{ key: "k", channel: "c" }]))).toThrow(
    "command/ci invalid signal output",
  );
  expect(() =>
    parseCommandOutput("ci", JSON.stringify([{ key: "k", channel: "c", text: "t", ts: "bad" }])),
  ).toThrow("command/ci invalid signal output");
  expect(() =>
    parseCommandOutput("ci", JSON.stringify([{ key: "k", channel: "c", text: "t", time: "nope" }])),
  ).toThrow("command/ci invalid signal output");
  expect(() =>
    parseCommandOutput(
      "ci",
      JSON.stringify([{ key: "k", channel: "c", text: "t", url: "not-url" }]),
    ),
  ).toThrow("command/ci invalid signal output");
  expect(() =>
    parseCommandOutput(
      "ci",
      JSON.stringify([{ key: "k", channel: "c", text: "t", floor: "urgent" }]),
    ),
  ).toThrow("command/ci invalid signal output");
});

test("collectCommand runs argv and shell commands with scoped env and cwd", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-cmd-test-"));
  try {
    const ctx = baseCtx({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      COMMAND_CI_TOKEN: "allowed",
      COMMAND_OTHER_TOKEN: "blocked",
      SLACK_ACME_XOXC_TOKEN: "blocked",
    });

    const signals = await collectCommand(
      "ci",
      {
        command: [
          process.execPath,
          "-e",
          'console.log(JSON.stringify([{ key: "k1", channel: "c1", text: JSON.stringify({ cwd: process.cwd(), ci: process.env.COMMAND_CI_TOKEN, other: process.env.COMMAND_OTHER_TOKEN, slack: process.env.SLACK_ACME_XOXC_TOKEN, src: process.env.WATCH_SOURCE, since: process.env.WATCH_SINCE }) }]))',
        ],
        cwd: dir,
        timeout: 5_000,
      },
      ctx,
      Date.parse("2026-05-01T12:00:00.000Z"),
    );

    expect(signals).toHaveLength(1);
    expect(JSON.parse(signals[0]!.text)).toEqual({
      cwd: realpathSync(dir),
      ci: "allowed",
      src: "command/ci",
      since: "2026-05-01T10:00:00.000Z",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectCommand surfaces clipped stderr on nonzero exit and timeout", async () => {
  const ctx = baseCtx({ PATH: process.env.PATH });

  await expect(
    collectCommand("ci", { command: "echo 'auth failed' >&2; exit 2", timeout: 5_000 }, ctx),
  ).rejects.toThrow("command/ci exited 2: auth failed");

  await expect(
    collectCommand("ci", { command: "echo 'still waiting' >&2; sleep 5", timeout: 100 }, ctx),
  ).rejects.toThrow("command/ci timed out after 100ms: still waiting");
});
