import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createActionServer } from "./action-mcp";
import type { ReplyRecord } from "./actions";
import { Config } from "../core/config";
import {
  approveDraft,
  cli,
  DRAFTS_TTL_MS,
  type Draft,
  type Drafts,
  discardDraft,
  draftsPath,
  editDraft,
  findDraft,
  isDraftOnly,
  pruneDrafts,
  readDrafts,
  stageDraft,
  writeDrafts,
} from "./drafts";
import { type Followups, ledgerPath } from "./followups";
import { readState, writeState } from "../collectors/signal";
import { createSlackReplyServer } from "./slack-reply";

const TEST_CFG = Config.parse({
  schema_version: 2,
  collectors: {
    github: { work: { repos: ["Acme/API"] } },
    linear: { eng: {} },
    jira: { corp: { url: "https://corp.atlassian.net" } },
  },
  standalone_triage: { categories: { request: "x" } },
});

const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

test("stageDraft persists 0o600 drafts across slack/github/linear/jira, prunes 7d TTL, and notifies best-effort", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-drafts-stage-"));
  const now = Date.UTC(2026, 5, 10, 12, 0);
  const path = draftsPath(root);

  // Seed an expired (>7d) draft and a fresh draft.
  const expired: Draft = {
    id: "deadbeef",
    at: new Date(now - DRAFTS_TTL_MS - 1000).toISOString(),
    itemKey: "triage-old",
    kind: "slack",
    source: "acme",
    target: { channel: "C0", thread: "100.0" },
    text: "old",
    status: "pending",
  };
  writeDrafts(path, { [expired.id]: expired });

  const sentNotifications: string[][] = [];
  const res1 = await stageDraft({
    primary: root,
    itemKey: "triage-1",
    kind: "slack",
    source: "acme",
    target: { channel: "C1", thread: "1700.001", ts: "1700.001", message: "acme:C1:1700.001" },
    text: "Will take a look shortly.",
    rationale: "Acknowledges DM request",
    now: () => now,
    loadConfig: () => TEST_CFG,
    sendNotify: async (argv) => {
      sentNotifications.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });

  expect(res1.notified).toBe(true);
  expect(res1.draft.id).toMatch(/^[0-9a-f]{8}$/);
  expect(res1.draft.status).toBe("pending");

  // File mode is 0o600 and expired draft was pruned.
  const mode = statSync(path).mode & 0o777;
  expect(mode).toBe(0o600);
  const stored = readDrafts(path);
  expect(stored.deadbeef).toBeUndefined();
  expect(stored[res1.draft.id]).toEqual(res1.draft);

  // Tell notification names the draft ID and target.
  expect(sentNotifications).toHaveLength(1);
  const notifyBody = sentNotifications[0]!.at(-1)!;
  expect(notifyBody).toContain(res1.draft.id);
  expect(notifyBody).toContain("slack/acme C1 (thread 1700.001)");
  expect(notifyBody).toContain(`task drafts -- approve ${res1.draft.id}`);

  // Notification failure does not lose the saved draft.
  const res2 = await stageDraft({
    primary: root,
    itemKey: "triage-2",
    kind: "github",
    source: "work",
    target: { repo: "Acme/API", number: 42 },
    text: "LGTM, left one nit.",
    url: "https://github.com/Acme/API/pull/42",
    now: () => now + 1000,
    loadConfig: () => TEST_CFG,
    sendNotify: async () => {
      throw new Error("tell unavailable");
    },
  });
  expect(res2.notified).toBe(false);
  expect(res2.notifyError).toContain("tell unavailable");
  expect(readDrafts(path)[res2.draft.id]).toEqual(res2.draft);

  // Linear and Jira targets also persist cleanly.
  const res3 = await stageDraft({
    primary: root,
    itemKey: "triage-3",
    kind: "linear",
    source: "eng",
    target: { id: "ENG-12" },
    text: "Picked this up.",
    now: () => now + 2000,
    loadConfig: () => TEST_CFG,
    sendNotify: async () => ({ delivered: true, detail: "exit 0" }),
  });
  const res4 = await stageDraft({
    primary: root,
    itemKey: "triage-4",
    kind: "jira",
    source: "corp",
    target: { key: "OPS-7" },
    text: "Mitigated in prod.",
    now: () => now + 3000,
    loadConfig: () => TEST_CFG,
    sendNotify: async () => ({ delivered: true, detail: "exit 0" }),
  });
  const all = readDrafts(path);
  expect(Object.keys(all)).toHaveLength(4);
  expect(all[res3.draft.id]!.kind).toBe("linear");
  expect(all[res4.draft.id]!.kind).toBe("jira");

  // Direct pruneDrafts check.
  expect(Object.keys(pruneDrafts(all, now + DRAFTS_TTL_MS + 10_000))).toHaveLength(0);
});

