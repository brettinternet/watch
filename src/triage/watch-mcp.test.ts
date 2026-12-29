import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { AgendaResult, FetchAgendaOptions } from "./agenda";
import { type Followups, ledgerPath } from "./followups";
import { type Inbox, inboxPath, writeInbox } from "./inbox";
import { readState, writeState } from "../collectors/signal";
import type { FetchStandupOptions, StandupJson } from "./standup";
import { appendRunLog } from "./stats";
import {
  createWatchServer,
  parseWatchMcpArgs,
  rewriteSlackOutputChannels,
  type SlackConnector,
  slackReadOnlyEnv,
  WATCH_SLACK_READ_ONLY_TOOLS,
} from "./watch-mcp";

const NOW = Date.parse("2026-06-10T15:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

async function connectWatch(opts: Parameters<typeof createWatchServer>[0]) {
  const server = createWatchServer({ env: {}, ...opts });
  const client = new Client({ name: "watch-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((c) => c.text ?? "").join("\n");
}

function seedPrimary(): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-mcp-test-"));
  const stateDir = join(dir, ".state");
  mkdirSync(stateDir, { recursive: true });
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(
    join(dir, "relay.local.yaml"),
    [
      "collectors:",
      "  slack:",
      "    acme: {}",
      "  github:",
      "    acme:",
      "      repos: [acme/api, acme/web]",
      "  weather:",
      "    home:",
      "      lat: 37.7749",
      "      lon: -122.4194",
      "  traffic:",
      "    commute:",
      "      url: https://511.example.test",
      "      areas:",
      "        - lat: 37.7749",
      "          lon: -122.4194",
      "          km: 10",
    ].join("\n"),
  );

  const inbox: Inbox = {
    items: [
      {
        key: "item-incident",
        at: hoursAgo(2),
        priority: "high",
        category: "incident",
        reason: "Prod 502s on acme/api after deploy",
        notified: true,
        actions: ["investigate"],
        research: {
          findings: "Deploy 14:02 broke auth middleware",
          next_action: "Revert PR #1234",
          links: ["https://github.com/acme/api/pull/1234"],
        },
        signals: [
          {
            key: "slack/acme:#incidents:1700000100.000100",
            kind: "slack",
            source: "acme",
            channel: "#incidents",
            ts: "1700000100.000100",
            thread: "1700000050.000100",
            author: "Pat",
            time: hoursAgo(2),
            to: "me",
            url: "https://acme.slack.com/archives/C1/p1700000100000100",
            text: "Why are 502s spiking on api?",
          },
        ],
      },
      {
        key: "item-fyi",
        at: hoursAgo(6),
        priority: "low",
        category: "fyi",
        reason: "Weekly release notes posted",
        notified: false,
        actions: [],
        signals: [
          {
            key: "github/acme:acme/web#88:1",
            kind: "github",
            source: "acme",
            channel: "acme/web",
            ts: "1700000000",
            author: "Sam",
            time: hoursAgo(6),
            url: "https://github.com/acme/web/pull/88",
            text: "Release v2.1",
          },
        ],
      },
    ],
    skipped: [
      {
        at: hoursAgo(3),
        key: "slack/acme:#random:1700000090.000100",
        kind: "slack",
        source: "acme",
        channel: "#random",
        ts: "1700000090.000100",
        author: "Lee",
        time: hoursAgo(3),
        reason: "dropped_by_llm",
      },
    ],
  };
  writeInbox(inboxPath(dir), inbox);

  const followups: Followups = {
    abc123def456: {
      ask: "Sam · acme/api#42: review auth fix",
      priority: "high",
      anchors: [
        {
          key: "github/acme:acme/api#42:review:1",
          kind: "github",
          source: "acme",
          channel: "acme/api",
          stream: "acme/api#42:review",
          ts: "1700000000",
        },
      ],
      prs: ["github:acme/api#42"],
      url: "https://github.com/acme/api/pull/42",
      opened: hoursAgo(5),
      next: hoursAgo(1),
      reminded: [],
    },
    def999aaa111: {
      ask: "Pat · @pat: approve budget doc",
      priority: "normal",
      anchors: [
        {
          key: "slack/acme:@pat:1700000010.000100",
          kind: "slack",
          source: "acme",
          channel: "@pat",
          ts: "1700000010.000100",
          to: "dm",
        },
      ],
      opened: hoursAgo(8),
      next: hoursAgo(4),
      reminded: [],
      closed: { at: hoursAgo(1), reason: "replied in Slack" },
    },
  };
  writeState(ledgerPath(dir), followups);

  appendRunLog(
    join(stateDir, "runs.jsonl"),
    {
      at: hoursAgo(1),
      exit: 0,
      new: 2,
      notified: true,
      priority: "high",
      sources: { "slack/acme": 2, "github/acme": 1 },
    },
    { now: NOW },
  );
  writeState(join(stateDir, "owners.json"), {
    at: hoursAgo(4),
    repos: ["acme/api", "acme/web"],
    login: "brett",
    teams: ["@acme/platform"],
    owned: { "acme/api": ["/src/auth/*"] },
  });
  writeState(join(stateDir, "collected.json"), {
    "slack/acme": hoursAgo(1),
    "github/acme": hoursAgo(1),
  });
  writeState(join(stateDir, "source-failures.json"), {
    "weather/home": 1,
  });
  writeState(join(stateDir, "pause.json"), {
    until: new Date(NOW + 3_600_000).toISOString(),
    mode: "after_hours",
    reason: "deep work",
    setAt: hoursAgo(1),
  });

  return dir;
}

test("parseWatchMcpArgs parses primary dir, --read-only, --no-slack, and rejects unknown flags", () => {
  expect(parseWatchMcpArgs([], "/default")).toEqual({
    primary: "/default",
    readOnly: false,
    noSlack: false,
  });
  expect(parseWatchMcpArgs(["/repo", "--read-only"], "/default")).toEqual({
    primary: "/repo",
    readOnly: true,
    noSlack: false,
  });
  expect(parseWatchMcpArgs(["--read-only", "--no-slack"], "/default")).toEqual({
    primary: "/default",
    readOnly: true,
    noSlack: true,
  });
  expect(parseWatchMcpArgs(["--no-slack", "/repo"], "/default")).toEqual({
    primary: "/repo",
    readOnly: false,
    noSlack: true,
  });
  expect("error" in parseWatchMcpArgs(["--unknown"], "/default")).toBe(true);
});

test("watch MCP server exposes all tools and serves inbox, followups, stats, owners, and status", async () => {
  const primary = seedPrimary();
  const conn = await connectWatch({ primary, now: () => NOW });
  try {
    const { tools } = await conn.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "followups_dismiss",
      "followups_list",
      "followups_snooze",
      "inbox_get",
      "inbox_recent",
      "owners_info",
      "standup_report",
      "stats_summary",
      "status",
    ]);

    // inbox_recent with filters
    const recent = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "inbox_recent",
          arguments: { min_priority: "normal", include_skipped: true, source: "slack/acme" },
        }),
      ),
    );
    expect(recent.items.map((i: { key: string }) => i.key)).toEqual(["item-incident"]);
    expect(recent.skipped).toHaveLength(0); // skipped has no priority, filtered out by min_priority

    const recentAll = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "inbox_recent",
          arguments: { include_skipped: true },
        }),
      ),
    );
    expect(recentAll.items).toHaveLength(2);
    expect(recentAll.skipped).toHaveLength(1);

    // inbox_get returns full record with research & signal previews, and errors on missing key
    const got = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "inbox_get",
          arguments: { key: "item-incident" },
        }),
      ),
    );
    expect(got.research.next_action).toBe("Revert PR #1234");
    expect(got.signals[0].text).toBe("Why are 502s spiking on api?");
    expect(got.signals[0].thread).toBe("1700000050.000100");

    const missing = await conn.client.callTool({
      name: "inbox_get",
      arguments: { key: "does-not-exist" },
    });
    expect(missing.isError).toBe(true);

    // followups_list filters by status, repo, source
    const openOnly = JSON.parse(
      textOf(
        await conn.client.callTool({ name: "followups_list", arguments: { repo: "acme/api" } }),
      ),
    );
    expect(openOnly.count).toBe(1);
    expect(openOnly.followups[0].id).toBe("abc123def456");

    const allFollowups = JSON.parse(
      textOf(await conn.client.callTool({ name: "followups_list", arguments: { status: "all" } })),
    );
    expect(allFollowups.count).toBe(2);

    // followups_snooze and followups_dismiss mutate .state/followups.json
    const snoozed = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "followups_snooze",
          arguments: { id: "abc123", for: "4h" },
        }),
      ),
    );
    expect(snoozed.snoozed).toBe(new Date(NOW + 4 * 3_600_000).toISOString());

    const badDuration = await conn.client.callTool({
      name: "followups_snooze",
      arguments: { id: "abc123", for: "forever" },
    });
    expect(badDuration.isError).toBe(true);

    const dismissed = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "followups_dismiss",
          arguments: { id: "abc123" },
        }),
      ),
    );
    expect(dismissed.closed).toEqual({ at: new Date(NOW).toISOString(), reason: "dismissed" });
    const persisted = readState<Followups>(ledgerPath(primary));
    expect(persisted.abc123def456?.closed?.reason).toBe("dismissed");

    // stats_summary
    const stats = JSON.parse(
      textOf(await conn.client.callTool({ name: "stats_summary", arguments: { days: 7 } })),
    );
    expect(stats.runs).toMatchObject({ total: 1, notified: 1, newSignals: 2 });

    // owners_info exposes identity, source IDs, and repos with NO coordinates or secrets
    const ownersRaw = textOf(await conn.client.callTool({ name: "owners_info", arguments: {} }));
    expect(ownersRaw).not.toContain("37.7749");
    expect(ownersRaw).not.toContain("-122.4194");
    expect(ownersRaw).not.toContain('"lat"');
    expect(ownersRaw).not.toContain('"lon"');
    expect(ownersRaw).not.toContain("511.example.test");
    const owners = JSON.parse(ownersRaw);
    expect(owners).toEqual({
      login: "brett",
      teams: ["@acme/platform"],
      owned: { "acme/api": ["/src/auth/*"] },
      refreshedAt: hoursAgo(4),
      sources: ["slack/acme", "github/acme", "weather/home", "traffic/commute"],
      repos: ["acme/api", "acme/web"],
    });

    // status summarizes health and active pause state
    const st = JSON.parse(textOf(await conn.client.callTool({ name: "status", arguments: {} })));
    expect(st.lastRun).toMatchObject({ exit: 0, new: 2, notified: true });
    expect(st.openFollowups).toBe(0); // dismissed abc123def456 above
    expect(st.collected).toMatchObject({ "slack/acme": hoursAgo(1) });
    expect(st.sourceFailures).toEqual({ "weather/home": 1 });
    expect(st.pause).toMatchObject({ mode: "after_hours", reason: "deep work" });
  } finally {
    await conn.close();
    rmSync(primary, { recursive: true, force: true });
  }
});

