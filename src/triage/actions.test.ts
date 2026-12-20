import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../collectors/registry";
import {
  actionRuns,
  githubTarget,
  type Item,
  itemKey,
  jiraTarget,
  linearTarget,
  loudPriority,
  loudRuns,
  type Replies,
  recordReplies,
  replyTarget,
} from "./actions";
import { Config } from "../core/config";
import { record, repeat } from "../collectors/items";
import { tellArgv } from "./notify";
import { readState, type Signal } from "../collectors/signal";

const sig = (kind: string, channel: string, ts: string, thread?: string): Signal => ({
  key: `acme:${channel}:${ts}`,
  source: "acme",
  kind,
  channel,
  ts,
  time: "",
  author: "Sam",
  text: "",
  ...(thread ? { thread } : {}),
});

test("an action's agent may write only to its item's Slack threads", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "watch-actions-"));
  mkdirSync(join(stateDir, "slack", "acme"), { recursive: true });
  writeFileSync(
    join(stateDir, "slack", "acme", "channels_cache_v2.json"),
    JSON.stringify([{ id: "C1", name: "#ops" }]),
  );
  const item = (signals: Signal[]): Item => ({
    priority: "high",
    category: "incident",
    reason: "",
    signals,
  });
  const reply = sig("slack", "#ops", "1700000002.000000", "1700000001.000000");
  const one = item([sig("github", "acme/api", "1"), sig("slack", "#unknown", "1"), reply]);
  recordReplies(stateDir, one, Date.now());
  const { targets } = readState<Replies>(join(stateDir, "replies.json"))[itemKey(one)]!;

  // The channel id from the cache, the thread root, and nothing from GitHub or unknown channels.
  expect(replyTarget(targets)).toMatchObject({ channel: "C1", thread: "1700000001.000000" });
  expect(() => replyTarget(targets, "acme:#general:1700000003.000000")).toThrow("must be one of");

  const two = item([reply, sig("slack", "#ops", "1700000005.000000")]);
  recordReplies(stateDir, two, Date.now());
  const both = readState<Replies>(join(stateDir, "replies.json"))[itemKey(two)]!.targets;
  expect(() => replyTarget(both)).toThrow("several threads");
  expect(replyTarget(both, reply.key).thread).toBe("1700000001.000000");

  // An item without Slack messages is still recorded, so its agent can settle its follow-ups.
  const pr = item([sig("github", "acme/api", "2")]);
  recordReplies(stateDir, pr, Date.now());
  const record = readState<Replies>(join(stateDir, "replies.json"))[itemKey(pr)]!;
  expect(record.keys).toEqual(["acme:acme/api:2"]);
  expect(() => replyTarget(record.targets)).toThrow("no Slack messages");
});

test("a command action forces a notification only for items its signal filter matches", () => {
  const {
    standalone_triage: { actions },
  } = Config.parse({
    schema_version: 2,
    standalone_triage: {
      categories: { fyi: "x" },
      actions: {
        deploy: {
          when: {
            sources: ["slack/acme"],
            min_priority: "low",
            channels: ["#deploys"],
            to: ["me"],
            bot: true,
            text: "please verify|now on staging",
          },
          run: "true",
        },
      },
    },
  });
  const low = (s: Partial<Signal>): Item => ({
    priority: "low",
    category: "fyi",
    reason: "",
    signals: [{ ...sig("slack", "#deploys", "1"), ...s }],
  });
  const loud = (item: Item) => loudRuns(actionRuns(actions, [item], Date.now())).length > 0;

  expect(loud(low({ to: "me", bot: true, text: "PR #1 is now on Staging" }))).toBe(true);
  expect(loud(low({ channel: "#general", to: "others", text: "invite?" }))).toBe(false);
  expect(loud(low({ to: "me", text: "please verify" }))).toBe(false); // not a bot
  expect(loud(low({ to: "me", bot: true, text: "deploy failed" }))).toBe(false);
});

test("repeated items skip command actions while built-in actions still run", () => {
  const {
    standalone_triage: { actions },
  } = Config.parse({
    schema_version: 2,
    standalone_triage: {
      categories: { incident: "x", fyi: "x" },
      actions: {
        investigate: { when: { min_priority: "high" }, run: "true" },
        clear: { when: { min_priority: "none" }, do: ["mark_read"] },
      },
    },
  });
  const now = Date.UTC(2026, 0, 2, 8, 0);
  const repeated: Item = {
    priority: "high",
    category: "incident",
    reason: "Outage",
    signals: [sig("slack", "#ops", "1")],
  };
  const fresh: Item = {
    priority: "high",
    category: "incident",
    reason: "New outage",
    signals: [sig("slack", "#ops", "2")],
  };
  const sent = record({}, [repeated], now - 3600_000, 0);
  const runs = actionRuns(actions, [repeated, fresh], now, (i) => repeat(sent, i));

  expect(runs.map((r) => [r.name, r.item.reason])).toEqual([
    ["clear", "Outage"],
    ["investigate", "New outage"],
    ["clear", "New outage"],
  ]);
  expect(loudRuns(runs).map((r) => r.item.reason)).toEqual(["New outage"]);
});

