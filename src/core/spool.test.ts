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
import { Config } from "./config";
import { relayCheck } from "../triage/doctor";
import { writeLease } from "./lease";
import { NOOP, runMain } from "../triage/main";
import {
  type AgentInboxSignalEvent,
  buildSignalEventWithEgress,
  deriveSignalTags,
  deriveSignalUrgency,
} from "./relay";
import { createHerdrForwarder, type ForwarderAgentInfo } from "../host-tools/herdr";
import type { Signal } from "../collectors/signal";
import { computeBackoffMs, openSpool, spoolPath } from "./spool";
import type { RunLog } from "../triage/stats";

const dirs: string[] = [];
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-spool-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const FORBIDDEN_TRUST_KEYS = [
  "trust",
  "trust_profile",
  "taint",
  "tainted",
  "trusted",
  "labels",
] as const;

function assertNoTrustOrTaintClaim(obj: Record<string, unknown>) {
  for (const key of FORBIDDEN_TRUST_KEYS) {
    expect(key in obj).toBe(false);
  }
}

function readLastRunLog(root: string): RunLog {
  const lines = readFileSync(join(root, ".state", "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  return JSON.parse(lines.at(-1)!) as RunLog;
}

test("spool persists mode-0600 WAL, survives restarts, deduplicates idempotency keys, and replays in order", async () => {
  const root = makeRoot();
  const dbPath = spoolPath(root);
  const t0 = Date.parse("2026-06-08T15:00:00Z");

  const spool1 = openSpool(dbPath);
  expect(spool1.journalMode().toLowerCase()).toBe("wal");

  const e1 = { idempotency_key: "sig:work-mac:1", seq_label: "first" };
  const e2 = { idempotency_key: "sig:work-mac:2", seq_label: "second" };
  const e3 = { idempotency_key: "sig:work-mac:3", seq_label: "third" };

  expect(spool1.enqueue(e1, t0).inserted).toBe(true);
  expect(spool1.enqueue(e2, t0 + 1).inserted).toBe(true);
  expect(spool1.enqueue(e1, t0 + 2).inserted).toBe(false); // idempotent duplicate ignored
  expect(spool1.enqueue(e3, t0 + 3).inserted).toBe(true);
  expect(spool1.stats().pending).toBe(3);

  // Verify mode 0600 on sqlite file (and WAL/SHM when present).
  expect(statSync(dbPath).mode & 0o777).toBe(0o600);
  if (existsSync(`${dbPath}-wal`)) expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
  if (existsSync(`${dbPath}-shm`)) expect(statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);

  // Simulate process restart / laptop sleep.
  spool1.close();

  const spool2 = openSpool(dbPath);
  try {
    expect(spool2.stats().pending).toBe(3);

    // Offline attempt fails on head event; nothing lost.
    const offline = await spool2.drain({
      endpoint: "https://agent.example.test/v1/events",
      token: "secret-token",
      now: t0 + 10_000,
      baseBackoffMs: 30_000,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED secret-token");
      },
    });
    expect(offline.failed).toBe(true);
    expect(offline.delivered).toBe(0);
    expect(offline.pending).toBe(3);
    expect(offline.error).not.toContain("secret-token");
    expect(offline.error).toContain("[REDACTED]");

    // Upstream comes back after backoff expires -> replays strictly in order.
    const received: { key: string | null; auth: string | null; body: Record<string, unknown> }[] =
      [];
    const online = await spool2.drain({
      endpoint: "https://agent.example.test/v1/events",
      token: "secret-token",
      now: t0 + 50_000,
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        received.push({
          key: headers["Idempotency-Key"] ?? null,
          auth: headers.Authorization ?? null,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response("{}", { status: 200 });
      },
    });

    expect(online.failed).toBe(false);
    expect(online.delivered).toBe(3);
    expect(online.pending).toBe(0);
    expect(spool2.unreachableSince()).toBeUndefined();
    expect(received.map((r) => r.body.seq_label)).toEqual(["first", "second", "third"]);
    expect(received.map((r) => r.key)).toEqual([
      "sig:work-mac:1",
      "sig:work-mac:2",
      "sig:work-mac:3",
    ]);
    expect(received[0]?.auth).toBe("Bearer secret-token");
  } finally {
    spool2.close();
  }
});

test("unreachable upstream enforces exponential backoff and bounded spool_max_events retention", async () => {
  const root = makeRoot();
  const dbPath = spoolPath(root);
  const t0 = Date.parse("2026-06-08T15:00:00Z");

  expect(computeBackoffMs(1, 30_000, 120_000)).toBe(30_000);
  expect(computeBackoffMs(2, 30_000, 120_000)).toBe(60_000);
  expect(computeBackoffMs(3, 30_000, 120_000)).toBe(120_000);
  expect(computeBackoffMs(4, 30_000, 120_000)).toBe(120_000);

  const spool = openSpool(dbPath, { maxEvents: 3 });
  try {
    // Bounded retention: inserting 5 events into a maxEvents=3 spool drops the 2 oldest.
    for (let i = 1; i <= 5; i++) {
      spool.enqueue({ idempotency_key: `k-${i}`, n: i }, t0 + i);
    }
    expect(spool.stats().total).toBe(3);
    expect(spool.pending().map((r) => r.idempotency_key)).toEqual(["k-3", "k-4", "k-5"]);

    let calls = 0;
    const failFetch = async () => {
      calls++;
      return new Response("upstream down", { status: 503 });
    };

    // Attempt 1 at t0 + 1000 -> backoff 30s (next_retry_ms = t0 + 31_000)
    const r1 = await spool.drain({
      endpoint: "https://agent.example.test/v1/events",
      token: "tok",
      now: t0 + 1_000,
      baseBackoffMs: 30_000,
      maxBackoffMs: 120_000,
      fetchImpl: failFetch,
    });
    expect(r1.failed).toBe(true);
    expect(calls).toBe(1);
    expect(spool.pending()[0]?.attempts).toBe(1);
    expect(spool.pending()[0]?.next_retry_ms).toBe(t0 + 31_000);

    // Before backoff window expires -> deferred with 0 network calls.
    const deferred = await spool.drain({
      endpoint: "https://agent.example.test/v1/events",
      token: "tok",
      now: t0 + 15_000,
      baseBackoffMs: 30_000,
      maxBackoffMs: 120_000,
      fetchImpl: failFetch,
    });
    expect(deferred.failed).toBe(false);
    expect(deferred.deferred).toBe(3);
    expect(calls).toBe(1);

    // Attempt 2 at t0 + 31_000 -> backoff 60s (next_retry_ms = t0 + 91_000)
    await spool.drain({
      endpoint: "https://agent.example.test/v1/events",
      token: "tok",
      now: t0 + 31_000,
      baseBackoffMs: 30_000,
      maxBackoffMs: 120_000,
      fetchImpl: failFetch,
    });
    expect(calls).toBe(2);
    expect(spool.pending()[0]?.attempts).toBe(2);
    expect(spool.pending()[0]?.next_retry_ms).toBe(t0 + 91_000);

    // Attempt 3 at t0 + 91_000 -> backoff 120s (capped)
    await spool.drain({
      endpoint: "https://agent.example.test/v1/events",
      token: "tok",
      now: t0 + 91_000,
      baseBackoffMs: 30_000,
      maxBackoffMs: 120_000,
      fetchImpl: failFetch,
    });
    expect(calls).toBe(3);
    expect(spool.pending()[0]?.attempts).toBe(3);
    expect(spool.pending()[0]?.next_retry_ms).toBe(t0 + 211_000);
  } finally {
    spool.close();
  }
});

test("push mode delivers egress-scrubbed signals with node_id, deterministic tags, no trust/taint claims, and zero LLM calls", async () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00Z");

  // LLM command exits 99 if ever invoked — proves zero triage model calls in push mode.
  writeFileSync(
    join(root, "relay.yaml"),
    [
      "schema_version: 2",
      "node:",
      "  id: work-mac",
      "  egress:",
      "    default_mode: scrub_local",
      "    rules:",
      "      - sources: [slack/acme]",
      "        channels: ['#phi-blocked']",
      "        mode: block",
      "      - sources: [slack/acme]",
      "        channels: ['#ops-meta']",
      "        mode: metadata_only",
      "upstream:",
      "  mode: push",
      "  inbox_url: https://agent.example.test",
      "collectors:",
      "  github:",
      "    acme: { repos: [acme/api], events: [ready] }",
      "  slack:",
      "    acme: { url: https://acme.slack.com }",
      "standalone_triage:",
      "  llm:",
      "    agent: command",
      '    command: ["sh", "-c", "exit 99"]',
      "  categories:",
      "    ops: Ops",
      "  notify:",
      "    min_priority: normal",
      "    after_hours_min_priority: high",
    ].join("\n"),
  );

  const signals: Signal[] = [
    {
      key: "github/acme:acme/api#12:ready:2026-06-08T14:55:00Z",
      source: "acme",
      kind: "github",
      channel: "acme/api",
      stream: "acme/api#12:ready",
      ts: "1780930500",
      time: "2026-06-08T14:55:00Z",
      author: "sam",
      text: "Ready to merge: Ship spool — https://github.com/acme/api/pull/12",
      url: "https://github.com/acme/api/pull/12",
    },
    {
      key: "slack/acme:C1:1780930600.000100",
      source: "acme",
      kind: "slack",
      channel: "#eng",
      ts: "1780930600.000100",
      time: "2026-06-08T14:56:40Z",
      author: "jane.doe@clinic.example",
      text: "Check patient SSN 123-45-6789 phone (555) 234-5678",
      to: "me",
    },
    {
      key: "slack/acme:C2:1780930700.000100",
      source: "acme",
      kind: "slack",
      channel: "#ops-meta",
      ts: "1780930700.000100",
      time: "2026-06-08T14:58:20Z",
      author: "Nurse Meta",
      text: "RAW_META_SECRET MRN-987654",
    },
    {
      key: "slack/acme:C3:1780930800.000100",
      source: "acme",
      kind: "slack",
      channel: "#phi-blocked",
      ts: "1780930800.000100",
      time: "2026-06-08T15:00:00Z",
      author: "Dr. Secret",
      text: "BLOCKED_PHI_TEXT 123-45-6789",
    },
  ];

  const posted: { url: string; event: AgentInboxSignalEvent }[] = [];
  const tellCalls: string[][] = [];

  const code = await runMain({
    dryRun: false,
    root,
    now,
    env: { WATCH_RELAY_TOKEN: "test-relay-token" },
    collectors: [
      ["github/acme", async () => [signals[0]!]],
      ["slack/acme", async () => signals.slice(1)],
    ],
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
    fetchFn: async (url, init) => {
      posted.push({
        url,
        event: JSON.parse(String(init?.body ?? "{}")) as AgentInboxSignalEvent,
      });
      return new Response("{}", { status: 200 });
    },
  });

  expect(code).toBe(0);
  expect(tellCalls).toHaveLength(0);
  // Blocked channel signal dropped; 3 signals delivered to /v1/events.
  expect(posted).toHaveLength(3);
  expect(posted.every((p) => p.url === "https://agent.example.test/v1/events")).toBe(true);

  const wireText = JSON.stringify(posted);
  expect(wireText).not.toContain("123-45-6789");
  expect(wireText).not.toContain("(555) 234-5678");
  expect(wireText).not.toContain("jane.doe@clinic.example");
  expect(wireText).not.toContain("RAW_META_SECRET");
  expect(wireText).not.toContain("BLOCKED_PHI_TEXT");

  for (const { event } of posted) {
    expect(event.node_id).toBe("work-mac");
    expect(Array.isArray(event.tags)).toBe(true);
    assertNoTrustOrTaintClaim(event as unknown as Record<string, unknown>);
  }

  expect(posted[0]!.event.tags).toEqual(["github", "pr_ci_passed", "pr_ready"]);
  expect(posted[1]!.event.tags).toEqual(["mention", "slack"]);
  expect(posted[1]!.event.details).toContain("[REDACTED_SSN]");
  expect(posted[1]!.event.details).toContain("[REDACTED_PHONE]");
  expect(posted[1]!.event.author).toBe("[REDACTED_EMAIL]");
  expect(posted[2]!.event.details).toBeUndefined();
  expect(posted[2]!.event.author).toBeUndefined();
  expect(posted[2]!.event.summary).toContain("redacted on host");

  const runLog = readLastRunLog(root);
  expect(runLog.relay_mode).toBe("push");
  expect(runLog.relay_pushed).toBe(true);
  expect(runLog.spool_enqueued).toBe(3);
  expect(runLog.spool_delivered).toBe(3);
  expect(runLog.spool_pending).toBe(0);
  expect(runLog.egress_redactions).toBeGreaterThan(0);

  // Doctor check reports spool push status cleanly without leaking secrets.
  const doc = relayCheck(
    root,
    Config.parse({
      schema_version: 2,
      upstream: { mode: "push", inbox_url: "https://agent.example.test/v1/events" },
    }).upstream,
    { WATCH_RELAY_TOKEN: "super-secret" },
    now,
  );
  expect(doc.status).toBe("ok");
  expect(doc.detail).toContain("spool push https://agent.example.test/v1/events");
  expect(doc.detail).toContain("0 pending/3 delivered");
  expect(doc.detail).not.toContain("super-secret");
});

test("unreachable upstream triggers optional zero-LLM emergency Tell passthrough after window and replays on recovery", async () => {
  const root = makeRoot();
  const t0 = Date.parse("2026-06-08T15:00:00Z");

  // LLM command exits 99 if ever invoked — proves emergency passthrough uses zero LLM calls.
  writeFileSync(
    join(root, "relay.yaml"),
    [
      "schema_version: 2",
      "node:",
      "  id: home-server",
      "upstream:",
      "  mode: push",
      "  inbox_url: https://agent.example.test/v1/events",
      "  passthrough_priority: emergency",
      "  passthrough_after: 10m",
      "collectors:",
      "  weather:",
      "    home: { lat: 37.7, lon: -122.4 }",
      "standalone_triage:",
      "  llm:",
      "    agent: command",
      '    command: ["sh", "-c", "exit 99"]',
      "  categories:",
      "    hazard: Hazards",
      "  notify:",
      "    min_priority: normal",
      "    after_hours_min_priority: high",
    ].join("\n"),
  );

  const tornado: Signal = {
    key: "weather/home:alert-tornado-9",
    source: "home",
    kind: "weather",
    channel: "weather",
    ts: "1780930800",
    time: "2026-06-08T15:00:00Z",
    author: "NWS",
    text: "Extreme Immediate — Tornado Warning for County",
  };

  let upstreamUp = false;
  const deliveredEvents: AgentInboxSignalEvent[] = [];
  const tellCalls: string[][] = [];

  const fetchFn = async (_url: string, init?: RequestInit) => {
    if (!upstreamUp) return new Response("service unavailable", { status: 503 });
    deliveredEvents.push(JSON.parse(String(init?.body ?? "{}")) as AgentInboxSignalEvent);
    return new Response("{}", { status: 200 });
  };
  const notifyFn = async (argv: string[]) => {
    tellCalls.push(argv);
    return { delivered: true, detail: "exit 0" };
  };

  // Run 1 at t0: upstream down, event spooled, unreachable window (0m) < 10m -> no Tell yet.
  const c1 = await runMain({
    dryRun: false,
    root,
    now: t0,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [["weather/home", async () => [tornado]]],
    fetchFn,
    notifyFn,
  });
  expect(c1).toBe(NOOP);
  expect(tellCalls).toHaveLength(0);
  expect(readLastRunLog(root).spool_pending).toBe(1);

  // Run 2 at t0 + 11m: upstream still down past 10m window -> zero-LLM emergency Tell fires once!
  const c2 = await runMain({
    dryRun: false,
    root,
    now: t0 + 11 * 60_000,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [["weather/home", async () => [tornado]]],
    fetchFn,
    notifyFn,
  });
  expect(c2).toBe(0);
  expect(tellCalls).toHaveLength(1);
  expect(tellCalls[0]!.join(" ")).toContain("Tornado Warning");
  expect(readLastRunLog(root).spool_passthrough).toBe(1);

  // Run 3 at t0 + 15m: still down -> does NOT duplicate emergency Tell alert.
  const c3 = await runMain({
    dryRun: false,
    root,
    now: t0 + 15 * 60_000,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [["weather/home", async () => [tornado]]],
    fetchFn,
    notifyFn,
  });
  expect(c3).toBe(NOOP);
  expect(tellCalls).toHaveLength(1);

  // Run 4 at t0 + 20m: upstream recovers -> spooled emergency event replays to Agent Inbox.
  upstreamUp = true;
  const c4 = await runMain({
    dryRun: false,
    root,
    now: t0 + 20 * 60_000,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [["weather/home", async () => [tornado]]],
    fetchFn,
    notifyFn,
  });
  expect(c4).toBe(0);
  expect(deliveredEvents).toHaveLength(1);
  expect(deliveredEvents[0]!.node_id).toBe("home-server");
  expect(deliveredEvents[0]!.tags).toEqual(["weather", "weather_emergency"]);
  expect(deliveredEvents[0]!.urgency_hint).toBe("emergency");
  expect(readLastRunLog(root).spool_pending).toBe(0);
});

test("push mode can run alongside standalone triage (standalone_triage: true) for side-by-side comparison", async () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00Z");

  const triageOut = join(root, "triage-out.json");
  writeFileSync(
    triageOut,
    JSON.stringify({
      title: "Deploy check",
      summary: ["Sam asked about deploy status"],
      items: [
        {
          ids: ["m1"],
          priority: "high",
          category: "ops",
          reason: "Sam asked about deploy status in #eng",
        },
      ],
    }),
  );

  writeFileSync(
    join(root, "relay.yaml"),
    [
      "schema_version: 2",
      "node:",
      "  id: work-mac",
      "upstream:",
      "  mode: push",
      "  inbox_url: https://agent.example.test/v1/events",
      "collectors:",
      "  slack:",
      "    acme: { url: https://acme.slack.com }",
      "standalone_triage:",
      "  enabled: true",
      "  llm:",
      "    agent: command",
      `    command: ["cat", ${JSON.stringify(triageOut)}]`,
      "  categories:",
      "    ops: Ops",
      "  notify:",
      "    min_priority: normal",
      "    after_hours_min_priority: high",
    ].join("\n"),
  );

  const slackSignal: Signal = {
    key: "slack/acme:C1:1780930800.000100",
    source: "acme",
    kind: "slack",
    channel: "#eng",
    ts: "1780930800.000100",
    time: "2026-06-08T15:00:00Z",
    author: "Sam",
    text: "Is deploy green?",
    to: "me",
  };

  const posted: AgentInboxSignalEvent[] = [];
  const tellCalls: string[][] = [];

  const code = await runMain({
    dryRun: false,
    root,
    now,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [["slack/acme", async () => [slackSignal]]],
    fetchFn: async (_url, init) => {
      posted.push(JSON.parse(String(init?.body ?? "{}")) as AgentInboxSignalEvent);
      return new Response("{}", { status: 200 });
    },
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });

  expect(code).toBe(0);
  // 1) Spool push delivered to Agent Inbox
  expect(posted).toHaveLength(1);
  expect(posted[0]!.node_id).toBe("work-mac");
  expect(posted[0]!.tags).toEqual(["mention", "slack"]);
  // 2) Standalone triage ALSO ran and delivered local Tell notification
  expect(tellCalls).toHaveLength(1);
  expect(tellCalls[0]!.join(" ")).toContain("Deploy check");

  const runLog = readLastRunLog(root);
  expect(runLog.spool_delivered).toBe(1);
  expect(runLog.notified).toBe(true);
  expect(runLog.priority).toBe("high");
});

