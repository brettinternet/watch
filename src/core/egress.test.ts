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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Config } from "./config";
import { egressCheck } from "../triage/doctor";
import {
  DEIDENTIFICATION_PROMPT,
  resolveEgressMode,
  resolveSlackSearchMode,
  scrubText,
} from "./egress";
import { type Followups, ledgerPath } from "../triage/followups";
import { type Inbox, inboxPath, writeInbox } from "../triage/inbox";
import { writeLease } from "./lease";
import { agentArgv, buildPrompt, toJsonSchema, triageSchema } from "../triage/llm";
import { parseMainArgs, runMain } from "../triage/main";
import {
  type RelayFollowups,
  relayFollowupsPath,
  type RelayInbox,
  relayInboxPath,
  type RelaySnapshotPayload,
} from "./relay";
import { createRelayServer } from "../relay-server";
import { type McpAuditEntry, mcpAuditPath } from "./relay-mcp";
import { readState, type Signal, writeState } from "../collectors/signal";
import type { RunLog } from "../triage/stats";

const dirs: string[] = [];
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-egress-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const SYNTHETIC_PHI = {
  ssn: "123-45-6789",
  mrn: "MRN-987654",
  patientId: "PAT-442211",
  dob: "DOB: 1984-03-15",
  phone: "(555) 234-5678",
  email: "jane.doe@clinic.example",
  address: "742 Evergreen Terrace Apt 4B",
  custom: "HOSP-112233",
};

function assertZeroSyntheticPhi(serialized: string, extraNeedles: string[] = []): void {
  for (const needle of [...Object.values(SYNTHETIC_PHI), ...extraNeedles]) {
    expect(serialized).not.toContain(needle);
  }
}

test("relay.egress config parses default_mode, rules, custom_patterns, and resolves ordered first-match & fail-closed search", () => {
  const parsed = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "fyi" },
    notify: {},
    relay: {
      enabled: true,
      egress: {
        default_mode: "scrub_local",
        rules: [
          { sources: ["slack/work"], channels: ["#phi-raw"], mode: "block" },
          { sources: ["slack/work"], channels: ["ops-phi"], mode: "metadata_only" },
          { mcp_tools: ["hum_*"], mode: "block" },
          { sources: ["weather/home"], mode: "allow" },
        ],
        custom_patterns: [
          "HOSP-\\d{6}",
          { name: "chart", pattern: "CHART-\\d{5}" },
          { pattern: "ACCT-\\d{4}", placeholder: "[REDACTED_ACCT]" },
        ],
      },
    },
  });

  const egress = parsed.relay!.egress!;
  expect(egress.default_mode).toBe("scrub_local");
  expect(egress.rules).toHaveLength(4);
  expect(egress.custom_patterns).toHaveLength(3);
  expect(egress.custom_patterns[0]!.placeholder).toBe("[REDACTED_CUSTOM]");
  expect(egress.custom_patterns[1]!.placeholder).toBe("[REDACTED_CHART]");
  expect(egress.custom_patterns[2]!.placeholder).toBe("[REDACTED_ACCT]");

  // Ordered rule resolution
  expect(resolveEgressMode(egress, { kind: "slack", source: "work", channel: "#phi-raw" })).toBe(
    "block",
  );
  expect(resolveEgressMode(egress, { kind: "slack", source: "work", channel: "#ops-phi" })).toBe(
    "metadata_only",
  );
  expect(resolveEgressMode(egress, { kind: "slack", source: "work", channel: "#eng" })).toBe(
    "scrub_local",
  );
  expect(resolveEgressMode(egress, { kind: "weather", source: "home", channel: "weather" })).toBe(
    "allow",
  );
  expect(resolveEgressMode(egress, { mcpTool: "hum_read" })).toBe("block");
  expect(resolveEgressMode(egress, { mcpTool: "bl_list" })).toBe("scrub_local");

  // Unfiltered workspace-wide slack_search fails closed because #phi-raw is blocked in slack/work
  expect(resolveSlackSearchMode(egress, "work")).toBe("block");
  // Scoped slack_search on an allowed/scrubbed channel uses that channel's mode
  expect(resolveSlackSearchMode(egress, "work", "#eng")).toBe("scrub_local");
  expect(resolveSlackSearchMode(egress, "work", "#ops-phi")).toBe("metadata_only");

  // Rejects rule without any matcher
  expect(() =>
    Config.parse({
      version: 1,
      llm: {},
      categories: { fyi: "fyi" },
      notify: {},
      relay: {
        egress: {
          rules: [{ mode: "block" }],
        },
      },
    }),
  ).toThrow();

  // Rejects invalid regex in custom_patterns
  expect(() =>
    Config.parse({
      version: 1,
      llm: {},
      categories: { fyi: "fyi" },
      notify: {},
      relay: {
        egress: {
          custom_patterns: ["[unclosed"],
        },
      },
    }),
  ).toThrow();
});