test("watch MCP server omits mutation tools under --read-only and ignores expired pause", async () => {
  const primary = seedPrimary();
  writeState(join(primary, ".state", "pause.json"), {
    until: hoursAgo(1), // already expired
    mode: "all",
    setAt: hoursAgo(3),
  });
  const conn = await connectWatch({ primary, readOnly: true, now: () => NOW });
  try {
    const { tools } = await conn.client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "followups_list",
      "inbox_get",
      "inbox_recent",
      "owners_info",
      "standup_report",
      "stats_summary",
      "status",
    ]);
    expect(names).not.toContain("followups_dismiss");
    expect(names).not.toContain("followups_snooze");

    const st = JSON.parse(textOf(await conn.client.callTool({ name: "status", arguments: {} })));
    expect(st.openFollowups).toBe(1);
    expect(st.pause).toBeNull();
  } finally {
    await conn.close();
    rmSync(primary, { recursive: true, force: true });
  }
});

type RecordedCall = { source: string; tool: string; args: Record<string, unknown> };

function fakeSlackConnector(opts?: { failFirst?: Set<string> }) {
  const connects: { source: string; env: Record<string, string> }[] = [];
  const calls: RecordedCall[] = [];
  const closed: string[] = [];
  const failFirst = opts?.failFirst ?? new Set<string>();

  const connectSlack: SlackConnector = async (source, env) => {
    connects.push({ source, env });
    if (failFirst.has(source)) {
      failFirst.delete(source);
      throw new Error(`startup failed for ${source}`);
    }
    const fake = {
      callTool: async ({
        name,
        arguments: args,
      }: {
        name: string;
        arguments: Record<string, unknown>;
      }) => {
        calls.push({ source, tool: name, args });
        return {
          content: [{ type: "text", text: JSON.stringify({ source, tool: name, args }) }],
        };
      },
      close: async () => {
        closed.push(source);
      },
    };
    return fake as unknown as Client;
  };

  return { connectSlack, connects, calls, closed };
}