test("active agent lease with relay.inbox_url activates spool push with zero triage model calls", async () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00Z");

  writeFileSync(
    join(root, "relay.yaml"),
    [
      "schema_version: 2",
      "node:",
      "  id: work-mac",
      "upstream:",
      "  mode: pull",
      "  inbox_url: https://agent.example.test/v1/events",
      "collectors:",
      "  slack:",
      "    acme: { url: https://acme.slack.com }",
      "standalone_triage:",
      "  llm:",
      "    agent: command",
      '    command: ["sh", "-c", "exit 99"]',
      "  categories:",
      "    ops: Ops",
      "  notify:",
      "    min_priority: normal",
      "    after_hours_min_priority: high",
    ].join("\n"),
  );

  writeLease(root, { consumer: "agent", ttlMs: 15 * 60_000, now });

  const posted: AgentInboxSignalEvent[] = [];
  const code = await runMain({
    dryRun: false,
    root,
    now,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [
      [
        "slack/acme",
        async () => [
          {
            key: "slack/acme:C1:1780930800.000100",
            source: "acme",
            kind: "slack",
            channel: "#eng",
            ts: "1780930800.000100",
            time: "2026-06-08T15:00:00Z",
            author: "Sam",
            text: "Ping from Slack",
            to: "dm",
          },
        ],
      ],
    ],
    fetchFn: async (_url, init) => {
      posted.push(JSON.parse(String(init?.body ?? "{}")) as AgentInboxSignalEvent);
      return new Response("{}", { status: 200 });
    },
  });

  expect(code).toBe(0);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.tags).toEqual(["direct_message", "slack"]);
  expect(readLastRunLog(root).relay_mode).toBe("push+lease");
});