test("loud command actions below min_priority never pass none to tellArgv", () => {
  const cfg = Config.parse({
    schema_version: 2,
    standalone_triage: {
      categories: { fyi: "x" },
      notify: {
        min_priority: "normal",
        args: { low: ["--pushover-priority", "low"], normal: ["--pushover-priority", "normal"] },
      },
      actions: {
        ping: { when: { min_priority: "none" }, run: "true" },
      },
    },
  });
  const item = (priority: Item["priority"]): Item => ({
    priority,
    category: "fyi",
    reason: "Heads up",
    signals: [sig("slack", "#ops", priority)],
  });
  const noneRuns = loudRuns(actionRuns(cfg.standalone_triage.actions, [item("none")], Date.now()));
  const pNone = loudPriority(noneRuns);
  expect(pNone).toBe("low");
  expect(tellArgv("/tmp", cfg.standalone_triage.notify, pNone, "t", "b")).toContain(
    "--pushover-priority",
  );

  const mixedRuns = loudRuns(
    actionRuns(cfg.standalone_triage.actions, [item("none"), item("normal")], Date.now()),
  );
  expect(loudPriority(mixedRuns)).toBe("normal");
});

test("recordReplies extracts allowlisted GitHub, Linear, and Jira targets and rejects out-of-scope refs", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "watch-actions-trackers-"));
  const cfg = Config.parse({
    schema_version: 2,
    collectors: {
      github: { work: { repos: ["Acme/API", "Acme/Web"] } },
      linear: { eng: {} },
      jira: { corp: { url: "https://corp.atlassian.net" } },
    },
    standalone_triage: { categories: { review: "x" } },
  });
  const now = Date.UTC(2026, 5, 1, 12, 0);
  // Seed an expired entry to verify 7-day TTL pruning still runs.
  const staleItem: Item = {
    priority: "low",
    category: "review",
    reason: "old",
    signals: [sig("github", "Acme/API", "1")],
  };
  recordReplies(stateDir, staleItem, now - 8 * 864e5, { cfg });

  const ghSig: Signal = {
    key: "work:Acme/API:#42:review:100",
    source: "work",
    kind: "github",
    channel: "Acme/API",
    stream: "Acme/API#42:review",
    ts: "100.000",
    time: "",
    author: "Sam",
    text: "Review requested",
    url: "https://github.com/Acme/API/pull/42",
  };
  const slackSig: Signal = {
    key: "acme:#ops:200",
    source: "acme",
    kind: "slack",
    channel: "#ops",
    ts: "200.000",
    time: "",
    author: "Pat",
    // Mentions configured repo (different case), unconfigured repo, and unverified issue key.
    text: "See acme/web#7, evil/repo#99, and UNVERIFIED-55",
  };
  const linSig: Signal = {
    key: "eng:n1",
    source: "eng",
    kind: "linear",
    channel: "ENG-12",
    ts: "300.000",
    time: "",
    author: "Lee",
    text: "comment",
  };
  const jiraSig: Signal = {
    key: "corp:OPS-7:c1",
    source: "corp",
    kind: "jira",
    channel: "OPS-7",
    ts: "400.000",
    time: "",
    author: "Kim",
    text: "comment",
  };
  const item: Item = {
    priority: "high",
    category: "review",
    reason: "Needs review",
    signals: [ghSig, slackSig, linSig, jiraSig],
  };
  const checked = new Map<string, string[]>([
    [
      slackSig.key,
      [
        "github:acme/api#42", // duplicate of ghSig
        "github:evil/other#1", // unconfigured repo
        "linear:eng:ENG-34", // looked-up Linear issue in configured source
        "linear:unknown:ENG-99", // unconfigured Linear source
        "jira:corp:OPS-8", // looked-up Jira issue in configured source
        "jira:unknown:OPS-99", // unconfigured Jira source
      ],
    ],
  ]);

  recordReplies(stateDir, item, now, { cfg, checked });
  const all = readState<Replies>(join(stateDir, "replies.json"));
  expect(all[itemKey(staleItem)]).toBeUndefined();

  const rec = all[itemKey(item)]!;
  expect(rec.github).toEqual([
    { repo: "Acme/API", number: 42, source: "work" },
    { repo: "Acme/Web", number: 7, source: "work" },
  ]);
  expect(rec.linear).toEqual([
    { id: "ENG-12", source: "eng" },
    { id: "ENG-34", source: "eng" },
  ]);
  expect(rec.jira).toEqual([
    { key: "OPS-7", source: "corp" },
    { key: "OPS-8", source: "corp" },
  ]);

  // Target resolvers: strict allowlist enforcement and single-target default resolution.
  expect(() => githubTarget(rec.github!)).toThrow("several GitHub PRs");
  expect(githubTarget(rec.github!, { repo: "acme/web", number: 7 })).toEqual({
    repo: "Acme/Web",
    number: 7,
    source: "work",
  });
  expect(githubTarget([rec.github![0]!])).toEqual({ repo: "Acme/API", number: 42, source: "work" });
  expect(() => githubTarget(rec.github!, { repo: "evil/repo", number: 99 })).toThrow("PR must be");

  expect(() => linearTarget(rec.linear!)).toThrow("several Linear issues");
  expect(linearTarget(rec.linear!, "eng-12")).toEqual({ id: "ENG-12", source: "eng" });
  expect(linearTarget([rec.linear![0]!])).toEqual({ id: "ENG-12", source: "eng" });
  expect(() => linearTarget(rec.linear!, "ENG-999")).toThrow("Linear issue must be");

  expect(() => jiraTarget(rec.jira!)).toThrow("several Jira issues");
  expect(jiraTarget(rec.jira!, "ops-8")).toEqual({ key: "OPS-8", source: "corp" });
  expect(jiraTarget([rec.jira![0]!])).toEqual({ key: "OPS-7", source: "corp" });
  expect(() => jiraTarget(rec.jira!, "OPS-999")).toThrow("Jira issue must be");
});