test("Slack tools are gated by tokens, --no-slack, and WATCH_MCP_SLACK=false", async () => {
  const primary = seedPrimary();
  const envWithToken = { SLACK_ACME_XOXP_TOKEN: "xoxp-acme" };
  try {
    // --no-slack omits Slack tools even when tokens exist
    const noSlackFlag = await connectWatch({
      primary,
      noSlack: true,
      env: envWithToken,
      now: () => NOW,
    });
    try {
      const { tools } = await noSlackFlag.client.listTools();
      expect(tools.some((t) => t.name.startsWith("slack_"))).toBe(false);
      expect(tools.some((t) => t.name === "status")).toBe(true);
    } finally {
      await noSlackFlag.close();
    }

    // WATCH_MCP_SLACK=false omits Slack tools even when tokens exist
    const noSlackEnv = await connectWatch({
      primary,
      env: { ...envWithToken, WATCH_MCP_SLACK: "false" },
      now: () => NOW,
    });
    try {
      const { tools } = await noSlackEnv.client.listTools();
      expect(tools.some((t) => t.name.startsWith("slack_"))).toBe(false);
    } finally {
      await noSlackEnv.close();
    }

    // With tokens and Slack enabled, all 6 read-only Slack tools are registered without connecting eagerly
    const fake = fakeSlackConnector();
    const enabled = await connectWatch({
      primary,
      env: envWithToken,
      now: () => NOW,
      connectSlack: fake.connectSlack,
    });
    try {
      const { tools } = await enabled.client.listTools();
      expect(
        tools
          .filter((t) => t.name.startsWith("slack_"))
          .map((t) => t.name)
          .sort(),
      ).toEqual([
        "slack_channels",
        "slack_history",
        "slack_search",
        "slack_thread",
        "slack_unreads",
        "slack_users",
      ]);
      // Non-Slack tools work without ever starting slack-mcp-server
      await enabled.client.callTool({ name: "status", arguments: {} });
      expect(fake.connects).toHaveLength(0);
    } finally {
      await enabled.close();
    }
  } finally {
    rmSync(primary, { recursive: true, force: true });
  }
});

