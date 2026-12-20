import { expect, test } from "bun:test";
import { type Issue, issueStateToSignals, issuesToSignals, jiraMyself, jiraOutcome } from "./jira";

const ME = "me-1";
const person = (accountId: string) => ({
  accountId,
  displayName: "Sam Lee",
  accountType: "atlassian",
});
const bot = { accountId: "auto", displayName: "Automation for Jira", accountType: "app" };
const at = "2026-11-19T16:57:30.500+0000";
const old = "2026-11-18T00:00:00.000+0000";

const issue = (
  key: string,
  assignee: string | null,
  comments: [string, typeof bot, string, string][],
): Issue => ({
  key,
  fields: {
    summary: `${key} summary`,
    assignee: assignee ? { accountId: assignee } : null,
    reporter: null,
    comment: {
      comments: comments.map(([id, author, body, created]) => ({ id, author, body, created })),
    },
  },
});

test("keeps people's comments on my issues or mentioning me, and assignments to me", () => {
  const watched = issue("OPS-2", "other", [
    ["21", person("sam"), `[~accountid:${ME}] thoughts?`, at],
    ["22", person("sam"), "unrelated chatter", at],
  ]);
  const mine = issue("OPS-1", ME, [
    ["11", person("sam"), "blocked on you", at],
    ["12", bot, "PR merged", at],
    ["13", person(ME), "my own reply", at],
    ["14", person("sam"), "before the window", old],
  ]);
  mine.changelog = {
    histories: [
      { id: "1", author: person("sam"), created: at, items: [{ field: "assignee", to: ME }] },
      { id: "2", author: person(ME), created: at, items: [{ field: "assignee", to: ME }] },
      { id: "3", author: bot, created: at, items: [{ field: "assignee", to: ME }] },
    ],
  };
  const signals = issuesToSignals(
    "work",
    "https://acme.atlassian.net/",
    ME,
    [mine, watched],
    "2026-11-19T00:00:00Z",
  );
  expect(signals.map((s) => [s.key, s.text])).toEqual([
    ["work:OPS-1:c11", "comment: OPS-1 summary — blocked on you"],
    ["work:OPS-1:a1", "assigned to me: OPS-1 summary"],
    ["work:OPS-2:c21", "comment: OPS-2 summary — @me thoughts?"],
  ]);
  expect(signals[0]).toMatchObject({
    ts: "1795107450.500",
    time: "2026-11-19T16:57:30.500Z",
    author: "Sam Lee",
    url: "https://acme.atlassian.net/browse/OPS-1?focusedCommentId=11",
  });
});

test("a looked-up issue marks my comments and keeps only people's latest", () => {
  const comment = (id: string, author: typeof bot, body: string) => ({
    id,
    author,
    body,
    created: at,
  });
  const [state, ...comments] = issueStateToSignals("acme", "https://acme.atlassian.net/", ME, {
    key: "OPS-7",
    fields: {
      summary: "Rotate keys",
      updated: at,
      status: { name: "In Progress" },
      priority: { name: "High" },
      assignee: person(ME),
      reporter: person("sam"),
      comment: {
        comments: [
          comment("1", person("sam"), "first"),
          comment("2", person("sam"), "can [~accountid:me-1] take this?"),
          comment("3", person(ME), "on it"),
          comment("4", bot, "transitioned"),
          comment("5", person("pat"), "thanks [~accountid:sam]"),
        ],
      },
    },
  });
  expect(state!.text).toBe(
    'OPS-7 "Rotate keys": In Progress · assigned to me · High priority — https://acme.atlassian.net/browse/OPS-7',
  );
  expect(comments.map((c) => [c.text, c.fromMe])).toEqual([
    ["comment: Rotate keys — can @me take this?", undefined],
    ["comment: Rotate keys — on it", true],
    ["comment: Rotate keys — thanks @someone", undefined],
  ]);
  // Same keys as collected comments, so one already in the run isn't repeated as context.
  expect(comments[0]!.key).toBe("acme:OPS-7:c2");
});

test("jiraMyself caches per workspace URL and evicts on rejection", async () => {
  const srcA = { url: "https://cache-a.atlassian.net/" };
  const srcASlashless = { url: "https://cache-a.atlassian.net" };
  const srcB = { url: "https://cache-b.atlassian.net" };

  let calls = 0;
  let failNext = true;
  const fakeGet = (async (source: { url: string }) => {
    calls++;
    await Bun.sleep(5);
    if (failNext) {
      failNext = false;
      throw new Error("transient 503");
    }
    return { accountId: `id:${source.url}`, displayName: "Me", accountType: "atlassian" };
  }) as unknown as typeof import("./jira").jiraGet;

  // A transient failure is not cached.
  await expect(jiraMyself("work", srcA, "auth", fakeGet)).rejects.toThrow("transient 503");
  expect(calls).toBe(1);

  // Concurrent and subsequent calls for the same workspace share one fetch.
  const [u1, u2] = await Promise.all([
    jiraMyself("work", srcA, "auth", fakeGet),
    jiraMyself("work", srcASlashless, "auth", fakeGet),
  ]);
  const u3 = await jiraMyself("work", srcA, "auth", fakeGet);
  expect(u1.accountId).toBe("id:https://cache-a.atlassian.net/");
  expect(u2).toEqual(u1);
  expect(u3).toEqual(u1);
  expect(calls).toBe(2);

  // A different workspace URL fetches separately.
  const uB = await jiraMyself("other", srcB, "auth", fakeGet);
  expect(uB.accountId).toBe("id:https://cache-b.atlassian.net");
  expect(calls).toBe(3);
});

test("jiraOutcome extracts assignee, statusCategory, and my latest comment timestamp", async () => {
  const src = { url: "https://outcome.atlassian.net/" };
  const env = { JIRA_OUT_EMAIL: "me@acme.com", JIRA_OUT_API_TOKEN: "tok" };
  let myselfCalls = 0;
  let issuePath = "";
  const fakeGet = (async (_source: { url: string }, _auth: string, path: string) => {
    if (path === "/rest/api/2/myself") {
      myselfCalls++;
      return { accountId: ME, displayName: "Me", accountType: "atlassian" };
    }
    issuePath = path;
    return {
      key: "OPS-42",
      fields: {
        assignee: { accountId: "other" },
        status: { name: "Resolved", statusCategory: { key: "done", name: "Done" } },
        comment: {
          comments: [
            { id: "1", author: person(ME), created: "2026-11-19T10:00:00.000+0000" },
            { id: "2", author: person("sam"), created: "2026-11-19T15:00:00.000+0000" },
            { id: "3", author: person(ME), created: "2026-11-19T12:00:00.000+0000" },
          ],
        },
      },
    };
  }) as unknown as typeof import("./jira").jiraGet;

  const first = await jiraOutcome("out", src, "OPS-42", env, fakeGet);
  expect(issuePath).toBe("/rest/api/2/issue/OPS-42?fields=assignee,status,comment");
  expect(first).toEqual({
    assigneeAccountId: "other",
    assignedToMe: false,
    statusCategory: "Done",
    myLatestCommentAt: "2026-11-19T12:00:00.000+0000",
  });

  // Subsequent outcome lookups reuse cached jiraMyself.
  await jiraOutcome("out", src, "OPS-42", env, fakeGet);
  expect(myselfCalls).toBe(1);
});
