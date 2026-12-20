import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type ActionServerOpts, createActionServer, ghEnv, loadActionRecord } from "./action-mcp";
import type { Replies, ReplyRecord } from "./actions";
import { Config } from "../core/config";
import { type Followups, ledgerPath } from "./followups";
import { readState, writeState } from "../collectors/signal";

async function connectClient(opts: ActionServerOpts) {
  const server = createActionServer(opts);
  const client = new Client({ name: "test-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

test("loadActionRecord returns undefined when NOON_EVENT_FILE is unset and throws on unknown key", () => {
  const root = mkdtempSync(join(tmpdir(), "watch-action-mcp-load-"));
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });

  expect(loadActionRecord(stateDir, undefined)).toBeUndefined();

  const missingEvent = join(root, "event-missing.json");
  writeFileSync(missingEvent, JSON.stringify({ key: "triage-unknown" }));
  expect(() => loadActionRecord(stateDir, missingEvent)).toThrow("no record of triage item");

  const record: ReplyRecord = {
    at: Date.now(),
    targets: [],
    keys: ["work:Acme/API:#1:review:1"],
    github: [{ repo: "Acme/API", number: 1, source: "work" }],
  };
  writeState(join(stateDir, "replies.json"), { "triage-abc": record } satisfies Replies);
  const validEvent = join(root, "event-valid.json");
  writeFileSync(validEvent, JSON.stringify({ key: "triage-abc" }));
  expect(loadActionRecord(stateDir, validEvent)).toEqual(record);
});

test("outside a Noon action (record undefined), server starts cleanly with no tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-action-mcp-empty-"));
  const { client, close } = await connectClient({ primary: root, record: undefined });
  try {
    expect(client.getServerCapabilities()?.tools).toBeUndefined();
  } finally {
    await close();
  }
});