test("multi-workspace routing, lazy startup, retry after failed start, and read-only env enforcement", async () => {
  const primary = seedPrimary();
  writeFileSync(
    join(primary, "relay.local.yaml"),
    [
      "collectors:",
      "  slack:",
      "    acme: {}",
      "    beta: {}",
      "    gamma: {}",
      "  github:",
      "    acme:",
      "      repos: [acme/api]",
    ].join("\n"),
  );
  // acme has NO tokens; beta and gamma have tokens (beta is first active -> default)
  const env: Record<string, string> = {
    SLACK_BETA_XOXP_TOKEN: "xoxp-beta",
    SLACK_BETA_ENABLED_TOOLS: "all",
    SLACK_BETA_ADD_MESSAGE_TOOL: "true",
    SLACK_BETA_REACTION_TOOL: "true",
    SLACK_BETA_MARK_TOOL: "true",
    SLACK_BETA_ATTACHMENT_TOOL: "true",
    SLACK_GAMMA_XOXP_TOKEN: "xoxp-gamma",
  };
  const fake = fakeSlackConnector({ failFirst: new Set(["beta"]) });
  const conn = await connectWatch({
    primary,
    env,
    now: () => NOW,
    connectSlack: fake.connectSlack,
  });
  try {
    // Still lazy at startup
    expect(fake.connects).toHaveLength(0);

    // First call to beta fails startup, evicts cached promise, and next call retries and succeeds
    const failed = await conn.client.callTool({
      name: "slack_users",
      arguments: { query: "pat" },
    });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("startup failed for beta");
    expect(fake.connects).toHaveLength(1);

    const retried = JSON.parse(
      textOf(await conn.client.callTool({ name: "slack_users", arguments: { query: "pat" } })),
    );
    expect(retried).toEqual({ source: "beta", tool: "users_search", args: { query: "pat" } });
    expect(fake.connects).toHaveLength(2);

    // Subsequent call to default (beta) reuses existing client
    const unreads = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_unreads",
          arguments: { channel_types: "dm" },
        }),
      ),
    );
    expect(unreads).toEqual({
      source: "beta",
      tool: "conversations_unreads",
      args: { channel_types: "dm" },
    });
    expect(fake.connects).toHaveLength(2);

    // Explicit source routes to gamma with isolated tokens
    const channels = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_channels",
          arguments: { source: "gamma", limit: 25 },
        }),
      ),
    );
    expect(channels).toEqual({
      source: "gamma",
      tool: "channels_list",
      args: { channel_types: "public_channel,private_channel", limit: 25 },
    });
    expect(fake.connects).toHaveLength(3);

    // Exercise slack_history and slack_search
    const hist = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_history",
          arguments: { channel_id: "C999", limit: 20, cursor: "cur1" },
        }),
      ),
    );
    expect(hist).toEqual({
      source: "beta",
      tool: "conversations_history",
      args: { channel_id: "C999", limit: "20", cursor: "cur1" },
    });

    const search = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_search",
          arguments: {
            source: "gamma",
            search_query: "outage",
            filter_in_channel: "#incidents",
            filter_users_from: "@pat",
            filter_date_after: "2026-06-01",
            limit: 10,
          },
        }),
      ),
    );
    expect(search).toEqual({
      source: "gamma",
      tool: "conversations_search_messages",
      args: {
        search_query: "outage",
        filter_in_channel: "#incidents",
        filter_users_from: "@pat",
        filter_date_after: "2026-06-01",
        limit: 10,
      },
    });

    // Unknown source lists configured workspaces
    const unknown = await conn.client.callTool({
      name: "slack_unreads",
      arguments: { source: "nope" },
    });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain('unknown Slack source "nope"');
    expect(textOf(unknown)).toContain("acme, beta, gamma");

    // Configured workspace without tokens errors clearly
    const missingTokens = await conn.client.callTool({
      name: "slack_unreads",
      arguments: { source: "acme" },
    });
    expect(missingTokens.isError).toBe(true);
    expect(textOf(missingTokens)).toContain('Slack source "acme" has no tokens configured');

    // Read-only enforcement: SLACK_MCP_ENABLED_TOOLS is locked and write gates are stripped
    const betaEnv = fake.connects.find((c) => c.source === "beta")!.env;
    expect(betaEnv.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-beta");
    expect(betaEnv.SLACK_MCP_ENABLED_TOOLS).toBe(WATCH_SLACK_READ_ONLY_TOOLS);
    expect(betaEnv.SLACK_MCP_ENABLED_TOOLS).not.toContain("conversations_add_message");
    expect(betaEnv.SLACK_MCP_ENABLED_TOOLS).not.toContain("reactions_add");
    expect(betaEnv.SLACK_MCP_ENABLED_TOOLS).not.toContain("conversations_mark");
    expect(betaEnv.SLACK_MCP_ADD_MESSAGE_TOOL).toBeUndefined();
    expect(betaEnv.SLACK_MCP_REACTION_TOOL).toBeUndefined();
    expect(betaEnv.SLACK_MCP_MARK_TOOL).toBeUndefined();
    expect(betaEnv.SLACK_MCP_ATTACHMENT_TOOL).toBeUndefined();

    const gammaEnv = fake.connects.find((c) => c.source === "gamma")!.env;
    expect(gammaEnv.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-gamma");
    expect(gammaEnv.SLACK_MCP_ENABLED_TOOLS).toBe(WATCH_SLACK_READ_ONLY_TOOLS);

    // Direct helper check
    const roEnv = slackReadOnlyEnv("beta", env, join(primary, ".state"));
    expect(roEnv.SLACK_MCP_ENABLED_TOOLS).toBe(WATCH_SLACK_READ_ONLY_TOOLS);
  } finally {
    await conn.close();
    rmSync(primary, { recursive: true, force: true });
  }
  expect(fake.closed.sort()).toEqual(["beta", "gamma"]);
});

