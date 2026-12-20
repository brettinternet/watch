import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Replies, ReplyRecord } from "../triage/actions";
import { Config } from "./config";
import { draftsPath, readDrafts, writeDrafts } from "../triage/drafts";
import { type Followups, ledgerPath } from "../triage/followups";
import { slackActionEnv } from "./relay-actions";
import { createRelayServer } from "../relay-server";
import { type McpAuditEntry, mcpAuditPath } from "./relay-mcp";
import { readState, writeState } from "../collectors/signal";
import type { SlackConnector } from "../triage/watch-mcp";

const BASE_CONFIG = {
  schema_version: 2 as const,
};

const DRAFT_ONLY_TOOLS = [
  "draft_list",
  "draft_stage",
  "draft_discard",
  "followup_dismiss",
  "followup_snooze",
  "slack_mark_read",
] as const;

const SCOPED_WRITE_ONLY_TOOLS = [
  "draft_send",
  "slack_reply_item",
  "slack_react_item",
  "github_comment_item",
  "linear_comment_item",
  "jira_comment_item",
] as const;

const ALL_ACTION_TOOLS = [...DRAFT_ONLY_TOOLS, ...SCOPED_WRITE_ONLY_TOOLS] as const;

const dirs: string[] = [];
function seedPrimary(localConfig: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-relay-actions-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".state"), { recursive: true });
  copyFileSync(resolve(import.meta.dir, "../..", "relay.yaml"), join(dir, "relay.yaml"));
  writeFileSync(join(dir, "relay.local.yaml"), JSON.stringify(localConfig));
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((c) => c.text ?? "").join("\n");
}

function readAudit(dir: string): McpAuditEntry[] {
  const path = mcpAuditPath(join(dir, ".state"));
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as McpAuditEntry);
}