test("registers only tools for recorded target kinds and enforces strict scope on GitHub, Linear, and Jira", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-action-mcp-scope-"));
  mkdirSync(join(root, ".state"), { recursive: true });
  const cfg = Config.parse({
    schema_version: 2,
    collectors: {
      github: { work: { repos: ["Acme/API"] } },
      linear: { eng: {} },
      jira: { corp: { url: "https://corp.atlassian.net" } },
    },
    standalone_triage: { categories: { review: "x" } },
  });

  // GitHub-only item registers only GitHub + follow-up tools.
  const ghOnly: ReplyRecord = {
    at: Date.now(),
    targets: [],
    keys: ["work:Acme/API:#42:review:1"],
    github: [{ repo: "Acme/API", number: 42, source: "work" }],
  };
  const ghCalls: { args: string[]; env: Record<string, string | undefined>; stdin?: string }[] = [];
  const { client: ghClient, close: closeGh } = await connectClient({
    primary: root,
    record: ghOnly,
    env: {
      PATH: "/usr/bin",
      HOME: "/tmp",
      GH_TOKEN: "ghp_test",
      LINEAR_ENG_API_KEY: "lin_secret",
      JIRA_CORP_API_TOKEN: "jira_secret",
      SLACK_ACME_XOXC_TOKEN: "slack_secret",
      PUSHOVER_TOKEN: "push_secret",
    },
    loadConfig: () => cfg,
    runGh: async (args, env, opts) => {
      ghCalls.push({ args, env, ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({
          number: 42,
          title: "Fix auth",
          state: "OPEN",
          comments: [
            { isMinimized: true, body: "hidden" },
            { isMinimized: false, body: "LGTM?" },
          ],
          reviews: [{ state: "COMMENTED", body: "nit" }],
        });
      }
      if (args[1]?.includes("/comments")) {
        return JSON.stringify({ html_url: "https://github.com/Acme/API/pull/42#issuecomment-1" });
      }
      return JSON.stringify({
        id: 99,
        state: "PENDING",
        html_url: "https://github.com/Acme/API/pull/42#pullrequestreview-99",
      });
    },
  });

  try {
    const { tools } = await ghClient.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "dismiss",
      "github_comment_pr",
      "github_draft_review",
      "github_read_pr",
      "snooze",
      "stage_draft",
    ]);

    // Out-of-scope repo and PR number are rejected without calling gh.
    const badRepo = await ghClient.callTool({
      name: "github_comment_pr",
      arguments: { repo: "evil/repo", number: 42, body: "hi" },
    });
    expect(badRepo.isError).toBe(true);
    expect(textOf(badRepo)).toContain("PR must be one of: Acme/API#42");

    const badNum = await ghClient.callTool({
      name: "github_read_pr",
      arguments: { repo: "Acme/API", number: 43 },
    });
    expect(badNum.isError).toBe(true);
    expect(ghCalls).toHaveLength(0);

    // Single-target default resolution works with repo/number omitted and strips non-GitHub secrets.
    const readRes = await ghClient.callTool({ name: "github_read_pr", arguments: {} });
    expect(readRes.isError).toBeFalsy();
    expect(JSON.parse(textOf(readRes)).comments).toEqual([{ isMinimized: false, body: "LGTM?" }]);
    expect(ghCalls[0]!.env.GH_TOKEN).toBe("ghp_test");
    expect(ghCalls[0]!.env.LINEAR_ENG_API_KEY).toBeUndefined();
    expect(ghCalls[0]!.env.JIRA_CORP_API_TOKEN).toBeUndefined();
    expect(ghCalls[0]!.env.SLACK_ACME_XOXC_TOKEN).toBeUndefined();
    expect(ghCalls[0]!.env.PUSHOVER_TOKEN).toBeUndefined();

    // Draft review rejects empty input, and when valid omits `event` so it is always PENDING.
    const emptyDraft = await ghClient.callTool({ name: "github_draft_review", arguments: {} });
    expect(emptyDraft.isError).toBe(true);

    const draftRes = await ghClient.callTool({
      name: "github_draft_review",
      arguments: {
        body: "Draft notes",
        comments: [{ path: "src/auth.ts", line: 10, body: "Check nil" }],
      },
    });
    expect(draftRes.isError).toBeFalsy();
    expect(textOf(draftRes)).toContain("PENDING");
    const draftCall = ghCalls.at(-1)!;
    expect(draftCall.args).toContain("repos/Acme/API/pulls/42/reviews");
    const draftPayload = JSON.parse(draftCall.stdin!);
    expect(draftPayload).toEqual({
      body: "Draft notes",
      comments: [{ path: "src/auth.ts", line: 10, body: "Check nil" }],
    });
    expect(draftPayload.event).toBeUndefined();
  } finally {
    await closeGh();
  }

  // Linear + Jira + follow-ups item.
  const now = Date.UTC(2026, 5, 1, 12, 0);
  const fullRecord: ReplyRecord = {
    at: now,
    targets: [],
    keys: ["eng:n1", "corp:OPS-7:c1"],
    linear: [{ id: "ENG-12", source: "eng" }],
    jira: [{ key: "OPS-7", source: "corp" }],
  };
  writeState(ledgerPath(root), {
    loop1: {
      ask: "Follow up on ENG-12",
      priority: "normal",
      anchors: [{ key: "eng:n1", kind: "linear", source: "eng", channel: "ENG-12", ts: "100.000" }],
      opened: new Date(now - 3600_000).toISOString(),
      next: new Date(now).toISOString(),
      reminded: [],
    },
  } satisfies Followups);

  const linearCalls: { key: string; query: string; variables: Record<string, unknown> }[] = [];
  const jiraCalls: { path: string; method?: string; body?: string }[] = [];
  const { client, close } = await connectClient({
    primary: root,
    record: fullRecord,
    env: {
      LINEAR_ENG_API_KEY: "lin_key_1",
      JIRA_CORP_EMAIL: "me@corp.test",
      JIRA_CORP_API_TOKEN: "jira_tok_1",
    },
    now: () => now,
    loadConfig: () => cfg,
    runLinear: (async (key: string, query: string, variables = {}) => {
      linearCalls.push({ key, query, variables });
      if (query.includes("commentCreate")) {
        return {
          commentCreate: {
            success: true,
            comment: { id: "c1", url: "https://linear.app/eng/issue/ENG-12#comment-c1" },
          },
        };
      }
      return { issue: { id: "uuid-12", identifier: "ENG-12", title: "Fix billing" } };
    }) as typeof import("../collectors/sources/linear").linearQuery,
    runJira: (async (_source, _auth, path, init) => {
      jiraCalls.push({
        path,
        ...(init?.method ? { method: init.method } : {}),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      if (init?.method === "POST") return { id: "77" };
      return {
        key: "OPS-7",
        fields: {
          summary: "Prod alert",
          status: { name: "In Progress" },
          description: "Details",
          comment: {
            comments: [
              {
                id: "1",
                author: { displayName: "Kim" },
                created: "2026-06-01T10:00:00Z",
                body: "Looking",
              },
            ],
          },
        },
      };
    }) as typeof import("../collectors/sources/jira").jiraGet,
  });

  try {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "dismiss",
      "jira_comment_issue",
      "jira_read_issue",
      "linear_comment_issue",
      "linear_read_issue",
      "snooze",
      "stage_draft",
    ]);

    // Out-of-scope Linear and Jira issues are rejected without calling the APIs.
    const badLin = await client.callTool({
      name: "linear_read_issue",
      arguments: { id: "ENG-999" },
    });
    expect(badLin.isError).toBe(true);
    expect(textOf(badLin)).toContain("Linear issue must be one of: ENG-12");

    const badJira = await client.callTool({
      name: "jira_comment_issue",
      arguments: { key: "OPS-999", body: "nope" },
    });
    expect(badJira.isError).toBe(true);
    expect(textOf(badJira)).toContain("Jira issue must be one of: OPS-7");
    expect(linearCalls).toHaveLength(0);
    expect(jiraCalls).toHaveLength(0);

    // Single-target default resolution works for Linear and Jira read/comment.
    const linRead = await client.callTool({ name: "linear_read_issue", arguments: {} });
    expect(linRead.isError).toBeFalsy();
    expect(JSON.parse(textOf(linRead)).identifier).toBe("ENG-12");

    const linComment = await client.callTool({
      name: "linear_comment_issue",
      arguments: { body: "On it" },
    });
    expect(linComment.isError).toBeFalsy();
    expect(textOf(linComment)).toContain("ENG-12");
    expect(linearCalls.at(-1)!.variables).toEqual({ issueId: "uuid-12", body: "On it" });

    const jiraRead = await client.callTool({ name: "jira_read_issue", arguments: {} });
    expect(jiraRead.isError).toBeFalsy();
    expect(JSON.parse(textOf(jiraRead))).toMatchObject({
      key: "OPS-7",
      url: "https://corp.atlassian.net/browse/OPS-7",
      summary: "Prod alert",
      status: "In Progress",
    });

    const jiraComment = await client.callTool({
      name: "jira_comment_issue",
      arguments: { body: "Investigating" },
    });
    expect(jiraComment.isError).toBeFalsy();
    expect(textOf(jiraComment)).toContain(
      "https://corp.atlassian.net/browse/OPS-7?focusedCommentId=77",
    );

    // Snooze and dismiss settle the item's follow-up ledger.
    const snoozeRes = await client.callTool({ name: "snooze", arguments: { for: "4h" } });
    expect(snoozeRes.isError).toBeFalsy();
    expect(textOf(snoozeRes)).toContain("Snoozed until");
    expect(readState<Followups>(ledgerPath(root)).loop1!.snoozed).toBe(
      new Date(now + 4 * 3_600_000).toISOString(),
    );

    const dismissRes = await client.callTool({ name: "dismiss", arguments: {} });
    expect(dismissRes.isError).toBeFalsy();
    expect(textOf(dismissRes)).toContain("Dismissed");
    expect(readState<Followups>(ledgerPath(root)).loop1!.closed).toBeDefined();
  } finally {
    await close();
  }
});