test("slack_thread resolves inbox item_key, signal_key (inbox/skipped/followups), and explicit channel_id/thread_ts", async () => {
  const primary = seedPrimary();
  const slackCache = join(primary, ".state", "slack", "acme");
  mkdirSync(slackCache, { recursive: true });
  writeFileSync(
    join(slackCache, "channels_cache_v2.json"),
    JSON.stringify([
      { id: "C1", name: "#incidents" },
      { id: "C2", name: "#random" },
      { id: "D9", name: "@pat", im: true },
    ]),
  );
  const fake = fakeSlackConnector();
  const conn = await connectWatch({
    primary,
    env: { SLACK_ACME_XOXP_TOKEN: "xoxp-acme" },
    now: () => NOW,
    connectSlack: fake.connectSlack,
  });
  try {
    // 1. Resolve via inbox item_key (maps #incidents -> C1 and uses thread root ts)
    const byItem = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_thread",
          arguments: { item_key: "item-incident" },
        }),
      ),
    );
    expect(byItem).toEqual({
      source: "acme",
      tool: "conversations_replies",
      args: { channel_id: "C1", thread_ts: "1700000050.000100", limit: "100" },
    });

    // 2. Resolve via skipped signal_key (maps #random -> C2 and falls back to ts)
    const bySkipped = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_thread",
          arguments: { signal_key: "slack/acme:#random:1700000090.000100" },
        }),
      ),
    );
    expect(bySkipped).toEqual({
      source: "acme",
      tool: "conversations_replies",
      args: { channel_id: "C2", thread_ts: "1700000090.000100", limit: "100" },
    });

    // 3. Resolve via followup anchor signal_key (maps @pat -> D9)
    const byFollowup = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_thread",
          arguments: { signal_key: "slack/acme:@pat:1700000010.000100" },
        }),
      ),
    );
    expect(byFollowup).toEqual({
      source: "acme",
      tool: "conversations_replies",
      args: { channel_id: "D9", thread_ts: "1700000010.000100", limit: "100" },
    });

    // 4. Explicit channel_id + thread_ts + custom limit
    const explicit = JSON.parse(
      textOf(
        await conn.client.callTool({
          name: "slack_thread",
          arguments: { channel_id: "C42", thread_ts: "1700000999.000100", limit: 25 },
        }),
      ),
    );
    expect(explicit).toEqual({
      source: "acme",
      tool: "conversations_replies",
      args: { channel_id: "C42", thread_ts: "1700000999.000100", limit: "25" },
    });

    // 5. Validation errors: mixing lookup & explicit, missing args, non-Slack item
    const mixed = await conn.client.callTool({
      name: "slack_thread",
      arguments: { item_key: "item-incident", channel_id: "C1", thread_ts: "1700000050.000100" },
    });
    expect(mixed.isError).toBe(true);

    const empty = await conn.client.callTool({ name: "slack_thread", arguments: {} });
    expect(empty.isError).toBe(true);

    const nonSlack = await conn.client.callTool({
      name: "slack_thread",
      arguments: { item_key: "item-fyi" },
    });
    expect(nonSlack.isError).toBe(true);
    expect(textOf(nonSlack)).toContain("has no Slack signals");
  } finally {
    await conn.close();
    rmSync(primary, { recursive: true, force: true });
  }
});