test("findDraft resolves unique prefixes and rejects ambiguous, missing, or wrong-status IDs", () => {
  const now = new Date(Date.UTC(2026, 5, 10, 12, 0)).toISOString();
  const ledger: Drafts = {
    aa111111: {
      id: "aa111111",
      at: now,
      itemKey: "k1",
      kind: "github",
      source: "work",
      target: { repo: "Acme/API", number: 1 },
      text: "one",
      status: "pending",
    },
    aa222222: {
      id: "aa222222",
      at: now,
      itemKey: "k2",
      kind: "github",
      source: "work",
      target: { repo: "Acme/API", number: 2 },
      text: "two",
      status: "sent",
      sentAt: now,
    },
    bb111111: {
      id: "bb111111",
      at: now,
      itemKey: "k3",
      kind: "github",
      source: "work",
      target: { repo: "Acme/API", number: 3 },
      text: "three",
      status: "pending",
    },
  };

  expect(findDraft(ledger, "bb1").id).toBe("bb111111");
  // Prefix "aa" is ambiguous overall, but unique among pending drafts.
  expect(() => findDraft(ledger, "aa")).toThrow("matches aa111111, aa222222");
  expect(findDraft(ledger, "aa", { status: "pending" }).id).toBe("aa111111");
  // Wrong status reports clearly.
  expect(() => findDraft(ledger, "aa2", { status: "pending" })).toThrow(
    "draft aa222222 is sent, not pending",
  );
  // Missing ID throws.
  expect(() => findDraft(ledger, "zz9")).toThrow("no draft zz9");
});

test("approveDraft dispatches across all four target kinds, marks sent, and optionally dismisses follow-ups", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-drafts-approve-"));
  const now = Date.UTC(2026, 5, 10, 12, 0);
  const path = draftsPath(root);
  const at = new Date(now - 60_000).toISOString();

  writeDrafts(path, {
    s1111111: {
      id: "s1111111",
      at,
      itemKey: "k-s",
      kind: "slack",
      source: "acme",
      target: { channel: "C1", thread: "100.1" },
      text: "Slack reply",
      keys: ["acme:C1:100.1"],
      status: "pending",
    },
    g1111111: {
      id: "g1111111",
      at,
      itemKey: "k-g",
      kind: "github",
      source: "work",
      target: { repo: "Acme/API", number: 42 },
      text: "GH comment",
      status: "pending",
    },
    l1111111: {
      id: "l1111111",
      at,
      itemKey: "k-l",
      kind: "linear",
      source: "eng",
      target: { id: "ENG-12" },
      text: "Linear comment",
      status: "pending",
    },
    j1111111: {
      id: "j1111111",
      at,
      itemKey: "k-j",
      kind: "jira",
      source: "corp",
      target: { key: "OPS-7" },
      text: "Jira comment",
      status: "pending",
    },
  });

  writeState(ledgerPath(root), {
    loop1: {
      ask: "Reply to Slack DM",
      priority: "normal",
      anchors: [
        { key: "acme:C1:100.1", kind: "slack", source: "acme", channel: "C1", ts: "100.1" },
      ],
      opened: at,
      next: at,
      reminded: [],
    },
  } satisfies Followups);

  const dispatched: string[] = [];
  const senders = {
    slack: async (d: Extract<Draft, { kind: "slack" }>) => {
      dispatched.push(`slack:${d.source}:${d.target.channel}:${d.target.thread}:${d.text}`);
      return undefined;
    },
    github: async (d: Extract<Draft, { kind: "github" }>) => {
      dispatched.push(`github:${d.target.repo}#${d.target.number}:${d.text}`);
      return "https://github.com/Acme/API/pull/42#issuecomment-9";
    },
    linear: async (d: Extract<Draft, { kind: "linear" }>) => {
      dispatched.push(`linear:${d.source}:${d.target.id}:${d.text}`);
      return "https://linear.app/eng/issue/ENG-12#comment-1";
    },
    jira: async (d: Extract<Draft, { kind: "jira" }>) => {
      dispatched.push(`jira:${d.source}:${d.target.key}:${d.text}`);
      return "https://corp.atlassian.net/browse/OPS-7?focusedCommentId=5";
    },
  };

  const rSlack = await approveDraft({
    primary: root,
    prefix: "s111",
    now: () => now,
    dismissFollowups: true,
    senders,
  });
  expect(rSlack.draft.status).toBe("sent");
  expect(rSlack.draft.sentAt).toBe(new Date(now).toISOString());
  expect(rSlack.dismissedAsks).toEqual(["Reply to Slack DM"]);
  expect(readState<Followups>(ledgerPath(root)).loop1!.closed?.reason).toBe("dismissed");

  const rGh = await approveDraft({ primary: root, prefix: "g111", now: () => now, senders });
  expect(rGh.postedUrl).toBe("https://github.com/Acme/API/pull/42#issuecomment-9");

  const rLin = await approveDraft({ primary: root, prefix: "l111", now: () => now, senders });
  expect(rLin.postedUrl).toBe("https://linear.app/eng/issue/ENG-12#comment-1");

  const rJira = await approveDraft({ primary: root, prefix: "j111", now: () => now, senders });
  expect(rJira.postedUrl).toBe("https://corp.atlassian.net/browse/OPS-7?focusedCommentId=5");

  expect(dispatched).toEqual([
    "slack:acme:C1:100.1:Slack reply",
    "github:Acme/API#42:GH comment",
    "linear:eng:ENG-12:Linear comment",
    "jira:corp:OPS-7:Jira comment",
  ]);

  // Re-approving a sent draft fails.
  await expect(
    approveDraft({ primary: root, prefix: "g111", now: () => now, senders }),
  ).rejects.toThrow("is sent, not pending");
});