test("ghEnv strips tracker and notification secrets while keeping GH_* and GITHUB_*", () => {
  const env = ghEnv({
    PATH: "/usr/bin",
    GH_TOKEN: "gh_tok",
    GITHUB_HOST: "github.example.com",
    LINEAR_ACME_API_KEY: "lin_tok",
    JIRA_ACME_API_TOKEN: "jira_tok",
    SLACK_ACME_XOXC_TOKEN: "slack_tok",
    PUSHOVER_TOKEN: "push_tok",
    NOON_EVENT_FILE: "/tmp/event.json",
  });
  expect(env).toEqual({
    PATH: "/usr/bin",
    GH_TOKEN: "gh_tok",
    GITHUB_HOST: "github.example.com",
  });
});

test("action-mcp serves server/discover and 2026-07-28 requests alongside legacy 2025-era clients", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-action-mcp-dual-"));
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });
  const eventFile = join(root, "event.json");
  writeState(join(stateDir, "replies.json"), {
    "item-dual": {
      at: Date.now(),
      targets: [],
      keys: ["eng:n1"],
    },
  });
  writeFileSync(eventFile, JSON.stringify({ key: "item-dual" }));

  const actionScript = resolve(import.meta.dir, "action-mcp.ts");
  const baseEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NOON_EVENT_FILE: eventFile,
  };

  try {
    // Modern 2026-07-28
    const modernClient = new Client(
      { name: "action-2026-test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const modernTransport = new StdioClientTransport({
      command: process.execPath,
      args: [actionScript, root],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await modernClient.connect(modernTransport, { timeout: 10_000 });
      const discovered = modernClient.getDiscoverResult();
      expect(modernClient.getServerVersion()?.name).toBe("action-mcp");
      expect(discovered?.supportedVersions).toContain("2026-07-28");

      const res = await modernClient.callTool({ name: "dismiss", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain("No open follow-up");
    } finally {
      await modernClient.close().catch(() => {});
    }

    // Legacy 2025-era
    const legacyClient = new Client(
      { name: "action-legacy-test", version: "1" },
      { versionNegotiation: { mode: "legacy" } },
    );
    const legacyTransport = new StdioClientTransport({
      command: process.execPath,
      args: [actionScript, root],
      env: baseEnv,
      stderr: "pipe",
    });
    try {
      await legacyClient.connect(legacyTransport, { timeout: 10_000 });
      expect(legacyClient.getServerVersion()?.name).toBe("action-mcp");
      const res = await legacyClient.callTool({ name: "dismiss", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain("No open follow-up");
    } finally {
      await legacyClient.close().catch(() => {});
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