test("calendar_agenda is registered only when direct Slack web API is allowed and forwards date/source", async () => {
  const primary = seedPrimary();
  try {
    // Disabled when SLACK_ACME_DIRECT_WEB_API=false
    const blocked = await connectWatch({
      primary,
      env: {
        SLACK_ACME_XOXC_TOKEN: "xoxc-test",
        SLACK_ACME_XOXD_TOKEN: "xoxd-test",
        SLACK_ACME_DIRECT_WEB_API: "false",
      },
      now: () => NOW,
    });
    try {
      const { tools } = await blocked.client.listTools();
      expect(tools.some((t) => t.name === "calendar_agenda")).toBe(false);
    } finally {
      await blocked.close();
    }

    // Enabled when xoxc/xoxd direct web API is allowed
    const seen: FetchAgendaOptions[] = [];
    const enabled = await connectWatch({
      primary,
      env: {
        SLACK_ACME_XOXC_TOKEN: "xoxc-test",
        SLACK_ACME_XOXD_TOKEN: "xoxd-test",
      },
      now: () => NOW,
      fetchAgenda: async (opts) => {
        seen.push(opts);
        return {
          date: opts.date ?? "2026-06-10",
          sources: [opts.source ?? "acme"],
          meetings: [
            {
              title: "Architecture review",
              start: new Date("2026-06-15T16:00:00Z"),
              end: new Date("2026-06-15T17:00:00Z"),
              calendar: "me@example.com",
              response: "Yes",
              source: opts.source ?? "acme",
            },
          ],
        };
      },
    });
    try {
      const { tools } = await enabled.client.listTools();
      expect(tools.some((t) => t.name === "calendar_agenda")).toBe(true);
      const res = JSON.parse(
        textOf(
          await enabled.client.callTool({
            name: "calendar_agenda",
            arguments: { date: "2026-06-15", source: "acme" },
          }),
        ),
      );
      expect(res).toMatchObject({
        date: "2026-06-15",
        sources: ["acme"],
        count: 1,
      });
      expect(res.meetings[0]).toMatchObject({
        title: "Architecture review",
        calendar: "me@example.com",
        response: "Yes",
      });
      expect(seen[0]?.date).toBe("2026-06-15");
      expect(seen[0]?.source).toBe("acme");
    } finally {
      await enabled.close();
    }

    // Read-only omits calendar_create_event and calendar_delete_event while keeping calendar_agenda
    const ro = await connectWatch({
      primary,
      readOnly: true,
      env: {
        SLACK_ACME_XOXC_TOKEN: "xoxc-test",
        SLACK_ACME_XOXD_TOKEN: "xoxd-test",
      },
      now: () => NOW,
    });
    try {
      const { tools } = await ro.client.listTools();
      expect(tools.some((t) => t.name === "calendar_agenda")).toBe(true);
      expect(tools.some((t) => t.name === "calendar_create_event")).toBe(false);
      expect(tools.some((t) => t.name === "calendar_delete_event")).toBe(false);
    } finally {
      await ro.close();
    }

    // Writable exposes calendar_create_event and calendar_delete_event and forwards args
    const rw = await connectWatch({
      primary,
      env: {
        SLACK_ACME_XOXC_TOKEN: "xoxc-test",
        SLACK_ACME_XOXD_TOKEN: "xoxd-test",
      },
      now: () => NOW,
      createCalendarEvent: async (opts) => ({
        id: "EVT_1",
        source: opts.source ?? "acme",
        date: opts.date,
        title: opts.title,
        startTime: opts.startTime,
        durationMinutes: opts.durationMinutes ?? 30,
        createdAt: new Date(NOW).toISOString(),
      }),
      deleteCalendarEvent: async (opts) => ({
        deleted: true,
        event: {
          id: opts.id,
          source: opts.source ?? "acme",
          date: "2026-06-15",
          title: "Design sync",
          startTime: "10:00",
          durationMinutes: 30,
          createdAt: new Date(NOW).toISOString(),
        },
      }),
    });
    try {
      const { tools } = await rw.client.listTools();
      expect(tools.some((t) => t.name === "calendar_create_event")).toBe(true);
      expect(tools.some((t) => t.name === "calendar_delete_event")).toBe(true);

      const created = JSON.parse(
        textOf(
          await rw.client.callTool({
            name: "calendar_create_event",
            arguments: {
              title: "Design sync",
              date: "2026-06-15",
              start_time: "10:00",
              duration_minutes: 60,
              source: "acme",
            },
          }),
        ),
      );
      expect(created).toMatchObject({ id: "EVT_1", title: "Design sync", durationMinutes: 60 });

      const deleted = JSON.parse(
        textOf(
          await rw.client.callTool({
            name: "calendar_delete_event",
            arguments: { id: "EVT_1", source: "acme" },
          }),
        ),
      );
      expect(deleted).toMatchObject({ deleted: true, event: { id: "EVT_1" } });
    } finally {
      await rw.close();
    }
  } finally {
    rmSync(primary, { recursive: true, force: true });
  }
});

