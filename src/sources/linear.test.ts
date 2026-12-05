import { expect, test } from "bun:test";
import {
  type Issue,
  type Notification,
  issueStateToSignals,
  notificationsToSignals,
} from "./linear";

const issue = { identifier: "ENG-7", title: "Checkout retries", url: "https://linear.app/i/ENG-7" };
const comment = (extra = {}) => ({
  body: "can you take this?",
  url: "https://linear.app/i/ENG-7#c1",
  externalUser: null,
  botActor: null,
  syncedWith: null,
  ...extra,
});
const note = (id: string, extra: Partial<Notification> = {}): Notification => ({
  id,
  type: "issueCommentMention",
  category: "mentions",
  createdAt: "2026-11-19T16:57:30.500Z",
  readAt: null,
  snoozedUntilAt: null,
  actor: { name: "Sam" },
  botActor: null,
  externalUserActor: null,
  issue,
  comment: comment(),
  ...extra,
});

test("only unread asks from teammates pass; mirrors, bots, and noise are dropped", () => {
  const now = Date.parse("2026-11-20T00:00:00Z");
  const signals = notificationsToSignals(
    "work",
    [
      note("keep"),
      note("github-pr", { actor: null, botActor: { id: "github" }, comment: null }),
      note("github-comment", { actor: null, externalUserActor: { id: "x" } }),
      note("slack-synced", { comment: comment({ syncedWith: [{ service: "slack" }] }) }),
      note("status", { category: "statusChanges", type: "issueStatusChanged" }),
      note("read", { readAt: "2026-11-19T17:00:00Z" }),
      note("snoozed", { snoozedUntilAt: "2026-11-21T00:00:00Z" }),
    ],
    now,
  );
  expect(signals).toEqual([
    {
      key: "work:keep",
      source: "work",
      kind: "linear",
      channel: "ENG-7",
      ts: "1795107450.500",
      time: "2026-11-19T16:57:30.500Z",
      author: "Sam",
      text: "issueCommentMention: Checkout retries — can you take this?",
      url: "https://linear.app/i/ENG-7#c1",
    },
  ]);
});

test("a looked-up issue marks my comments and keeps only people's latest 3", () => {
  const viewerId = "u-me";
  const issueComment = (
    id: string,
    createdAt: string,
    body: string,
    extra: Partial<NonNullable<Issue["comments"]>["nodes"][number]> = {},
  ) => ({
    id,
    body,
    createdAt,
    url: `https://linear.app/i/ENG-7#c-${id}`,
    user: { id: "u-sam", name: "Sam" },
    botActor: null,
    externalUser: null,
    syncedWith: null,
    ...extra,
  });

  // Pass comments newest-first (as Linear's first: 10 returns) to verify chronological slicing.
  const [state, ...comments] = issueStateToSignals("work", viewerId, {
    identifier: "ENG-7",
    title: "Checkout retries",
    url: "https://linear.app/i/ENG-7",
    updatedAt: "2026-11-19T17:05:00.000Z",
    priorityLabel: "High",
    state: { name: "In Progress" },
    assignee: { name: "Alex" },
    creator: { name: "Sam" },
    comments: {
      nodes: [
        issueComment("7", "2026-11-19T17:04:00.000Z", "thanks", {
          user: { id: "u-pat", name: "Pat" },
        }),
        issueComment("6", "2026-11-19T17:03:00.000Z", "synced from slack", {
          syncedWith: [{ service: "slack" }],
        }),
        issueComment("5", "2026-11-19T17:02:30.000Z", "external reply", {
          user: null,
          externalUser: { id: "ext-1" },
        }),
        issueComment("4", "2026-11-19T17:02:00.000Z", "PR linked", {
          user: null,
          botActor: { id: "github" },
        }),
        issueComment("3", "2026-11-19T17:01:30.000Z", "on it", {
          user: { id: viewerId, name: "Alex" },
        }),
        issueComment("2", "2026-11-19T17:01:00.000Z", "can you take this?"),
        issueComment("1", "2026-11-19T17:00:00.000Z", "older comment dropped"),
      ],
    },
  });

  expect(state).toEqual({
    key: "work:ENG-7:state",
    source: "work",
    kind: "linear",
    channel: "ENG-7",
    ts: "1795107900.000",
    time: "2026-11-19T17:05:00.000Z",
    author: "Sam",
    text: 'ENG-7 "Checkout retries": In Progress · assigned to Alex · High priority — https://linear.app/i/ENG-7',
    url: "https://linear.app/i/ENG-7",
  });
  expect(comments).toEqual([
    {
      key: "work:ENG-7:c2",
      source: "work",
      kind: "linear",
      channel: "ENG-7",
      ts: "1795107660.000",
      time: "2026-11-19T17:01:00.000Z",
      author: "Sam",
      text: "comment: Checkout retries — can you take this?",
      url: "https://linear.app/i/ENG-7#c-2",
    },
    {
      key: "work:ENG-7:c3",
      source: "work",
      kind: "linear",
      channel: "ENG-7",
      ts: "1795107690.000",
      time: "2026-11-19T17:01:30.000Z",
      author: "Alex",
      fromMe: true,
      text: "comment: Checkout retries — on it",
      url: "https://linear.app/i/ENG-7#c-3",
    },
    {
      key: "work:ENG-7:c7",
      source: "work",
      kind: "linear",
      channel: "ENG-7",
      ts: "1795107840.000",
      time: "2026-11-19T17:04:00.000Z",
      author: "Pat",
      text: "comment: Checkout retries — thanks",
      url: "https://linear.app/i/ENG-7#c-7",
    },
  ]);
});