test("Herdr forwarder spools alerts in push mode with node_id, deterministic tags, and no trust/taint claims", async () => {
  const root = makeRoot();
  const stateDir = join(root, ".state");
  const nowMs = Date.parse("2026-06-08T15:00:00Z");

  const cfg = Config.parse({
    schema_version: 2,
    node: { id: "work-mac" },
    upstream: {
      mode: "push",
      inbox_url: "https://agent.example.test/v1/events",
    },
    host_tools: {
      herdr: {
        enabled: true,
        allowed_roots: [root],
        forward: {
          enabled: true,
          inbox_url: "https://agent.example.test/v1/events",
          dwell: "0s",
        },
      },
    },
  });

  let upstreamUp = false;
  const delivered: Record<string, unknown>[] = [];
  let clock = nowMs;

  const forwarder = createHerdrForwarder({
    cfg,
    stateDir,
    token: "tok",
    dwellMs: 0,
    now: () => clock,
    run: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ text: "waiting for input" }),
      stderr: "",
    }),
    fetch: (async (_url: string, init?: RequestInit) => {
      if (!upstreamUp) return new Response("down", { status: 503 });
      delivered.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    onError: () => {},
  });

  const blockedAgent: ForwarderAgentInfo = {
    name: "worker-1",
    agent: "pi",
    agent_status: "blocked",
    pane_id: "pane-7",
    cwd: root,
    focused: false,
    state_change_seq: 1,
  };

  await forwarder.start();
  try {
    // Emit while upstream is down -> persisted in .state/spool.sqlite
    await forwarder.reconcile([blockedAgent]);
    expect(delivered).toHaveLength(0);
    expect(existsSync(join(stateDir, "spool.sqlite"))).toBe(true);

    // Advance past backoff, bring upstream up, emit resolved -> both replay in order!
    clock = nowMs + 60_000;
    upstreamUp = true;
    await forwarder.reconcile([{ ...blockedAgent, agent_status: "working", state_change_seq: 2 }]);

    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.kind).toBe("blocked");
    expect(delivered[0]!.node_id).toBe("work-mac");
    expect(delivered[0]!.tags).toEqual(["agent_blocked", "herdr"]);
    assertNoTrustOrTaintClaim(delivered[0]!);

    expect(delivered[1]!.kind).toBe("resolved");
    expect(delivered[1]!.node_id).toBe("work-mac");
    expect(delivered[1]!.tags).toEqual(["agent_resolved", "herdr"]);
    assertNoTrustOrTaintClaim(delivered[1]!);
  } finally {
    forwarder.stop();
  }
});