async function connectTestClient(handle: ReturnType<typeof createRelayServer>) {
  const client = new Client({ name: "relay-actions-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([handle.server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

function fakeSlackClient(
  onCall: (name: string, args: Record<string, unknown>) => Promise<string> | string,
): Client {
  return {
    callTool: async ({
      name,
      arguments: args,
    }: {
      name: string;
      arguments?: Record<string, unknown>;
    }) => ({
      content: [{ type: "text", text: await onCall(name, args ?? {}) }],
    }),
    close: async () => {},
  } as unknown as Client;
}

const TEST_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin",
  HOME: process.env.HOME ?? "/tmp",
  SLACK_ACME_XOXP_TOKEN: "xoxp-acme-secret-token",
  SLACK_CORP_XOXP_TOKEN: "xoxp-corp-secret-token",
  SLACK_ACME_XOXC_TOKEN: "xoxc-acme-secret-token",
  SLACK_ACME_XOXD_TOKEN: "xoxd-acme-secret-token",
  SLACK_ACME_USER_AGENT: "Slack/4.0",
  SLACK_ACME_CUSTOM_TLS: "true",
  GITHUB_TOKEN: "ghp-github-secret-token",
  LINEAR_ACME_API_KEY: "lin-acme-secret-key",
  JIRA_ACME_EMAIL: "me@acme.test",
  JIRA_ACME_API_TOKEN: "jira-acme-secret-token",
  PUSHOVER_TOKEN: "pushover-secret-token",
  WATCH_RELAY_TOKEN: "relay-secret-token",
};

const NOW = Date.parse("2026-06-10T15:00:00Z");

const SAMPLE_RECORD: ReplyRecord = {
  at: NOW - 60_000,
  targets: [
    {
      message: "slack/acme:C1:1700.1",
      source: "acme",
      channel: "C1",
      ts: "1700.1",
      thread: "1700.1",
    },
    {
      message: "slack/corp:C2:1800.2",
      source: "corp",
      channel: "C2",
      ts: "1800.2",
      thread: "1800.1",
    },
  ],
  keys: ["slack/acme:C1:1700.1", "github/acme:acme/api#42"],
  github: [{ repo: "acme/api", number: 42, source: "acme" }],
  linear: [{ id: "ENG-123", source: "acme" }],
  jira: [{ key: "OPS-7", source: "acme" }],
};

test("upstream.actions config defaults to disabled (fail-closed) and validates fields", () => {
  const defaulted = Config.parse({ ...BASE_CONFIG, upstream: { actions: {} } });
  expect(defaulted.upstream.actions).toEqual({
    mode: "disabled",
    allow_mark_read: true,
    reply_ttl: 7 * 86_400_000,
  });

  const configured = Config.parse({
    ...BASE_CONFIG,
    upstream: {
      actions: {
        mode: "scoped_write",
        allow_kinds: ["slack", "github"],
        allow_mark_read: false,
        reply_ttl: "24h",
      },
    },
  });
  expect(configured.upstream.actions).toEqual({
    mode: "scoped_write",
    allow_kinds: ["slack", "github"],
    allow_mark_read: false,
    reply_ttl: 24 * 3_600_000,
  });

  const badCases = [
    { upstream: { actions: { mode: "unrestricted" } } },
    { upstream: { actions: { mode: "draft_only", allow_kinds: [] } } },
    { upstream: { actions: { mode: "draft_only", allow_kinds: ["slack", "slack"] } } },
    { upstream: { actions: { mode: "draft_only", allow_kinds: ["email"] } } },
    { upstream: { actions: { mode: "draft_only", reply_ttl: "forever" } } },
    { upstream: { actions: { mode: "draft_only", unknown_key: true } } },
  ];
  for (const bad of badCases) {
    expect(() => Config.parse({ ...BASE_CONFIG, ...bad })).toThrow();
  }
});

test("mode gating: disabled (default) and --read-only register zero action/draft tools; draft_only and scoped_write gate tools accurately", async () => {
  // 1. Default (relay.actions omitted) -> zero action/draft tools
  const dirDefault = seedPrimary({});
  const hDefault = await connectTestClient(
    createRelayServer({ primary: dirDefault, noSlack: true, env: TEST_ENV, now: () => NOW }),
  );
  try {
    const names = (await hDefault.client.listTools()).tools.map((t) => t.name);
    for (const tool of ALL_ACTION_TOOLS) expect(names).not.toContain(tool);
  } finally {
    await hDefault.close();
  }

  // 2. Explicit mode: disabled -> zero action/draft tools
  const dirDisabled = seedPrimary({ upstream: { actions: { mode: "disabled" } } });
  const hDisabled = await connectTestClient(
    createRelayServer({ primary: dirDisabled, noSlack: true, env: TEST_ENV, now: () => NOW }),
  );
  try {
    const names = (await hDisabled.client.listTools()).tools.map((t) => t.name);
    for (const tool of ALL_ACTION_TOOLS) expect(names).not.toContain(tool);
  } finally {
    await hDisabled.close();
  }

  // 3. --read-only overrides scoped_write -> zero action/draft tools
  const dirReadOnly = seedPrimary({ upstream: { actions: { mode: "scoped_write" } } });
  const hReadOnly = await connectTestClient(
    createRelayServer({
      primary: dirReadOnly,
      readOnly: true,
      noSlack: true,
      env: TEST_ENV,
      now: () => NOW,
    }),
  );
  try {
    const names = (await hReadOnly.client.listTools()).tools.map((t) => t.name);
    for (const tool of ALL_ACTION_TOOLS) expect(names).not.toContain(tool);
  } finally {
    await hReadOnly.close();
  }

  // 4. draft_only registers draft + followup + slack_mark_read, and ZERO external write tools
  const dirDraft = seedPrimary({ upstream: { actions: { mode: "draft_only" } } });
  const hDraft = await connectTestClient(
    createRelayServer({ primary: dirDraft, env: TEST_ENV, now: () => NOW }),
  );
  try {
    const names = (await hDraft.client.listTools()).tools.map((t) => t.name);
    for (const tool of DRAFT_ONLY_TOOLS) expect(names).toContain(tool);
    for (const tool of SCOPED_WRITE_ONLY_TOOLS) expect(names).not.toContain(tool);
  } finally {
    await hDraft.close();
  }

  // 5. draft_only with allow_mark_read: false omits slack_mark_read
  const dirNoMark = seedPrimary({
    upstream: { actions: { mode: "draft_only", allow_mark_read: false } },
  });
  const hNoMark = await connectTestClient(
    createRelayServer({ primary: dirNoMark, env: TEST_ENV, now: () => NOW }),
  );
  try {
    const names = (await hNoMark.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("draft_stage");
    expect(names).not.toContain("slack_mark_read");
  } finally {
    await hNoMark.close();
  }

  // 6. scoped_write registers all draft_only + scoped_write tools; allow_kinds filters external kinds
  const dirScoped = seedPrimary({
    upstream: { actions: { mode: "scoped_write", allow_kinds: ["slack", "github"] } },
  });
  const hScoped = await connectTestClient(
    createRelayServer({ primary: dirScoped, env: TEST_ENV, now: () => NOW }),
  );
  try {
    const names = (await hScoped.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("draft_send");
    expect(names).toContain("slack_reply_item");
    expect(names).toContain("slack_react_item");
    expect(names).toContain("slack_mark_read");
    expect(names).toContain("github_comment_item");
    expect(names).not.toContain("linear_comment_item");
    expect(names).not.toContain("jira_comment_item");
  } finally {
    await hScoped.close();
  }
});

test("strict target confinement rejects unknown/expired item_keys and unauthorized target widening across all sources", async () => {
  const dir = seedPrimary({
    collectors: {
      jira: { acme: { url: "https://acme.atlassian.net" } },
    },
    upstream: {
      actions: {
        mode: "scoped_write",
        reply_ttl: "2h",
      },
    },
  });
  const stateDir = join(dir, ".state");
  writeState(join(stateDir, "replies.json"), {
    "triage-active": SAMPLE_RECORD,
    "triage-expired": { ...SAMPLE_RECORD, at: NOW - 3 * 3_600_000 },
  } satisfies Replies);

  writeState(ledgerPath(dir), {
    loopinscope: {
      ask: "Sam: review PR #42",
      priority: "normal",
      anchors: [
        {
          key: "github/acme:acme/api#42",
          kind: "github",
          source: "acme",
          channel: "acme/api",
          ts: "1700",
        },
      ],
      opened: "2026-06-10T14:00:00Z",
      next: "2026-06-10T16:00:00Z",
      reminded: [],
    },
    loopother: {
      ask: "Unrelated loop",
      priority: "normal",
      anchors: [
        {
          key: "slack/acme:C99:9999.9",
          kind: "slack",
          source: "acme",
          channel: "C99",
          ts: "9999.9",
        },
      ],
      opened: "2026-06-10T14:00:00Z",
      next: "2026-06-10T16:00:00Z",
      reminded: [],
    },
  } satisfies Followups);

  let externalCalls = 0;
  const h = await connectTestClient(
    createRelayServer({
      primary: dir,
      env: TEST_ENV,
      now: () => NOW,
      connectSlackActions: async () => {
        externalCalls++;
        return fakeSlackClient(() => "ok");
      },
      runGh: async () => {
        externalCalls++;
        return "{}";
      },
      runLinear: async () => {
        externalCalls++;
        return {} as never;
      },
      runJira: async () => {
        externalCalls++;
        return {} as never;
      },
      sendNotify: async () => ({ delivered: true, detail: "ok" }),
    }),
  );

  try {
    // Unknown & expired item_keys rejected
    const unknown = await h.client.callTool({
      name: "slack_reply_item",
      arguments: { item_key: "triage-missing", text: "hi" },
    });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("unknown item_key");

    const expired = await h.client.callTool({
      name: "draft_stage",
      arguments: { item_key: "triage-expired", kind: "github", text: "lgtm" },
    });
    expect(expired.isError).toBe(true);
    expect(textOf(expired)).toContain("expired");

    // Out-of-scope Slack channel / thread / message / workspace
    for (const target of [
      "slack/acme:C_EVIL:1700.1",
      { channel: "C_EVIL" },
      { channel: "C1", thread: "9999.9" },
      { source: "corp", channel: "C1" },
    ]) {
      const res = await h.client.callTool({
        name: "slack_reply_item",
        arguments: { item_key: "triage-active", text: "hi", target },
      });
      expect(res.isError).toBe(true);
    }

    // Out-of-scope GitHub repo / PR number
    for (const target of [
      "evil/repo#42",
      "acme/api#999",
      { repo: "evil/repo", number: 42 },
      { repo: "acme/api", number: 999 },
    ]) {
      const res = await h.client.callTool({
        name: "github_comment_item",
        arguments: { item_key: "triage-active", text: "hi", target },
      });
      expect(res.isError).toBe(true);
    }

    // Out-of-scope Linear issue & Jira issue
    const badLin = await h.client.callTool({
      name: "linear_comment_item",
      arguments: { item_key: "triage-active", text: "hi", target: "ENG-999" },
    });
    expect(badLin.isError).toBe(true);

    const badJira = await h.client.callTool({
      name: "jira_comment_item",
      arguments: { item_key: "triage-active", text: "hi", target: "SEC-1" },
    });
    expect(badJira.isError).toBe(true);

    // Out-of-scope follow-up ID rejected on dismiss and snooze
    const badDismiss = await h.client.callTool({
      name: "followup_dismiss",
      arguments: { item_key: "triage-active", id: "loopother" },
    });
    expect(badDismiss.isError).toBe(true);
    expect(textOf(badDismiss)).toContain("out of scope");

    const badSnooze = await h.client.callTool({
      name: "followup_snooze",
      arguments: { item_key: "triage-active", duration: "2h", id: "loopother" },
    });
    expect(badSnooze.isError).toBe(true);
    expect(textOf(badSnooze)).toContain("out of scope");

    // Tampered draft in .state/drafts.json targeting an out-of-scope repo is rejected by draft_send
    writeDrafts(draftsPath(dir), {
      tampered1: {
        id: "tampered1",
        at: new Date(NOW).toISOString(),
        itemKey: "triage-active",
        kind: "github",
        source: "acme",
        target: { repo: "evil/repo", number: 666 },
        text: "pwned",
        status: "pending",
      },
    });
    const badSend = await h.client.callTool({
      name: "draft_send",
      arguments: { draft_id: "tampered1" },
    });
    expect(badSend.isError).toBe(true);
    expect(readDrafts(draftsPath(dir)).tampered1?.status).toBe("pending");

    // Zero external calls should have occurred!
    expect(externalCalls).toBe(0);

    // All rejected calls must still be audited with ok: false
    const audit = readAudit(dir);
    expect(audit.length).toBeGreaterThanOrEqual(12);
    expect(audit.every((e) => e.ok === false)).toBe(true);
    expect(
      audit.some(
        (e) =>
          e.tool === "draft_send" && e.draft_id === "tampered1" && e.item_key === "triage-active",
      ),
    ).toBe(true);
  } finally {
    await h.close();
  }
});

test("draft_only supports staging, listing, discarding, follow-up dismiss/snooze, and safe slack_mark_read with isolated Slack env", async () => {
  const dir = seedPrimary({
    collectors: {
      slack: { acme: {}, corp: {} },
    },
    upstream: {
      actions: { mode: "draft_only", allow_mark_read: true },
    },
  });
  writeState(join(dir, ".state", "replies.json"), {
    "triage-item": SAMPLE_RECORD,
  } satisfies Replies);
  writeState(ledgerPath(dir), {
    loop1: {
      ask: "Sam: approve?",
      priority: "normal",
      anchors: [
        {
          key: "slack/acme:C1:1700.1",
          kind: "slack",
          source: "acme",
          channel: "C1",
          ts: "1700.1",
        },
      ],
      opened: "2026-06-10T14:00:00Z",
      next: "2026-06-10T16:00:00Z",
      reminded: [],
    },
  } satisfies Followups);

  const slackEnvs = new Map<string, Record<string, string>>();
  const slackCalls: Array<{ source: string; tool: string; args: Record<string, unknown> }> = [];
  const webApiCalls: Array<{ source: string; method: string; args?: Record<string, string> }> = [];

  let c1LastRead = "1600.0";
  const connectSlackActions: SlackConnector = async (source, env) => {
    slackEnvs.set(source, env);
    return fakeSlackClient((tool, args) => {
      slackCalls.push({ source, tool, args });
      if (tool === "conversations_unreads") {
        return `ChannelID,LastRead\nC1,${c1LastRead}\n`;
      }
      return "marked";
    });
  };

  const h = await connectTestClient(
    createRelayServer({
      primary: dir,
      env: TEST_ENV,
      now: () => NOW,
      connectSlackActions,
      webApi: (source) => async (method, args) => {
        webApiCalls.push({ source, method, args });
        if (method === "conversations.replies") return { messages: [{ latest_reply: "1800.9" }] };
        return { ok: true };
      },
      sendNotify: async () => ({ delivered: true, detail: "ok" }),
    }),
  );

  try {
    // Stage a Slack draft and a GitHub draft
    const s1 = await h.client.callTool({
      name: "draft_stage",
      arguments: {
        item_key: "triage-item",
        kind: "slack",
        text: "On it!",
        target: "slack/acme:C1:1700.1",
        rationale: "Confirm ownership",
      },
    });
    expect(s1.isError).toBeFalsy();
    const stagedSlack = JSON.parse(textOf(s1)) as { draft: { id: string; status: string } };
    expect(stagedSlack.draft.status).toBe("pending");

    const s2 = await h.client.callTool({
      name: "draft_stage",
      arguments: { item_key: "triage-item", kind: "github", text: "Looks good" },
    });
    expect(s2.isError).toBeFalsy();

    // List drafts filtered by kind
    const listed = JSON.parse(
      textOf(
        await h.client.callTool({
          name: "draft_list",
          arguments: { status: "pending", kind: "slack" },
        }),
      ),
    ) as { count: number; drafts: Array<{ id: string }> };
    expect(listed.count).toBe(1);
    expect(listed.drafts[0]!.id).toBe(stagedSlack.draft.id);

    // Discard Slack draft
    const disc = await h.client.callTool({
      name: "draft_discard",
      arguments: { draft_id: stagedSlack.draft.id },
    });
    expect(disc.isError).toBeFalsy();
    expect(readDrafts(draftsPath(dir))[stagedSlack.draft.id]?.status).toBe("discarded");

    // Snooze then dismiss follow-up
    const snz = await h.client.callTool({
      name: "followup_snooze",
      arguments: { item_key: "triage-item", duration: "4h" },
    });
    expect(snz.isError).toBeFalsy();
    expect(readState<Followups>(ledgerPath(dir)).loop1?.snoozed).toBe(
      new Date(NOW + 4 * 3_600_000).toISOString(),
    );

    const dism = await h.client.callTool({
      name: "followup_dismiss",
      arguments: { item_key: "triage-item", id: "loop1" },
    });
    expect(dism.isError).toBeFalsy();
    expect(readState<Followups>(ledgerPath(dir)).loop1?.closed?.reason).toBe("dismissed");

    // slack_mark_read on top-level channel message (acme C1) advances marker when unread
    const mr1 = await h.client.callTool({
      name: "slack_mark_read",
      arguments: { item_key: "triage-item", target: "slack/acme:C1:1700.1" },
    });
    expect(mr1.isError).toBeFalsy();
    expect(
      slackCalls.some(
        (c) =>
          c.source === "acme" &&
          c.tool === "conversations_mark" &&
          c.args.channel_id === "C1" &&
          c.args.ts === "1700.1",
      ),
    ).toBe(true);

    // When already read past 1700.1, slack_mark_read refuses to move read marker backward
    const marksBefore = slackCalls.filter((c) => c.tool === "conversations_mark").length;
    c1LastRead = "1750.0";
    const mrAlready = await h.client.callTool({
      name: "slack_mark_read",
      arguments: { item_key: "triage-item", target: "slack/acme:C1:1700.1" },
    });
    expect(mrAlready.isError).toBeFalsy();
    expect(textOf(mrAlready)).toContain("Already read");
    expect(slackCalls.filter((c) => c.tool === "conversations_mark")).toHaveLength(marksBefore);

    // Verify draft_only Slack env has ONLY acme's token, mark_read enabled, and NO write tools!
    const acmeEnv = slackEnvs.get("acme")!;
    expect(acmeEnv.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-acme-secret-token");
    expect(acmeEnv.SLACK_MCP_MARK_TOOL).toBe("true");
    expect(acmeEnv.SLACK_MCP_ADD_MESSAGE_TOOL).toBeUndefined();
    expect(acmeEnv.SLACK_MCP_REACTION_TOOL).toBeUndefined();
    expect(acmeEnv.SLACK_MCP_ENABLED_TOOLS).toBe("conversations_unreads,conversations_mark");
    expect(JSON.stringify(acmeEnv)).not.toContain("corp-secret");
    expect(JSON.stringify(acmeEnv)).not.toContain("github-secret");
    expect(JSON.stringify(acmeEnv)).not.toContain("lin-acme-secret");
    expect(JSON.stringify(acmeEnv)).not.toContain("jira-acme-secret");
    expect(JSON.stringify(acmeEnv)).not.toContain("relay-secret");

    // slack_mark_read on thread reply (corp C2) marks thread read up to latest_reply
    const mr2 = await h.client.callTool({
      name: "slack_mark_read",
      arguments: { item_key: "triage-item", target: "slack/corp:C2:1800.2" },
    });
    expect(mr2.isError).toBeFalsy();
    expect(webApiCalls).toEqual([
      {
        source: "corp",
        method: "conversations.replies",
        args: { channel: "C2", ts: "1800.1", limit: "1" },
      },
      {
        source: "corp",
        method: "subscriptions.thread.mark",
        args: { channel: "C2", thread_ts: "1800.1", ts: "1800.9", read: "1" },
      },
    ]);
  } finally {
    await h.close();
  }
});

test("scoped_write: atomic draft_send prevents concurrent & sequential double-send, settles follow-ups, and executes all write tools with per-source isolation and auditing", async () => {
  const dir = seedPrimary({
    collectors: {
      slack: { acme: {}, corp: {} },
      jira: { acme: { url: "https://acme.atlassian.net" } },
    },
    upstream: {
      actions: { mode: "scoped_write" },
    },
  });
  writeState(join(dir, ".state", "replies.json"), {
    "triage-item": SAMPLE_RECORD,
  } satisfies Replies);
  writeState(ledgerPath(dir), {
    loop1: {
      ask: "Sam: review PR #42",
      priority: "normal",
      anchors: [
        {
          key: "github/acme:acme/api#42",
          kind: "github",
          source: "acme",
          channel: "acme/api",
          ts: "1700",
        },
      ],
      opened: "2026-06-10T14:00:00Z",
      next: "2026-06-10T16:00:00Z",
      reminded: [],
    },
  } satisfies Followups);

  const slackEnvs = new Map<string, Record<string, string>>();
  const slackCalls: Array<{ source: string; tool: string; args: Record<string, unknown> }> = [];
  const ghCalls: Array<{
    args: string[];
    env: Record<string, string | undefined>;
    stdin?: string;
  }> = [];
  const linearCalls: Array<{ apiKey: string; query: string; vars?: Record<string, unknown> }> = [];
  const jiraCalls: Array<{ auth: string; path: string; body?: string }> = [];

  const h = await connectTestClient(
    createRelayServer({
      primary: dir,
      env: TEST_ENV,
      now: () => NOW,
      connectSlackActions: async (source, env) => {
        slackEnvs.set(source, env);
        return fakeSlackClient(async (tool, args) => {
          slackCalls.push({ source, tool, args });
          // Small delay to exercise concurrent draft_send lock contention.
          await Bun.sleep(25);
          return "sent";
        });
      },
      runGh: async (args, env, opts) => {
        ghCalls.push({ args, env, stdin: opts?.stdin });
        if (args[1]?.endsWith("/reviews")) {
          return JSON.stringify({
            id: 77,
            state: "PENDING",
            html_url: "https://github.com/acme/api/pull/42#pullrequestreview-77",
          });
        }
        return JSON.stringify({
          html_url: "https://github.com/acme/api/pull/42#issuecomment-1",
        });
      },
      runLinear: async (apiKey, query, vars) => {
        linearCalls.push({ apiKey, query, vars });
        if (query.includes("commentCreate")) {
          return {
            commentCreate: {
              success: true,
              comment: { id: "c1", url: "https://linear.app/acme/issue/ENG-123#comment-c1" },
            },
          } as never;
        }
        return { issue: { id: "uuid-123", identifier: "ENG-123" } } as never;
      },
      runJira: async (_src, auth, path, init) => {
        jiraCalls.push({ auth, path, body: init?.body as string | undefined });
        return { id: "555" } as never;
      },
      sendNotify: async () => ({ delivered: true, detail: "ok" }),
    }),
  );

  try {
    // 1. Stage a Slack draft, then fire TWO concurrent draft_send calls -> exactly ONE send!
    const staged = JSON.parse(
      textOf(
        await h.client.callTool({
          name: "draft_stage",
          arguments: {
            item_key: "triage-item",
            kind: "slack",
            text: "Taking a look now",
            target: "slack/acme:C1:1700.1",
          },
        }),
      ),
    ) as { draft: { id: string } };

    const [r1, r2] = await Promise.all([
      h.client.callTool({ name: "draft_send", arguments: { draft_id: staged.draft.id } }),
      h.client.callTool({ name: "draft_send", arguments: { draft_id: staged.draft.id } }),
    ]);

    const okResults = [r1, r2].filter((r) => !r.isError);
    const errResults = [r1, r2].filter((r) => r.isError);
    expect(okResults).toHaveLength(1);
    expect(errResults).toHaveLength(1);
    expect(slackCalls.filter((c) => c.tool === "conversations_add_message")).toHaveLength(1);

    // Follow-up settled on send
    const sendBody = JSON.parse(textOf(okResults[0]!)) as {
      draft: { status: string };
      dismissed_followups: string[];
    };
    expect(sendBody.draft.status).toBe("sent");
    expect(sendBody.dismissed_followups).toEqual(["Sam: review PR #42"]);
    expect(readState<Followups>(ledgerPath(dir)).loop1?.closed?.reason).toBe("dismissed");

    // Sequential double-send also rejected
    const r3 = await h.client.callTool({
      name: "draft_send",
      arguments: { draft_id: staged.draft.id },
    });
    expect(r3.isError).toBe(true);
    expect(textOf(r3)).toContain("is sent, not pending");
    expect(slackCalls.filter((c) => c.tool === "conversations_add_message")).toHaveLength(1);

    // 2. Direct slack_reply_item (corp workspace) + slack_react_item (acme workspace)
    const replyRes = await h.client.callTool({
      name: "slack_reply_item",
      arguments: {
        item_key: "triage-item",
        text: "Ack in corp thread",
        target: "slack/corp:C2:1800.2",
      },
    });
    expect(replyRes.isError).toBeFalsy();

    const reactRes = await h.client.callTool({
      name: "slack_react_item",
      arguments: {
        item_key: "triage-item",
        emoji: "eyes",
        target: "slack/acme:C1:1700.1",
      },
    });
    expect(reactRes.isError).toBeFalsy();
    expect(
      slackCalls.some(
        (c) =>
          c.source === "acme" &&
          c.tool === "reactions_add" &&
          c.args.channel_id === "C1" &&
          c.args.timestamp === "1700.1" &&
          c.args.emoji === "eyes",
      ),
    ).toBe(true);

    // Per-workspace Slack credential isolation
    expect(slackEnvs.get("acme")?.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-acme-secret-token");
    expect(JSON.stringify(slackEnvs.get("acme"))).not.toContain("xoxp-corp-secret-token");
    expect(slackEnvs.get("corp")?.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-corp-secret-token");
    expect(JSON.stringify(slackEnvs.get("corp"))).not.toContain("xoxp-acme-secret-token");

    // 3. github_comment_item: regular comment AND PENDING draft review (never passes `event`)
    const ghComment = await h.client.callTool({
      name: "github_comment_item",
      arguments: { item_key: "triage-item", text: "Nice cleanup" },
    });
    expect(ghComment.isError).toBeFalsy();
    expect(ghCalls[0]!.args).toContain("repos/acme/api/issues/42/comments");
    expect(ghCalls[0]!.env.GITHUB_TOKEN).toBe("ghp-github-secret-token");
    expect(ghCalls[0]!.env.SLACK_ACME_XOXP_TOKEN).toBeUndefined();
    expect(ghCalls[0]!.env.LINEAR_ACME_API_KEY).toBeUndefined();
    expect(ghCalls[0]!.env.JIRA_ACME_API_TOKEN).toBeUndefined();
    expect(ghCalls[0]!.env.WATCH_RELAY_TOKEN).toBeUndefined();

    const ghReview = await h.client.callTool({
      name: "github_comment_item",
      arguments: {
        item_key: "triage-item",
        text: "Draft review notes",
        review_draft: {
          comments: [{ path: "src/main.ts", line: 10, body: "nit: rename" }],
        },
      },
    });
    expect(ghReview.isError).toBeFalsy();
    expect(ghCalls[1]!.args).toContain("repos/acme/api/pulls/42/reviews");
    const reviewPayload = JSON.parse(ghCalls[1]!.stdin!) as Record<string, unknown>;
    expect(reviewPayload.event).toBeUndefined();
    expect(reviewPayload.body).toBe("Draft review notes");
    expect(reviewPayload.comments).toHaveLength(1);

    // 4. linear_comment_item
    const linRes = await h.client.callTool({
      name: "linear_comment_item",
      arguments: { item_key: "triage-item", text: "Tracking this" },
    });
    expect(linRes.isError).toBeFalsy();
    expect(linearCalls[0]!.apiKey).toBe("lin-acme-secret-key");
    expect(linearCalls[1]!.vars).toEqual({ issueId: "uuid-123", body: "Tracking this" });

    // 5. jira_comment_item
    const jiraRes = await h.client.callTool({
      name: "jira_comment_item",
      arguments: { item_key: "triage-item", text: "Deployed fix" },
    });
    expect(jiraRes.isError).toBeFalsy();
    expect(jiraCalls[0]!.path).toBe("/rest/api/2/issue/OPS-7/comment");
    expect(JSON.parse(jiraCalls[0]!.body!)).toEqual({ body: "Deployed fix" });

    // 6. Audit log records item_key, draft_id, kind, source, ok for all invocations
    const audit = readAudit(dir);
    expect(
      audit.some(
        (e) =>
          e.tool === "draft_send" &&
          e.ok === true &&
          e.draft_id === staged.draft.id &&
          e.item_key === "triage-item" &&
          e.kind === "slack" &&
          e.source === "acme",
      ),
    ).toBe(true);
    expect(
      audit.some(
        (e) =>
          e.tool === "github_comment_item" &&
          e.ok === true &&
          e.item_key === "triage-item" &&
          e.kind === "github" &&
          e.source === "acme",
      ),
    ).toBe(true);
    expect(
      audit.some(
        (e) =>
          e.tool === "linear_comment_item" &&
          e.ok === true &&
          e.item_key === "triage-item" &&
          e.kind === "linear" &&
          e.source === "acme",
      ),
    ).toBe(true);
    expect(
      audit.some(
        (e) =>
          e.tool === "jira_comment_item" &&
          e.ok === true &&
          e.item_key === "triage-item" &&
          e.kind === "jira" &&
          e.source === "acme",
      ),
    ).toBe(true);
  } finally {
    await h.close();
  }
});

test("slackActionEnv isolates workspace tokens and gates write/mark_read flags strictly", () => {
  const dir = seedPrimary({});
  const stateDir = join(dir, ".state");

  const markOnly = slackActionEnv("acme", TEST_ENV, stateDir, { write: false, markRead: true });
  expect(markOnly.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-acme-secret-token");
  expect(markOnly.SLACK_MCP_MARK_TOOL).toBe("true");
  expect(markOnly.SLACK_MCP_ADD_MESSAGE_TOOL).toBeUndefined();
  expect(markOnly.SLACK_MCP_REACTION_TOOL).toBeUndefined();
  expect(markOnly.SLACK_MCP_ENABLED_TOOLS).toBe("conversations_unreads,conversations_mark");

  const writeNoMark = slackActionEnv("corp", TEST_ENV, stateDir, { write: true, markRead: false });
  expect(writeNoMark.SLACK_MCP_XOXP_TOKEN).toBe("xoxp-corp-secret-token");
  expect(writeNoMark.SLACK_MCP_MARK_TOOL).toBeUndefined();
  expect(writeNoMark.SLACK_MCP_ADD_MESSAGE_TOOL).toBe("true");
  expect(writeNoMark.SLACK_MCP_REACTION_TOOL).toBe("true");
  expect(writeNoMark.SLACK_MCP_ENABLED_TOOLS).toBe(
    "conversations_unreads,conversations_add_message,reactions_add",
  );
  expect(JSON.stringify(writeNoMark)).not.toContain("acme-secret");
});