test("editDraft, discardDraft, and cli support list [--json], show, edit, approve, and discard", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-drafts-cli-"));
  const now = Date.UTC(2026, 5, 10, 12, 0);
  const path = draftsPath(root);

  writeDrafts(path, {
    a1b2c3d4: {
      id: "a1b2c3d4",
      at: new Date(now - 2 * 3_600_000).toISOString(),
      itemKey: "k1",
      kind: "github",
      source: "work",
      target: { repo: "Acme/API", number: 10 },
      text: "Initial draft body",
      rationale: "Answers review question",
      status: "pending",
    },
    e5f60718: {
      id: "e5f60718",
      at: new Date(now - 3_600_000).toISOString(),
      itemKey: "k2",
      kind: "linear",
      source: "eng",
      target: { id: "ENG-5" },
      text: "Second draft",
      status: "pending",
    },
  });

  // editDraft rejects empty text and persists non-empty edits.
  expect(() => editDraft(root, "a1b2", () => "   \n ", now)).toThrow("cannot be empty");
  const edited = editDraft(root, "a1b2", () => "Updated draft body\n", now);
  expect(edited.text).toBe("Updated draft body");

  // CLI list --json returns pending drafts as JSON array.
  const runCli = async (args: string[], extra: Parameters<typeof cli>[1] = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await cli(["--root", root, ...args], {
      now: () => now,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      ...extra,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  const jsonList = await runCli(["list", "--json"]);
  expect(jsonList.code).toBe(0);
  const parsed = JSON.parse(jsonList.out) as Draft[];
  expect(parsed.map((d) => d.id)).toEqual(["a1b2c3d4", "e5f60718"]);
  expect(parsed[0]!.text).toBe("Updated draft body");

  // CLI human list shows ID, target, rationale, preview.
  const humanList = await runCli([]);
  expect(humanList.code).toBe(0);
  expect(humanList.out).toContain("a1b2c3d4");
  expect(humanList.out).toContain("Acme/API#10 (2h)");
  expect(humanList.out).toContain("Answers review question");
  expect(humanList.out).toContain("Updated draft body");

  // CLI show prints full detail.
  const shown = await runCli(["show", "a1b2"]);
  expect(shown.code).toBe(0);
  expect(shown.out).toContain("id:        a1b2c3d4");
  expect(shown.out).toContain("Updated draft body");

  // CLI edit invokes editText and persists.
  const cliEdited = await runCli(["edit", "e5f6"], { editText: () => "Edited via CLI" });
  expect(cliEdited.code).toBe(0);
  expect(readDrafts(path).e5f60718!.text).toBe("Edited via CLI");

  // CLI approve dispatches and marks sent.
  const approved = await runCli(["approve", "a1b2"], {
    senders: { github: async () => "https://github.com/Acme/API/pull/10#issuecomment-1" },
  });
  expect(approved.code).toBe(0);
  expect(approved.out).toContain("Approved and sent draft a1b2c3d4 to Acme/API#10");
  expect(readDrafts(path).a1b2c3d4!.status).toBe("sent");

  // CLI discard marks discarded.
  const discarded = await runCli(["discard", "e5f6"]);
  expect(discarded.code).toBe(0);
  expect(readDrafts(path).e5f60718!.status).toBe("discarded");

  // Direct discardDraft fails on already discarded draft.
  expect(() => discardDraft(root, "e5f6", now)).toThrow("is discarded, not pending");

  // Empty pending list prints "no pending drafts".
  const emptyList = await runCli(["list"]);
  expect(emptyList.code).toBe(0);
  expect(emptyList.out).toBe("no pending drafts");
});

test("isDraftOnly recognizes --draft-only flag and WATCH_DRAFT_ONLY env", () => {
  expect(isDraftOnly(["/root"], {})).toBe(false);
  expect(isDraftOnly(["/root", "--draft-only"], {})).toBe(true);
  expect(isDraftOnly(["/root"], { WATCH_DRAFT_ONLY: "true" })).toBe(true);
  expect(isDraftOnly(["/root"], { WATCH_DRAFT_ONLY: "1" })).toBe(true);
  expect(isDraftOnly(["/root"], { WATCH_DRAFT_ONLY: "false" })).toBe(false);
});

test("slack-reply exposes stage_draft (allowlist-checked) and --draft-only disables direct write tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-slack-reply-drafts-"));
  mkdirSync(join(root, ".state"), { recursive: true });
  const now = Date.UTC(2026, 5, 10, 12, 0);
  const record: ReplyRecord = {
    at: now,
    targets: [
      {
        message: "acme:C1:1700.001",
        source: "acme",
        channel: "C1",
        ts: "1700.001",
        thread: "1700.001",
      },
    ],
    keys: ["acme:C1:1700.001"],
  };

  // Default mode exposes all tools including stage_draft.
  const fullServer = createSlackReplyServer({
    primary: root,
    record,
    itemKey: "triage-slack-1",
    now: () => now,
    loadConfig: () => TEST_CFG,
  });
  const fullClient = new Client({ name: "test-slack-full", version: "1" });
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  await Promise.all([fullServer.connect(s1), fullClient.connect(c1)]);
  try {
    const { tools } = await fullClient.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "dismiss",
      "mark_read",
      "react",
      "read_thread",
      "reply",
      "save",
      "snooze",
      "stage_draft",
    ]);
  } finally {
    await fullClient.close();
    await fullServer.close();
  }

  // --draft-only mode omits reply, react, mark_read, save; keeps read_thread, stage_draft, dismiss, snooze.
  const notified: string[][] = [];
  const draftServer = createSlackReplyServer({
    primary: root,
    record,
    itemKey: "triage-slack-1",
    draftOnly: true,
    now: () => now,
    loadConfig: () => TEST_CFG,
    sendNotify: async (argv) => {
      notified.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });
  const draftClient = new Client({ name: "test-slack-draft", version: "1" });
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  await Promise.all([draftServer.connect(s2), draftClient.connect(c2)]);
  try {
    const { tools } = await draftClient.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "dismiss",
      "read_thread",
      "snooze",
      "stage_draft",
    ]);

    // Out-of-scope message key is rejected without writing a draft.
    const bad = await draftClient.callTool({
      name: "stage_draft",
      arguments: { message: "evil:C9:999", text: "nope" },
    });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("message must be one of: acme:C1:1700.001");
    expect(Object.keys(readDrafts(draftsPath(root)))).toHaveLength(0);

    // Valid target stages a draft and sends Tell notification.
    const ok = await draftClient.callTool({
      name: "stage_draft",
      arguments: { text: "Draft Slack reply", rationale: "Safe staging" },
    });
    expect(ok.isError).toBeFalsy();
    const staged = Object.values(readDrafts(draftsPath(root)));
    expect(staged).toHaveLength(1);
    expect(staged[0]!).toMatchObject({
      itemKey: "triage-slack-1",
      kind: "slack",
      source: "acme",
      target: { channel: "C1", thread: "1700.001", ts: "1700.001", message: "acme:C1:1700.001" },
      text: "Draft Slack reply",
      rationale: "Safe staging",
      status: "pending",
    });
    expect(notified).toHaveLength(1);
    expect(notified[0]!.at(-1)).toContain(staged[0]!.id);
  } finally {
    await draftClient.close();
    await draftServer.close();
  }
});