test("deriveSignalTags and deriveSignalUrgency produce deterministic factual tags and urgency hints", () => {
  const ciFailed: Signal = {
    key: "github/acme:acme/api#9:ci_failed:2026-06-08",
    source: "acme",
    kind: "github",
    channel: "acme/api",
    stream: "acme/api#9:ci_failed",
    ts: "1780930800",
    time: "2026-06-08T15:00:00Z",
    author: "github",
    text: "CI failed: Fix auth (tests)",
  };
  expect(deriveSignalTags(ciFailed)).toEqual(["github", "pr_ci_failed"]);
  expect(deriveSignalUrgency(ciFailed)).toBe("normal");

  const built = buildSignalEventWithEgress(ciFailed, { nodeId: "work-mac" });
  expect(built.event?.node_id).toBe("work-mac");
  expect(built.event?.tags).toEqual(["github", "pr_ci_failed"]);
  assertNoTrustOrTaintClaim(built.event as unknown as Record<string, unknown>);
});

test("push-only mode forwards ready-to-merge signals, due follow-ups, and loud triggers to Agent Inbox without calling tell", async () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00Z");

  writeFileSync(
    join(root, "relay.yaml"),
    [
      "schema_version: 2",
      "node:",
      "  id: work-mac",
      "upstream:",
      "  mode: push",
      "  inbox_url: https://agent.example.test/v1/events",
      "collectors:",
      "  github:",
      "    prs: { repos: [acme/api] }",
      "  slack:",
      "    acme: { url: https://acme.slack.com }",
      "  linear:",
      "    acme: {}",
      "standalone_triage:",
      "  enabled: false",
      "  triggers:",
      "    deploy-verify:",
      "      when: { sources: [slack/acme], text: now on staging }",
      "      quiet: false",
      "      consume: true",
      '      run: "true"',
    ].join("\n"),
  );

  // Seed one due open follow-up in .state/followups.json (Linear anchor still listed as unread).
  const linearAsk: Signal = {
    key: "linear/acme:ENG-7:comment:1",
    source: "acme",
    kind: "linear",
    channel: "ENG-7",
    ts: "1780920000",
    time: new Date(now - 3 * 3_600_000).toISOString(),
    author: "Sam",
    text: "Can you review the design doc?",
    to: "me",
  };
  mkdirSync(join(root, ".state"), { recursive: true });
  writeFileSync(
    join(root, ".state", "followups.json"),
    JSON.stringify({
      loop1: {
        opened: new Date(now - 3 * 3_600_000).toISOString(),
        next: new Date(now - 60_000).toISOString(),
        reminded: [],
        priority: "normal",
        ask: "Sam asked for review on design doc",
        who: "Sam",
        where: "ENG-7",
        anchors: [linearAsk],
      },
    }),
  );
  // Mark linearAsk as already seen so it is in `all` (still unread) without being `fresh`.
  writeFileSync(
    join(root, ".state", "cursors.json"),
    JSON.stringify({ "linear/acme": { "ENG-7": "1780920000" } }),
  );

  const readyPr: Signal = {
    key: "github/prs:acme/api#42:ready:2026-06-08",
    source: "prs",
    kind: "github",
    channel: "acme/api",
    stream: "acme/api#42:ready",
    ts: "1780930800",
    time: "2026-06-08T15:00:00Z",
    author: "github",
    text: "Ready to merge: Ship feature",
    url: "https://github.com/acme/api/pull/42",
  };
  const stagingSignal: Signal = {
    key: "slack/acme:C2:1780930801.000100",
    source: "acme",
    kind: "slack",
    channel: "#deploys",
    ts: "1780930801.000100",
    time: "2026-06-08T15:00:01Z",
    author: "deploy-bot",
    text: "Release now on staging",
    to: "me",
    bot: true,
  };

  const posted: Record<string, unknown>[] = [];
  const tellCalls: string[][] = [];

  const code = await runMain({
    dryRun: false,
    root,
    now,
    env: { WATCH_RELAY_TOKEN: "tok" },
    collectors: [
      ["github/prs", async () => [readyPr]],
      ["slack/acme", async () => [stagingSignal]],
      ["linear/acme", async () => [linearAsk]],
    ],
    fetchFn: async (_url, init) => {
      posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    },
    notifyFn: async (argv) => {
      tellCalls.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });

  expect(code).toBe(0);
  expect(tellCalls).toHaveLength(0);
  const readyEv = posted.find((e) => e.kind === "signal" && e.source_kind === "github");
  expect(readyEv).toMatchObject({
    kind: "signal",
    node_id: "work-mac",
    source_kind: "github",
    tags: ["github", "pr_ci_passed", "pr_ready"],
  });

  const triggerEv = posted.find((e) => e.project === "trigger");
  expect(triggerEv).toMatchObject({
    kind: "update",
    node_id: "work-mac",
    tags: ["watch", "trigger"],
    summary: "Triggers: deploy-verify",
  });

  const followupEv = posted.find((e) => e.project === "followups");
  expect(followupEv).toMatchObject({
    kind: "update",
    node_id: "work-mac",
    tags: ["watch", "followups"],
    summary: "Still open: 1 follow-up",
  });
  expect(String(followupEv!.details)).toContain("Sam asked for review on design doc");

  // Follow-up reminded array advanced so it does not re-remind immediately on the next run.
  const updatedLedger = JSON.parse(readFileSync(join(root, ".state", "followups.json"), "utf8"));
  expect(updatedLedger.loop1.reminded).toHaveLength(1);
});