test("scrub_local injects local LLM de-identification instructions for both claude and pi runners", () => {
  const root = makeRoot();
  const signal: Signal = {
    key: "slack/work:#eng:1780930800.000100",
    source: "work",
    kind: "slack",
    channel: "#eng",
    ts: "1780930800.000100",
    time: "2026-06-08T15:00:00Z",
    author: "Sam",
    text: "Please check patient intake queue",
  };
  const schema = toJsonSchema(triageSchema(["fyi"]));

  for (const agent of ["claude", "pi"] as const) {
    const cfgScrub = Config.parse({
      version: 1,
      llm: { agent },
      categories: { fyi: "fyi" },
      notify: {},
      relay: { egress: { default_mode: "scrub_local" } },
    });
    const promptScrub = buildPrompt(root, cfgScrub, [signal], schema);
    expect(promptScrub).toContain(DEIDENTIFICATION_PROMPT);
    expect(agentArgv(cfgScrub.llm, schema)[0]).toBe(agent);

    const cfgAllow = Config.parse({
      version: 1,
      llm: { agent },
      categories: { fyi: "fyi" },
      notify: {},
      relay: { egress: { default_mode: "allow" } },
    });
    const promptAllow = buildPrompt(root, cfgAllow, [signal], schema);
    expect(promptAllow).not.toContain(DEIDENTIFICATION_PROMPT);
  }
});

test("scrubText deterministically redacts SSN, MRN/patient ID, DOB, phone, email, address, and custom_patterns with zero raw PHI leaks", () => {
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "fyi" },
    notify: {},
    relay: {
      egress: {
        default_mode: "scrub_local",
        custom_patterns: [{ name: "hosp", pattern: "HOSP-\\d{6}" }],
      },
    },
  });
  const raw = [
    `Patient ${SYNTHETIC_PHI.custom} (${SYNTHETIC_PHI.mrn}, ${SYNTHETIC_PHI.patientId})`,
    `SSN ${SYNTHETIC_PHI.ssn}, ${SYNTHETIC_PHI.dob}`,
    `Contact ${SYNTHETIC_PHI.email} or ${SYNTHETIC_PHI.phone}`,
    `Lives at ${SYNTHETIC_PHI.address}`,
    "PR acme/api#42 at 2026-06-08T15:00:00Z https://github.com/acme/api/pull/42",
  ].join("\n");

  const res = scrubText(raw, cfg.relay!.egress);
  assertZeroSyntheticPhi(res.text);
  expect(res.text).toContain("[REDACTED_HOSP]");
  expect(res.text).toContain("[REDACTED_ID]");
  expect(res.text).toContain("[REDACTED_SSN]");
  expect(res.text).toContain("[REDACTED_DOB]");
  expect(res.text).toContain("[REDACTED_EMAIL]");
  expect(res.text).toContain("[REDACTED_PHONE]");
  expect(res.text).toContain("[REDACTED_ADDRESS]");
  // Preserves operational identifiers
  expect(res.text).toContain("acme/api#42");
  expect(res.text).toContain("2026-06-08T15:00:00Z");
  expect(res.text).toContain("https://github.com/acme/api/pull/42");
  expect(res.redactions).toBeGreaterThanOrEqual(8);
  expect(res.byType.custom).toBe(1);
  expect(res.byType.ssn).toBe(1);
  expect(res.byType.dob).toBe(1);
  expect(res.byType.email).toBe(1);
  expect(res.byType.phone).toBe(1);
  expect(res.byType.address).toBe(1);
});

