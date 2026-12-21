import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionEnv, type Replies } from "../triage/actions";
import { Config } from "./config";
import { writeLease } from "./lease";
import { NOOP, runMain } from "../triage/main";
import {
  buildFollowupCandidateEventWithEgress,
  buildFollowupSyncEventWithEgress,
  buildRelaySnapshot,
  pushRelaySnapshot,
  type RelayFollowups,
  relayFollowupsPath,
  type RelayInbox,
  relayInboxPath,
  stripRelayEnv,
} from "./relay";
import { readState, type Signal } from "../collectors/signal";
import type { RunLog } from "../triage/stats";

const dirs: string[] = [];
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-relay-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeConfig(root: string, extraYaml = "") {
  writeFileSync(
    join(root, "relay.yaml"),
    [
      "schema_version: 2",
      "standalone_triage:",
      "  llm:",
      "    agent: claude",
      "  categories:",
      "    review: PR reviews",
      "    hazard: Weather and hazards",
      "    fyi: FYI",
      "  notify:",
      "    min_priority: normal",
      "    after_hours_min_priority: high",
      "collectors:",
      "  weather:",
      "    home: { lat: 37.7, lon: -122.4 }",
      "  github:",
      "    acme: { repos: [acme/api], events: [review] }",
      extraYaml,
    ].join("\n"),
  );
}

const reviewSignal = (overrides: Partial<Signal> = {}): Signal => ({
  key: "github/acme:acme/api#42:review:2026-06-08T15:00:00Z",
  source: "acme",
  kind: "github",
  channel: "acme/api",
  stream: "acme/api#42:review",
  ts: "1780930800",
  time: "2026-06-08T15:00:00Z",
  author: "sam",
  text: "Review requested: Fix relay pipeline — https://github.com/acme/api/pull/42",
  url: "https://github.com/acme/api/pull/42",
  ...overrides,
});

const emergencyWeatherSignal = (): Signal => ({
  key: "weather/home:alert-tornado-1",
  source: "home",
  kind: "weather",
  channel: "weather",
  ts: "1780930800",
  time: "2026-06-08T15:00:00Z",
  author: "NWS",
  text: "Extreme Immediate — Tornado Warning for County",
});

