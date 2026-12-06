import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type Followups, ledgerPath } from "./followups";
import { type Inbox, inboxPath, writeInbox } from "./inbox";
import { readState, writeState } from "./signal";
import { appendRunLog } from "./stats";
import { createWatchServer, parseWatchMcpArgs } from "./watch-mcp";

const NOW = Date.parse("2026-06-10T15:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

async function connectWatch(opts: { primary: string; readOnly?: boolean; now?: () => number }) {
  const server = createWatchServer(opts);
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
  copyFileSync(resolve(import.meta.dir, "..", "triage.yaml"), join(dir, "triage.yaml"));
  writeFileSync(
    join(dir, "triage.local.yaml"),
    [
      "sources:",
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

test("parseWatchMcpArgs parses primary dir, --read-only, and rejects unknown flags", () => {
  expect(parseWatchMcpArgs([], "/default")).toEqual({ primary: "/default", readOnly: false });
  expect(parseWatchMcpArgs(["/repo", "--read-only"], "/default")).toEqual({
    primary: "/repo",
    readOnly: true,
  });
  expect(parseWatchMcpArgs(["--read-only"], "/default")).toEqual({
    primary: "/default",
    readOnly: true,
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