test("outbound relay pushes and atomic 0600 relay-inbox.json / relay-followups.json strictly contain post-egress payloads with zero raw PHI", async () => {
  const root = makeRoot();
  mkdirSync(join(root, ".state"), { recursive: true });
  writeFileSync(
    join(root, "triage.yaml"),
    [
      "version: 1",
      "llm:",
      "  agent: claude",
      "categories:",
      "  ops: Ops",
      "  review: Review",
      "notify:",
      "  min_priority: low",
      "  after_hours_min_priority: low",
      "sources:",
      "  slack:",
      "    work: {}",
      "  github:",
      "    acme: { repos: [acme/api], events: [review] }",
      "relay:",
      "  enabled: true",
      "  url: http://192.0.2.10:8765/v1/watch/snapshot",
      "  token_env: WATCH_RELAY_TOKEN",
      "  triage_mode: deterministic_only",
      "  egress:",
      "    default_mode: scrub_local",
      "    rules:",
      "      - sources: [slack/work]",
      "        channels: ['#phi-blocked']",
      "        mode: block",
      "      - sources: [slack/work]",
      "        channels: ['#ops-meta']",
      "        mode: metadata_only",
      "    custom_patterns:",
      "      - name: hosp",
      "        pattern: 'HOSP-\\d{6}'",
    ].join("\n"),
  );

  const now = Date.parse("2026-06-08T15:00:00.000Z");
  writeLease(root, { ttlMs: 900_000, passthroughPriority: "emergency", consumer: "agent", now });

  // Seed an open follow-up with synthetic PHI in ask (one blocked, one metadata_only, one scrub_local)
  const seededFollowups: Followups = {
    "loop-blocked": {
      ask: `Blocked patient ${SYNTHETIC_PHI.ssn} SECRET_BLOCKED_MARKER`,
      priority: "high",
      anchors: [
        {
          key: "slack/work:#phi-blocked:1780930000.000100",
          kind: "slack",
          source: "work",
          channel: "#phi-blocked",
          ts: "1780930000.000100",
        },
      ],
      opened: "2026-06-08T14:00:00.000Z",
      next: "2026-06-08T18:00:00.000Z",
      reminded: [],
    },
    "loop-meta": {
      ask: `Meta-only patient ${SYNTHETIC_PHI.mrn} SECRET_META_MARKER`,
      priority: "high",
      anchors: [
        {
          key: "slack/work:#ops-meta:1780930000.000200",
          kind: "slack",
          source: "work",
          channel: "#ops-meta",
          ts: "1780930000.000200",
        },
      ],
      opened: "2026-06-08T14:00:00.000Z",
      next: "2026-06-08T18:00:00.000Z",
      reminded: [],
    },
    "loop-scrub": {
      ask: `Call ${SYNTHETIC_PHI.email} at ${SYNTHETIC_PHI.phone} for ${SYNTHETIC_PHI.custom}`,
      priority: "normal",
      anchors: [
        {
          key: "slack/work:#eng:1780930000.000300",
          kind: "slack",
          source: "work",
          channel: "#eng",
          ts: "1780930000.000300",
        },
      ],
      opened: "2026-06-08T14:00:00.000Z",
      next: "2026-06-08T18:00:00.000Z",
      reminded: [],
    },
  };
  writeState(ledgerPath(root), seededFollowups);

  const slackSignals: Signal[] = [
    {
      key: "slack/work:#phi-blocked:1780930800.000100",
      source: "work",
      kind: "slack",
      channel: "#phi-blocked",
      ts: "1780930800.000100",
      time: "2026-06-08T15:00:00Z",
      author: "Dr. Secret",
      text: `SECRET_BLOCKED_TEXT SSN ${SYNTHETIC_PHI.ssn}`,
      url: "https://work.slack.com/archives/C_BLK/p1",
    },
    {
      key: "slack/work:#ops-meta:1780930800.000200",
      source: "work",
      kind: "slack",
      channel: "#ops-meta",
      ts: "1780930800.000200",
      time: "2026-06-08T15:00:00Z",
      author: "Nurse Meta",
      text: `SECRET_META_TEXT ${SYNTHETIC_PHI.mrn} at ${SYNTHETIC_PHI.address}`,
      url: "https://work.slack.com/archives/C_META/p2",
      floor: "high",
    },
    {
      key: "slack/work:#eng:1780930800.000300",
      source: "work",
      kind: "slack",
      channel: "#eng",
      ts: "1780930800.000300",
      time: "2026-06-08T15:00:00Z",
      author: SYNTHETIC_PHI.email,
      text: `RAW_SIGNAL_BODY_MUST_DROP ${SYNTHETIC_PHI.custom} ${SYNTHETIC_PHI.phone} ${SYNTHETIC_PHI.dob}`,
      url: "https://work.slack.com/archives/C_ENG/p3",
    },
  ];

  let pushedPayload: RelaySnapshotPayload | undefined;
  await runMain({
    dryRun: false,
    root,
    now,
    env: { WATCH_RELAY_TOKEN: "relay-secret-token" },
    collectors: [
      ["slack/work", async () => slackSignals],
      ["github/acme", async () => []],
    ],
    pushFn: async (_relay, payload) => {
      pushedPayload = payload;
      return { ok: true, status: 200 };
    },
    notifyFn: async () => ({ delivered: true, detail: "exit 0" }),
  });

  // Local inbox.json stays intact on host (0600)
  const localInbox = readState<Inbox>(inboxPath(root));
  expect(localInbox.items).toHaveLength(3);
  expect(statSync(inboxPath(root)).mode & 0o777).toBe(0o600);

  // Outbound relay-inbox.json & relay-followups.json are 0600 and strictly post-egress
  expect(statSync(relayInboxPath(root)).mode & 0o777).toBe(0o600);
  expect(statSync(relayFollowupsPath(root)).mode & 0o777).toBe(0o600);
  const relayInboxRaw = readFileSync(relayInboxPath(root), "utf8");
  const relayFollowupsRaw = readFileSync(relayFollowupsPath(root), "utf8");
  const pushedRaw = JSON.stringify(pushedPayload);

  const forbidden = [
    "SECRET_BLOCKED_TEXT",
    "SECRET_BLOCKED_MARKER",
    "SECRET_META_TEXT",
    "SECRET_META_MARKER",
    "Nurse Meta",
    "Dr. Secret",
  ];
  assertZeroSyntheticPhi(relayInboxRaw, forbidden);
  assertZeroSyntheticPhi(relayFollowupsRaw, forbidden);
  assertZeroSyntheticPhi(pushedRaw, forbidden);

  const relayInbox = JSON.parse(relayInboxRaw) as RelayInbox;
  // Blocked item omitted -> only ops-meta and eng remain
  expect(relayInbox.items).toHaveLength(2);
  const metaItem = relayInbox.items.find((i) => i.channel === "#ops-meta")!;
  expect(metaItem).toBeDefined();
  expect(metaItem.source).toBe("slack/work");
  expect(metaItem.url).toBe("https://work.slack.com/archives/C_META/p2");
  expect(metaItem.reason).toBe(
    "High-priority item in #ops-meta (redacted on host; inspect locally)",
  );
  expect(metaItem.signals[0]!.text).toBeUndefined();
  expect(metaItem.signals[0]!.author).toBeUndefined();

  const scrubItem = relayInbox.items.find((i) => i.signals[0]!.channel === "#eng")!;
  expect(scrubItem).toBeDefined();
  // signals[].text is ALWAYS stripped under scrub_local
  expect(scrubItem.signals[0]!.text).toBeUndefined();
  expect(scrubItem.signals[0]!.author).toBe("[REDACTED_EMAIL]");
  expect(scrubItem.reason).toContain("[REDACTED_HOSP]");

  const relayFollowups = JSON.parse(relayFollowupsRaw) as RelayFollowups;
  expect(relayFollowups.open["loop-blocked"]).toBeUndefined();
  expect(relayFollowups.open["loop-meta"]?.ask).toBe(
    "High-priority follow-up in #ops-meta (redacted on host; inspect locally)",
  );
  expect(relayFollowups.open["loop-scrub"]?.ask).toContain("[REDACTED_EMAIL]");
  expect(relayFollowups.open["loop-scrub"]?.ask).toContain("[REDACTED_PHONE]");
  expect(relayFollowups.open["loop-scrub"]?.ask).toContain("[REDACTED_HOSP]");

  // Run log records egress redaction count
  const runLines = readFileSync(join(root, ".state", "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const lastLog = JSON.parse(runLines.at(-1)!) as RunLog;
  expect(lastLog.egress_redactions).toBeGreaterThan(0);
});

test("relay MCP enforces egress boundary on watch tools, Slack reads, and proxied MCP tools with audit redaction counts", async () => {
  const root = makeRoot();
  const stateDir = join(root, ".state");
  mkdirSync(join(stateDir, "slack", "work"), { recursive: true });
  writeFileSync(
    join(stateDir, "slack", "work", "channels_cache_v2.json"),
    JSON.stringify([
      { id: "C_BLK", name: "#phi-blocked" },
      { id: "C_META", name: "#ops-meta" },
      { id: "C_ENG", name: "#eng" },
    ]),
  );

  writeFileSync(
    join(root, "triage.yaml"),
    [
      "version: 1",
      "llm: {}",
      "categories:",
      "  ops: Ops",
      "notify: {}",
      "sources:",
      "  slack:",
      "    work: {}",
      "relay:",
      "  enabled: true",
      "  mcp:",
      "    proxies:",
      "      bl:",
      "        command: ['echo']",
      "        allow_tools: ['list']",
      "      hum:",
      "        command: ['echo']",
      "        allow_tools: ['read']",
      "  egress:",
      "    default_mode: scrub_local",
      "    rules:",
      "      - sources: [slack/work]",
      "        channels: ['#phi-blocked']",
      "        mode: block",
      "      - sources: [slack/work]",
      "        channels: ['#ops-meta']",
      "        mode: metadata_only",
      "      - mcp_tools: ['hum_*']",
      "        mode: block",
      "    custom_patterns:",
      "      - name: hosp",
      "        pattern: 'HOSP-\\d{6}'",
    ].join("\n"),
  );

  const now = Date.parse("2026-06-08T15:00:00.000Z");
  const inbox: Inbox = {
    items: [
      {
        key: "item-blocked",
        at: "2026-06-08T14:30:00.000Z",
        priority: "high",
        category: "ops",
        reason: `Blocked ${SYNTHETIC_PHI.ssn} SECRET_BLOCKED`,
        notified: true,
        actions: [],
        signals: [
          {
            key: "slack/work:#phi-blocked:1780930000.1",
            kind: "slack",
            source: "work",
            channel: "#phi-blocked",
            ts: "1780930000.1",
            author: "Dr. Block",
            time: "2026-06-08T14:30:00.000Z",
            text: `RAW_BLOCKED ${SYNTHETIC_PHI.ssn}`,
          },
        ],
      },
      {
        key: "item-meta",
        at: "2026-06-08T14:35:00.000Z",
        priority: "high",
        category: "ops",
        reason: `Meta ${SYNTHETIC_PHI.mrn} SECRET_META`,
        notified: true,
        actions: [],
        signals: [
          {
            key: "slack/work:#ops-meta:1780930000.2",
            kind: "slack",
            source: "work",
            channel: "#ops-meta",
            ts: "1780930000.2",
            author: "Nurse Meta",
            time: "2026-06-08T14:35:00.000Z",
            url: "https://work.slack.com/archives/C_META/p2",
            text: `RAW_META ${SYNTHETIC_PHI.mrn}`,
          },
        ],
      },
      {
        key: "item-scrub",
        at: "2026-06-08T14:40:00.000Z",
        priority: "normal",
        category: "ops",
        reason: `Follow up with ${SYNTHETIC_PHI.email} on ${SYNTHETIC_PHI.custom}`,
        notified: true,
        actions: [],
        signals: [
          {
            key: "slack/work:#eng:1780930000.3",
            kind: "slack",
            source: "work",
            channel: "#eng",
            ts: "1780930000.3",
            author: SYNTHETIC_PHI.email,
            time: "2026-06-08T14:40:00.000Z",
            text: `RAW_SCRUB_SIGNAL_TEXT ${SYNTHETIC_PHI.phone}`,
          },
        ],
      },
    ],
    skipped: [],
  };
  writeInbox(inboxPath(root), inbox);

  let slackCalls = 0;
  let proxyCalls = 0;

  const fakeSlackClient = {
    callTool: async () => {
      slackCalls++;
      return {
        content: [
          {
            type: "text",
            text: `Thread reply: patient ${SYNTHETIC_PHI.custom}, SSN ${SYNTHETIC_PHI.ssn}, call ${SYNTHETIC_PHI.phone}`,
          },
        ],
      };
    },
    close: async () => {},
  } as unknown as Client;

  const fakeProxyClient = {
    callTool: async () => {
      proxyCalls++;
      return {
        content: [
          {
            type: "text",
            text: `Task note: email ${SYNTHETIC_PHI.email}, ${SYNTHETIC_PHI.dob}, ${SYNTHETIC_PHI.address}`,
          },
        ],
      };
    },
    close: async () => {},
  } as unknown as Client;

  const handle = createRelayServer({
    primary: root,
    now: () => now,
    env: {
      SLACK_WORK_XOXP_TOKEN: "xoxp-fake-token",
    },
    connectSlack: async () => fakeSlackClient,
    connectProxy: async () => fakeProxyClient,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1" });
  await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. inbox_recent: omits blocked, redacts metadata_only, strips signals[].text & scrubs scrub_local
    const recentRes = await client.callTool({ name: "inbox_recent", arguments: { days: 7 } });
    const recentText = (recentRes.content as { type: string; text: string }[])[0]!.text;
    assertZeroSyntheticPhi(recentText, [
      "SECRET_BLOCKED",
      "SECRET_META",
      "RAW_SCRUB_SIGNAL_TEXT",
      "Nurse Meta",
    ]);
    const recentData = JSON.parse(recentText) as {
      items: { key: string; signals: { text?: string }[] }[];
    };
    expect(recentData.items.map((i) => i.key)).toEqual(["item-scrub", "item-meta"]);
    expect(recentData.items[0]!.signals[0]!.text).toBeUndefined();

    // 2. inbox_get refuses blocked item with egress_blocked
    const blockedItemRes = await client.callTool({
      name: "inbox_get",
      arguments: { key: "item-blocked" },
    });
    expect(blockedItemRes.isError).toBe(true);
    expect((blockedItemRes.content as { type: string; text: string }[])[0]!.text).toContain(
      "egress_blocked",
    );

    // 3. slack_history refused for blocked and metadata_only (including by channel ID reverse lookup!)
    const histBlocked = await client.callTool({
      name: "slack_history",
      arguments: { source: "work", channel_id: "C_BLK" },
    });
    expect(histBlocked.isError).toBe(true);
    expect((histBlocked.content as { type: string; text: string }[])[0]!.text).toContain(
      "egress_blocked",
    );

    const histMeta = await client.callTool({
      name: "slack_history",
      arguments: { source: "work", channel_id: "C_META" },
    });
    expect(histMeta.isError).toBe(true);
    expect((histMeta.content as { type: string; text: string }[])[0]!.text).toContain(
      "egress_blocked",
    );

    // 4. slack_thread refused for metadata_only item_key
    const threadMeta = await client.callTool({
      name: "slack_thread",
      arguments: { item_key: "item-meta" },
    });
    expect(threadMeta.isError).toBe(true);
    expect((threadMeta.content as { type: string; text: string }[])[0]!.text).toContain(
      "egress_blocked",
    );

    // 5. unfiltered slack_search fails closed when workspace contains blocked/metadata_only channels
    const searchAll = await client.callTool({
      name: "slack_search",
      arguments: { source: "work", search_query: "patient" },
    });
    expect(searchAll.isError).toBe(true);
    expect((searchAll.content as { type: string; text: string }[])[0]!.text).toContain(
      "egress_blocked",
    );

    // None of the refused Slack calls ever hit the underlying Slack client!
    expect(slackCalls).toBe(0);

    // 6. slack_history on scrub_local channel (#eng) succeeds and scrubs all PHI
    const histEng = await client.callTool({
      name: "slack_history",
      arguments: { source: "work", channel_id: "C_ENG" },
    });
    expect(histEng.isError).toBeFalsy();
    expect(slackCalls).toBe(1);
    const histEngText = (histEng.content as { type: string; text: string }[])[0]!.text;
    assertZeroSyntheticPhi(histEngText);
    expect(histEngText).toContain("[REDACTED_HOSP]");
    expect(histEngText).toContain("[REDACTED_SSN]");
    expect(histEngText).toContain("[REDACTED_PHONE]");

    // 7. Proxied MCP tool blocked by mcp_tools rule fails closed without spawning proxy
    const humRes = await client.callTool({ name: "hum_read", arguments: {} });
    expect(humRes.isError).toBe(true);
    expect((humRes.content as { type: string; text: string }[])[0]!.text).toContain(
      "egress_blocked",
    );
    expect(proxyCalls).toBe(0);

    // 8. Proxied MCP tool under scrub_local runs and scrubs PHI, logging redactions to mcp-audit.jsonl
    const blRes = await client.callTool({ name: "bl_list", arguments: {} });
    expect(blRes.isError).toBeFalsy();
    expect(proxyCalls).toBe(1);
    const blText = (blRes.content as { type: string; text: string }[])[0]!.text;
    assertZeroSyntheticPhi(blText);
    expect(blText).toContain("[REDACTED_EMAIL]");
    expect(blText).toContain("[REDACTED_DOB]");
    expect(blText).toContain("[REDACTED_ADDRESS]");

    const auditLines = readFileSync(mcpAuditPath(stateDir), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as McpAuditEntry);
    const blAudit = auditLines.find((a) => a.server === "bl" && a.tool === "list");
    expect(blAudit?.ok).toBe(true);
    expect(blAudit?.egress_mode).toBe("scrub_local");
    expect(blAudit?.redactions).toBeGreaterThanOrEqual(3);
    const humAudit = auditLines.find((a) => a.server === "hum" && a.tool === "read");
    expect(humAudit?.ok).toBe(false);
    expect(humAudit?.egress_mode).toBe("block");
  } finally {
    await client.close();
    await handle.close();
  }
});

test("doctor egressCheck reports active policy and --dry-run --egress-preview prints exact post-egress payload", async () => {
  expect(egressCheck(undefined)).toEqual({
    status: "ok",
    detail: "default_mode allow · 0 rules (not configured)",
  });

  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "fyi" },
    notify: {},
    relay: {
      enabled: true,
      egress: {
        default_mode: "scrub_local",
        rules: [
          { sources: ["slack/work"], channels: ["#phi"], mode: "block" },
          { mcp_tools: ["hum_*"], mode: "block" },
        ],
        custom_patterns: ["HOSP-\\d{6}"],
      },
    },
  });
  expect(egressCheck(cfg.relay)).toEqual({
    status: "ok",
    detail: "default_mode scrub_local · 2 rules, 1 custom pattern",
  });

  expect(parseMainArgs(["--dry-run", "--egress-preview"])).toEqual({
    dryRun: true,
    json: false,
    egressPreview: true,
  });
  expect(parseMainArgs(["--dry-run", "--json", "--egress-preview"])).toEqual({
    dryRun: true,
    json: true,
    egressPreview: true,
  });

  // End-to-end --dry-run --json --egress-preview emits exact filtered RelaySnapshotPayload on stdout
  const root = makeRoot();
  writeFileSync(
    join(root, "triage.yaml"),
    [
      "version: 1",
      "llm: {}",
      "categories:",
      "  review: PR reviews",
      "notify:",
      "  min_priority: normal",
      "sources:",
      "  github:",
      "    acme: { repos: [acme/api], events: [review] }",
      "relay:",
      "  enabled: true",
      "  egress:",
      "    default_mode: scrub_local",
    ].join("\n"),
  );

  const captured: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    captured.push(args.map(String).join(" "));
  };
  try {
    await runMain({
      dryRun: true,
      json: true,
      egressPreview: true,
      root,
      now: Date.parse("2026-06-08T15:00:00.000Z"),
      collectors: [
        [
          "github/acme",
          async () => [
            {
              key: "github/acme:acme/api#99:review:2026-06-08T15:00:00Z",
              source: "acme",
              kind: "github",
              channel: "acme/api",
              stream: "acme/api#99:review",
              ts: "1780930800",
              time: "2026-06-08T15:00:00Z",
              author: SYNTHETIC_PHI.email,
              text: `Review requested: Fix intake for ${SYNTHETIC_PHI.ssn} (${SYNTHETIC_PHI.phone}) — https://github.com/acme/api/pull/99`,
              url: "https://github.com/acme/api/pull/99",
            },
          ],
        ],
      ],
    });
  } finally {
    console.log = origLog;
  }

  expect(captured).toHaveLength(1);
  const rawJson = captured[0]!;
  assertZeroSyntheticPhi(rawJson);
  const preview = JSON.parse(rawJson) as RelaySnapshotPayload;
  expect(preview.version).toBe(1);
  expect(preview.items).toHaveLength(1);
  expect(preview.items[0]!.signals[0]!.text).toBeUndefined();
  expect(preview.items[0]!.signals[0]!.author).toBe("[REDACTED_EMAIL]");
  expect(preview.items[0]!.reason).toContain("[REDACTED_SSN]");
  expect(preview.items[0]!.reason).toContain("[REDACTED_PHONE]");
  // Dry-run does not write relay export artifacts
  expect(existsSync(relayInboxPath(root))).toBe(false);
  expect(existsSync(relayFollowupsPath(root))).toBe(false);
});