function readLastRunLog(root: string): RunLog {
  const lines = readFileSync(join(root, ".state", "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  return JSON.parse(lines.at(-1)!) as RunLog;
}

test("upstream config parses defaults, rejects raw secret fields, and strips token_env from child envs", () => {
  const parsed = Config.parse({
    schema_version: 2,
    upstream: {
      url: "http://192.0.2.10:8765/v1/watch/snapshot",
      token_env: "CUSTOM_RELAY_TOKEN",
    },
  });
  expect(parsed.upstream).toEqual({
    mode: "standalone",
    url: "http://192.0.2.10:8765/v1/watch/snapshot",
    transport: "https",
    token_env: "CUSTOM_RELAY_TOKEN",
    timeout: 8_000,
    passthrough_priority: "emergency",
    spool_max_events: 5000,
    min_priority: "low",
    triage_mode: "full",
  });

  // Strict schema rejects raw `token` field in config
  expect(() =>
    Config.parse({
      schema_version: 2,
      upstream: { token: "raw-secret-not-allowed" },
    }),
  ).toThrow();

  // Child envs never receive WATCH_RELAY_TOKEN or custom token_env
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/me",
    WATCH_RELAY_TOKEN: "secret-default",
    CUSTOM_RELAY_TOKEN: "secret-custom",
    OTHER_VAR: "keep-me",
  };
  const stripped = stripRelayEnv(env, parsed.upstream);
  expect(stripped.WATCH_RELAY_TOKEN).toBeUndefined();
  expect(stripped.CUSTOM_RELAY_TOKEN).toBeUndefined();
  expect(stripped.OTHER_VAR).toBe("keep-me");

  const actEnv: Record<string, string> = actionEnv(env, "test", {
    priority: "normal",
    category: "fyi",
    reason: "test",
    signals: [],
  });
  expect(actEnv.WATCH_RELAY_TOKEN).toBeUndefined();
  expect(actEnv.CUSTOM_RELAY_TOKEN).toBeUndefined();
});

test("pushRelaySnapshot sends Bearer token from token_env and redacts secrets on errors", async () => {
  const secret = "top-secret-bearer-token-xyz";
  const cfg = Config.parse({
    schema_version: 2,
    node: { id: "work-mac" },
    upstream: {
      url: "http://192.0.2.10:8765/v1/watch/snapshot",
      token_env: "WATCH_RELAY_TOKEN",
      timeout: "2s",
    },
  });
  const payload = buildRelaySnapshot({
    node: cfg.node,
    now: Date.parse("2026-06-08T15:00:00Z"),
    priority: "normal",
    title: "Test",
    summary: "Summary",
    items: [],
    newsSet: new Set(),
    minPriority: "low",
    listed: [],
    still: [],
    ledger: {},
  });

  // 2xx success with exact Bearer header
  let seenAuth = "";
  let seenHost = "";
  const okRes = await pushRelaySnapshot(
    cfg.upstream,
    payload,
    { WATCH_RELAY_TOKEN: secret },
    async (_url, init) => {
      seenAuth = (init?.headers as Record<string, string>).Authorization ?? "";
      seenHost = (JSON.parse(String(init?.body)) as { host: string }).host;
      return new Response("ok", { status: 200 });
    },
  );
  expect(okRes).toEqual({ ok: true, status: 200 });
  expect(seenAuth).toBe(`Bearer ${secret}`);
  expect(seenHost).toBe("work-mac");

  // 500 response echoing secret -> error redacts secret
  const errRes = await pushRelaySnapshot(
    cfg.upstream,
    payload,
    { WATCH_RELAY_TOKEN: secret },
    async () => new Response(`rejected token ${secret}`, { status: 500 }),
  );
  expect(errRes.ok).toBe(false);
  if (!errRes.ok) {
    expect(errRes.status).toBe(500);
    expect(errRes.error).not.toContain(secret);
    expect(errRes.error).toContain("[REDACTED]");
  }

  // Network/timeout rejection -> fails open with redacted error
  const netRes = await pushRelaySnapshot(
    cfg.upstream,
    payload,
    { WATCH_RELAY_TOKEN: secret },
    async () => {
      throw new Error(`connect failed with ${secret}`);
    },
  );
  expect(netRes.ok).toBe(false);
  if (!netRes.ok) {
    expect(netRes.error).not.toContain(secret);
    expect(netRes.error).toContain("[REDACTED]");
  }

  // Missing token env -> fails open without calling fetch
  const missingRes = await pushRelaySnapshot(cfg.upstream, payload, {});
  expect(missingRes.ok).toBe(false);
});

test("active consumer lease persists inbox/followups/replies.json, suppresses below passthrough, passes through emergencies, and auto-resumes on expiry", async () => {
  const root = makeRoot();
  writeConfig(root);
  const now = Date.parse("2026-06-08T15:00:00.000Z");

  // 1. Active lease with passthrough_priority: emergency suppresses normal GitHub review notification
  writeLease(root, { ttlMs: 900_000, passthroughPriority: "emergency", consumer: "agent", now });
  const tellCalls: string[][] = [];
  const codeSuppressed = await runMain({
    dryRun: false,
    root,
    now,
    collectors: [
      ["github/acme", async () => [reviewSignal()]],
      ["weather/home", async () => []],
    ],
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });

  expect(codeSuppressed).toBe(NOOP);
  expect(tellCalls).toHaveLength(0);
  // Persisted inbox, followups, relay exports (0600), and replies.json even when Tell was suppressed
  expect(existsSync(join(root, ".state", "inbox.json"))).toBe(true);
  expect(existsSync(join(root, ".state", "followups.json"))).toBe(true);
  expect(existsSync(relayInboxPath(root))).toBe(true);
  expect(existsSync(relayFollowupsPath(root))).toBe(true);
  expect(statSync(relayInboxPath(root)).mode & 0o777).toBe(0o600);
  expect(statSync(relayFollowupsPath(root)).mode & 0o777).toBe(0o600);
  const relayInbox = readState<RelayInbox>(relayInboxPath(root));
  expect(relayInbox.items).toHaveLength(1);
  const relayFollowups = readState<RelayFollowups>(relayFollowupsPath(root));
  expect(Object.keys(relayFollowups.open).length).toBeGreaterThan(0);
  const replies = readState<Replies>(join(root, ".state", "replies.json"));
  expect(Object.values(replies).some((r) => r.github?.some((g) => g.number === 42))).toBe(true);
  const log1 = readLastRunLog(root);
  expect(log1.relay_mode).toBe("lease");
  expect(log1.relay_pushed).toBe(false);
  expect(log1.suppressed_by_relay).toBe(true);

  // 2. Emergency item with active lease STILL notifies locally via Tell
  const codeEmergency = await runMain({
    dryRun: false,
    root,
    now: now + 60_000,
    collectors: [
      ["github/acme", async () => []],
      ["weather/home", async () => [emergencyWeatherSignal()]],
    ],
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });
  expect(codeEmergency).toBe(0);
  expect(tellCalls).toHaveLength(1);
  const log2 = readLastRunLog(root);
  expect(log2.relay_mode).toBe("lease");
  expect(log2.suppressed_by_relay).toBe(false);
  expect(log2.notified).toBe(true);

  // 3. Once lease expires, normal item automatically resumes standalone Tell delivery
  const codeResumed = await runMain({
    dryRun: false,
    root,
    now: now + 1_000_000, // past 900s TTL
    collectors: [
      [
        "github/acme",
        async () => [
          reviewSignal({
            key: "github/acme:acme/api#43:review:2026-06-08T15:16:00Z",
            stream: "acme/api#43:review",
            ts: "1780931760",
            time: "2026-06-08T15:16:00Z",
            text: "Review requested: Second PR — https://github.com/acme/api/pull/43",
            url: "https://github.com/acme/api/pull/43",
          }),
        ],
      ],
      ["weather/home", async () => []],
    ],
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });
  expect(codeResumed).toBe(0);
  expect(tellCalls).toHaveLength(2);
  const log3 = readLastRunLog(root);
  expect(log3.relay_mode).toBe("none");
  expect(log3.suppressed_by_relay).toBe(false);
  expect(log3.notified).toBe(true);
});

test("LAN push suppresses below passthrough on 2xx and fails open to local Tell on error/timeout", async () => {
  const root = makeRoot();
  writeConfig(
    root,
    [
      "upstream:",
      "  url: http://192.0.2.10:8765/v1/watch/snapshot",
      "  token_env: WATCH_RELAY_TOKEN",
      "  passthrough_priority: emergency",
    ].join("\n"),
  );
  const now = Date.parse("2026-06-08T15:00:00.000Z");
  const tellCalls: string[][] = [];

  // 1. Push succeeds (200) -> local Tell suppressed for normal item
  const codePushed = await runMain({
    dryRun: false,
    root,
    now,
    env: { WATCH_RELAY_TOKEN: "secret-123" },
    collectors: [
      ["github/acme", async () => [reviewSignal()]],
      ["weather/home", async () => []],
    ],
    pushFn: async () => ({ ok: true, status: 200 }),
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });
  expect(codePushed).toBe(NOOP);
  expect(tellCalls).toHaveLength(0);
  const logPushed = readLastRunLog(root);
  expect(logPushed.relay_mode).toBe("push");
  expect(logPushed.relay_pushed).toBe(true);
  expect(logPushed.suppressed_by_relay).toBe(true);

  // 2. Push fails (timeout/500) -> fails open to local Tell notify
  const codeFallback = await runMain({
    dryRun: false,
    root,
    now: now + 60_000,
    env: { WATCH_RELAY_TOKEN: "secret-123" },
    collectors: [
      [
        "github/acme",
        async () => [
          reviewSignal({
            key: "github/acme:acme/api#44:review:2026-06-08T15:01:00Z",
            stream: "acme/api#44:review",
            ts: "1780930860",
            time: "2026-06-08T15:01:00Z",
            text: "Review requested: Urgent fix — https://github.com/acme/api/pull/44",
            url: "https://github.com/acme/api/pull/44",
          }),
        ],
      ],
      ["weather/home", async () => []],
    ],
    pushFn: async () => ({ ok: false, error: "relay push timed out" }),
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });
  expect(codeFallback).toBe(0);
  expect(tellCalls).toHaveLength(1);
  const logFallback = readLastRunLog(root);
  expect(logFallback.relay_mode).toBe("push");
  expect(logFallback.relay_pushed).toBe(false);
  expect(logFallback.suppressed_by_relay).toBe(false);
  expect(logFallback.notified).toBe(true);
  expect(logFallback.warnings).toContain("relay push timed out");
});

test("deterministic_only relay mode skips local LLM when consumer lease is active", async () => {
  const root = makeRoot();
  mkdirSync(join(root, ".state"), { recursive: true });
  writeConfig(
    root,
    ["  slack:", "    acme: {}", "upstream:", "  triage_mode: deterministic_only"].join("\n"),
  );
  // Note: llm.agent is claude, which would fail if invoked on this synthetic slack signal without a real LLM;
  // deterministic_only with an active lease skips the LLM completely and exports to relay-inbox.json.
  const now = Date.parse("2026-06-08T15:00:00.000Z");
  writeLease(root, { ttlMs: 900_000, passthroughPriority: "emergency", consumer: "agent", now });
  const slackSignal: Signal = {
    key: "slack/acme:#eng:1780930800.000100",
    source: "acme",
    kind: "slack",
    channel: "#eng",
    ts: "1780930800.000100",
    time: "2026-06-08T15:00:00Z",
    author: "Sam",
    text: "Quick update on the deploy",
  };
  const code = await runMain({
    dryRun: false,
    root,
    now,
    collectors: [
      ["slack/acme", async () => [slackSignal]],
      ["github/acme", async () => []],
      ["weather/home", async () => []],
    ],
    notifyFn: async () => ({ delivered: true, detail: "exit 0" }),
  });
  expect(code).toBe(NOOP);
  const relayInbox = readState<RelayInbox>(relayInboxPath(root));
  expect(relayInbox.items).toHaveLength(1);
  expect(relayInbox.items[0]!.priority).toBe("low");
});

test("buildFollowupCandidateEventWithEgress and buildFollowupSyncEventWithEgress honor egress modes and idempotency", () => {
  const candidate = {
    anchorKey: "imessage:personal:iMessage;-;+15551234567",
    sourceKind: "imessage",
    instance: "personal",
    channel: "Alex",
    author: "Alex",
    summary: "Alex: Please call (555) 234-5678 about SSN 123-45-6789",
    details: "[2026-11-24 12:00Z] Alex: SSN 123-45-6789 and jane@example.com",
    firstSeenAt: "2026-11-24T12:00:00.000Z",
    lastActivityAt: "2026-11-24T12:00:00.000Z",
    urgencyHint: "normal" as const,
    tags: ["imessage", "stale_unanswered"],
  };

  const scrubbed = buildFollowupCandidateEventWithEgress(candidate, {
    nodeId: "work-mac",
    egress: { default_mode: "scrub_local", rules: [], custom_patterns: [] },
  });
  expect(scrubbed.event?.kind).toBe("followup_candidate");
  expect(scrubbed.event?.summary).not.toContain("123-45-6789");
  expect(scrubbed.event?.details).not.toContain("123-45-6789");
  expect(scrubbed.event?.details).not.toContain("jane@example.com");

  const metaOnly = buildFollowupCandidateEventWithEgress(candidate, {
    nodeId: "work-mac",
    egress: { default_mode: "metadata_only", rules: [], custom_patterns: [] },
  });
  expect(metaOnly.event?.summary).toContain("redacted on host");
  expect(metaOnly.event?.details).toBeUndefined();
  expect(metaOnly.event?.author).toBeUndefined();

  const blocked = buildFollowupCandidateEventWithEgress(candidate, {
    nodeId: "work-mac",
    egress: { default_mode: "block", rules: [], custom_patterns: [] },
  });
  expect(blocked.event).toBeUndefined();

  const sync1 = buildFollowupSyncEventWithEgress(
    {
      sourceKind: "imessage",
      instance: "personal",
      candidates: [],
      activeAnchors: ["imessage:personal:a"],
      resolvedAnchors: [{ anchorKey: "imessage:personal:b", reason: "replied in Messages" }],
      syncedAt: "2026-11-25T18:00:00.000Z",
      complete: true,
    },
    { nodeId: "work-mac", egress: { default_mode: "scrub_local", rules: [], custom_patterns: [] } },
  );
  const sync2 = buildFollowupSyncEventWithEgress(
    {
      sourceKind: "imessage",
      instance: "personal",
      candidates: [],
      activeAnchors: [],
      resolvedAnchors: [
        { anchorKey: "imessage:personal:a", reason: "replied in Messages" },
        { anchorKey: "imessage:personal:b", reason: "replied in Messages" },
      ],
      syncedAt: "2026-11-25T18:10:00.000Z",
      complete: true,
    },
    { nodeId: "work-mac", egress: { default_mode: "scrub_local", rules: [], custom_patterns: [] } },
  );
  expect(sync1.event?.kind).toBe("followup_sync");
  expect(sync1.event?.idempotency_key).not.toBe(sync2.event?.idempotency_key);
});