test("action-mcp --draft-only disables direct comment/review tools and allowlist-checks stage_draft", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-action-mcp-drafts-"));
  mkdirSync(join(root, ".state"), { recursive: true });
  const now = Date.UTC(2026, 5, 10, 12, 0);
  const record: ReplyRecord = {
    at: now,
    targets: [],
    keys: ["work:Acme/API:#42:review:1", "eng:n1", "corp:OPS-7:c1"],
    github: [{ repo: "Acme/API", number: 42, source: "work" }],
    linear: [{ id: "ENG-12", source: "eng" }],
    jira: [{ key: "OPS-7", source: "corp" }],
  };

  const notified: string[][] = [];
  const server = createActionServer({
    primary: root,
    record,
    itemKey: "triage-action-1",
    draftOnly: true,
    now: () => now,
    loadConfig: () => TEST_CFG,
    sendNotify: async (argv) => {
      notified.push(argv);
      return { delivered: true, detail: "exit 0" };
    },
  });
  const client = new Client({ name: "test-action-draft", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "dismiss",
      "github_read_pr",
      "jira_read_issue",
      "linear_read_issue",
      "snooze",
      "stage_draft",
    ]);

    // Out-of-scope targets are rejected without writing drafts.
    const badGh = await client.callTool({
      name: "stage_draft",
      arguments: { kind: "github", repo: "evil/repo", number: 42, text: "hi" },
    });
    expect(badGh.isError).toBe(true);
    expect(textOf(badGh)).toContain("PR must be one of: Acme/API#42");

    const badLin = await client.callTool({
      name: "stage_draft",
      arguments: { kind: "linear", id: "ENG-999", text: "hi" },
    });
    expect(badLin.isError).toBe(true);

    const badJira = await client.callTool({
      name: "stage_draft",
      arguments: { kind: "jira", key: "OPS-999", text: "hi" },
    });
    expect(badJira.isError).toBe(true);
    expect(Object.keys(readDrafts(draftsPath(root)))).toHaveLength(0);

    // Valid GitHub, Linear, and Jira drafts succeed and notify.
    const okGh = await client.callTool({
      name: "stage_draft",
      arguments: { kind: "github", text: "Draft PR comment", rationale: "Checked tests" },
    });
    expect(okGh.isError).toBeFalsy();

    const okLin = await client.callTool({
      name: "stage_draft",
      arguments: { kind: "linear", text: "Draft Linear comment" },
    });
    expect(okLin.isError).toBeFalsy();

    const okJira = await client.callTool({
      name: "stage_draft",
      arguments: { kind: "jira", text: "Draft Jira comment" },
    });
    expect(okJira.isError).toBeFalsy();

    const staged = Object.values(readDrafts(draftsPath(root)));
    expect(staged).toHaveLength(3);
    expect(staged.map((d) => d.kind).sort()).toEqual(["github", "jira", "linear"]);
    expect(notified).toHaveLength(3);
  } finally {
    await client.close();
    await server.close();
  }
});

test("stageDraft pushes to Agent Inbox via spool instead of tell when upstream.mode is push", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-draft-push-"));
  const tellCalls: string[][] = [];
  const posted: Record<string, unknown>[] = [];
  try {
    const pushCfg: Config = {
      ...TEST_CFG,
      node: { ...TEST_CFG.node, id: "work-mac" },
      upstream: {
        ...TEST_CFG.upstream,
        mode: "push",
        inbox_url: "https://agent.example.test",
        token_env: "AGENT_INBOX_TOKEN",
      },
    };
    const res = await stageDraft({
      primary: root,
      itemKey: "triage-1",
      source: "github/prs",
      kind: "github",
      target: { repo: "acme/api", number: 42 },
      text: "Looks good to merge",
      env: { AGENT_INBOX_TOKEN: "inbox-secret" },
      loadConfig: () => pushCfg,
      sendNotify: async (argv) => {
        tellCalls.push(argv);
        return { delivered: true, detail: "ok" };
      },
      fetchFn: async (_url, init) => {
        posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    expect(res.notified).toBe(true);
    expect(tellCalls).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      kind: "update",
      node_id: "work-mac",
      tags: ["watch", "draft", "github"],
      project: "draft",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