test("standup_report is read-only, defaults ignore_work_hours to true, and forwards overrides", async () => {
  const primary = seedPrimary();
  const seen: FetchStandupOptions[] = [];
  const conn = await connectWatch({
    primary,
    now: () => NOW,
    fetchStandup: async (opts) => {
      seen.push(opts);
      return {
        status: "ok",
        title: "Standup: Tue, Jun 9",
        done: ["Merged api#1 Fix"],
        now: [],
        failed: [],
      };
    },
  });
  try {
    const { tools } = await conn.client.listTools();
    expect(tools.find((t) => t.name === "standup_report")).toBeDefined();
    const res = JSON.parse(
      textOf(await conn.client.callTool({ name: "standup_report", arguments: {} })),
    );
    expect(res).toMatchObject({ status: "ok", done: ["Merged api#1 Fix"] });
    await conn.client.callTool({
      name: "standup_report",
      arguments: { ignore_work_hours: false },
    });
    expect(seen.map((o) => o.ignoreWorkHours)).toEqual([true, false]);
    expect(seen[0]?.root).toBe(primary);
    expect(seen[0]?.now?.getTime()).toBe(NOW);
  } finally {
    await conn.close();
    rmSync(primary, { recursive: true, force: true });
  }
});

test("watch-mcp serves server/discover and 2026-07-28 requests alongside legacy 2025-era clients", async () => {
  const primary = seedPrimary();
  const watchScript = resolve(import.meta.dir, "watch-mcp.ts");
  const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

  try {
    // Modern 2026-07-28
    const modernClient = new Client(
      { name: "watch-2026-test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const modernTransport = new StdioClientTransport({
      command: process.execPath,
      args: [watchScript, primary, "--no-slack"],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await modernClient.connect(modernTransport, { timeout: 10_000 });
      const discovered = modernClient.getDiscoverResult();
      expect(modernClient.getServerVersion()?.name).toBe("watch");
      expect(discovered?.supportedVersions).toContain("2026-07-28");

      const res = await modernClient.callTool({ name: "status", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(textOf(res))).toHaveProperty("openFollowups");
    } finally {
      await modernClient.close().catch(() => {});
    }

    // Legacy 2025-era
    const legacyClient = new Client(
      { name: "watch-legacy-test", version: "1" },
      { versionNegotiation: { mode: "legacy" } },
    );
    const legacyTransport = new StdioClientTransport({
      command: process.execPath,
      args: [watchScript, primary, "--no-slack"],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await legacyClient.connect(legacyTransport, { timeout: 10_000 });
      expect(legacyClient.getServerVersion()?.name).toBe("watch");
      const res = await legacyClient.callTool({ name: "status", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(textOf(res))).toHaveProperty("openFollowups");
    } finally {
      await legacyClient.close().catch(() => {});
    }
  } finally {
    rmSync(primary, { recursive: true, force: true });
  }
});

test("Slack MCP tools rewrite raw channel IDs and channel markup in CSV output while preserving non-CSV text", async () => {
  const primary = seedPrimary();
  const slackCache = join(primary, ".state", "slack", "acme");
  mkdirSync(slackCache, { recursive: true });
  writeFileSync(
    join(slackCache, "channels_cache_v2.json"),
    JSON.stringify([
      { id: "C01INCIDENT", name: "#incidents" },
      { id: "D09PATDM01", name: "@pat", im: true },
    ]),
  );

  const csvConnector: SlackConnector = async () =>
    ({
      callTool: async ({ name }: { name: string }) => {
        if (name === "conversations_search_messages") {
          return {
            content: [
              {
                type: "text",
                text: [
                  "MsgID,Channel,UserName,Text",
                  '100.1,C01INCIDENT,pat,"escalated from <#C01INCIDENT> and <#C99NEW|deploys>"',
                  "100.2,C08UNCACHED (#launches),sam,ready",
                ].join("\n"),
              },
            ],
          };
        }
        if (name === "conversations_unreads") {
          return {
            content: [
              {
                type: "text",
                text: [
                  "Note: xoxp token notice",
                  "ChannelID,ChannelName,UnreadCount",
                  "C01INCIDENT,,3",
                  "D09PATDM01,D09PATDM01,1",
                ].join("\n"),
              },
            ],
          };
        }
        return { content: [{ type: "text", text: "No messages found" }] };
      },
      close: async () => {},
    }) as unknown as Client;

  const conn = await connectWatch({
    primary,
    env: { SLACK_ACME_XOXP_TOKEN: "xoxp-acme" },
    connectSlack: csvConnector,
  });
  try {
    const searchOut = textOf(
      await conn.client.callTool({
        name: "slack_search",
        arguments: { source: "acme", search_query: "escalated" },
      }),
    );
    expect(searchOut).toContain("#incidents");
    expect(searchOut).toContain("#launches");
    expect(searchOut).toContain("escalated from #incidents and #deploys");
    expect(searchOut).not.toContain("C01INCIDENT");
    expect(searchOut).not.toContain("C08UNCACHED");

    const unreadsOut = textOf(
      await conn.client.callTool({ name: "slack_unreads", arguments: { source: "acme" } }),
    );
    expect(unreadsOut).toStartWith("Note: xoxp token notice\n");
    expect(unreadsOut).toContain("C01INCIDENT,#incidents,3");
    expect(unreadsOut).toContain("D09PATDM01,@pat,1");

    const plainOut = textOf(
      await conn.client.callTool({
        name: "slack_history",
        arguments: { source: "acme", channel_id: "C01INCIDENT" },
      }),
    );
    expect(plainOut).toBe("No messages found");

    // Non-CSV JSON remains untouched
    expect(rewriteSlackOutputChannels('{"channel_id":"C01INCIDENT"}', [])).toBe(
      '{"channel_id":"C01INCIDENT"}',
    );
  } finally {
    await conn.close();
    rmSync(primary, { recursive: true, force: true });
  }
});
