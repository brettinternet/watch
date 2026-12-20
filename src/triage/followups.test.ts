import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Item } from "./actions";
import { Config, inWorkHours, nextWorkStart } from "../core/config";
import * as F from "./followups";
import type { Evidence, Followups } from "./followups";
import { type Signal, writeState } from "../collectors/signal";
import type { JiraOutcome } from "../collectors/sources/jira";
import type { Mine, SavedItem } from "../collectors/sources/slack";

const work: Config["standalone_triage"]["work_hours"] = {
  days: ["mon", "tue", "wed", "thu", "fri"],
  start: 8,
  end: 18,
};
const at = (day: number, hour: number) => new Date(2026, 10, day, hour).getTime(); // Nov 2026, local
const ts = (ms: number) => (ms / 1000).toFixed(6);

const slack = (text: string, ms: number, extra: Partial<Signal> = {}): Signal => ({
  key: `acme:@sam:${ts(ms)}`,
  source: "acme",
  kind: "slack",
  channel: "@sam",
  ts: ts(ms),
  time: new Date(ms).toISOString(),
  author: "Sam",
  text,
  to: "dm",
  ...extra,
});
const review = (n: number, ms: number): Signal => ({
  key: `work:acme/api:#${n}:review:${ms}`,
  source: "work",
  kind: "github",
  channel: "acme/api",
  stream: `acme/api#${n}:review`,
  ts: ts(ms),
  time: new Date(ms).toISOString(),
  author: "pat",
  text: `Review requested: PR ${n}`,
});
/** What a run saw at `now`; `mine` undefined means the Slack session failed to open. */
const evidence = (
  now: number,
  signals: Signal[],
  mine: Mine[] | undefined,
  ran = ["slack/acme"],
  prs: Evidence["prs"] = new Map(),
  reacted: Record<string, string[]> = {},
): Evidence => ({
  ran: new Set(ran),
  signals,
  now,
  slack: new Map(
    mine
      ? [
          [
            "acme",
            { mine, reacted: new Map(Object.entries(reacted)), maxChannels: 30, maxMessages: 10 },
          ],
        ]
      : [],
  ),
  prs,
});
const item = (signals: Signal[], priority: Item["priority"], category: string): Item => ({
  priority,
  category,
  reason: signals.at(-1)!.text,
  signals,
});
const settings = Config.parse({ schema_version: 2 }).standalone_triage.followups;
const opts = (now: number, notified = true, signals: Signal[] = []) =>
  ({
    notified,
    minPriority: "normal",
    now,
    work,
    first: settings.first,
    signals,
    repos: new Set(["acme/api"]),
  }) as const;
const track = F.track;
const update = (l: Followups, ev: Evidence, cfg = settings) => F.update(l, ev, cfg);
const due = (l: Followups, ev: Evidence, fresh: Signal[]) =>
  F.due(l, ev, fresh, settings.reminders);
const remind = (l: Followups, ids: string[], now: number) =>
  F.remind(l, ids, now, work, settings.again);
const open = (l: Followups) => Object.values(l).filter((x) => !x.closed);
const reason = (l: Followups) => Object.values(l)[0]!.closed?.reason;

test("off days are weekend days: no work hours, and the next work start skips them", () => {
  const parse = (off: string[]) =>
    Config.safeParse({
      schema_version: 2,
      standalone_triage: {
        categories: { fyi: "x" },
        work_hours: { ...work, off },
      },
    });
  const off = parse(["2026-11-27..2026-11-30", "2026-12-02"]).data!.standalone_triage.work_hours;
  expect(inWorkHours(off, new Date(at(27, 10)))).toBe(false);
  expect(inWorkHours(off, new Date(at(26, 10)))).toBe(true);
  expect(nextWorkStart(off, at(26, 16))).toBe(new Date(2026, 11, 1, 8).getTime());
  expect(nextWorkStart(off, at(30, 23))).toBe(new Date(2026, 11, 1, 8).getTime());
  expect(nextWorkStart(off, new Date(2026, 11, 1, 16).getTime())).toBe(
    new Date(2026, 11, 3, 8).getTime(),
  );
  expect(parse(["2026-02-30"]).success).toBe(false);
  expect(parse(["2026-12-02..2026-12-01"]).success).toBe(false);
});

test("a notified ask reminds on the work-hours clock twice while unread, once after I read it", () => {
  const asked = at(20, 17); // Friday 17:00
  const ask = slack("can you approve the rollout?", asked);
  let ledger = track({}, [item([ask], "normal", "request")], [ask], opts(asked));
  const unread = (now: number) => evidence(now, [ask], []);

  // Four work hours from Friday 17:00 is Monday 11:00.
  expect(due(ledger, unread(at(23, 10)), [])).toEqual([]);
  const first = due(ledger, unread(at(23, 11)), []);
  expect(first.map(([, l]) => l.ask)).toEqual(["Sam · @sam: can you approve the rollout?"]);

  ledger = remind(ledger, [first[0]![0]], at(23, 11));
  expect(due(ledger, unread(at(23, 17)), [])).toEqual([]);
  // Twelve work hours on is Tuesday 13:00. Without a digest, a read ask then expires.
  const noDigest = { ...settings, digest: false as const };
  expect(due(ledger, unread(at(24, 12)), [])).toEqual([]);
  expect(reason(update(ledger, evidence(at(24, 13), [], []), noDigest))).toBe("expired");
  ledger = remind(ledger, [first[0]![0]], at(24, 13));
  expect(open(update(ledger, unread(at(25, 15))))).toHaveLength(1); // the digest keeps it
  ledger = update(ledger, unread(at(25, 15)), noDigest); // Wednesday 15:00, next due
  expect(open(ledger)).toEqual([]);
  expect(reason(ledger)).toBe("expired");
});

test("a Slack ask closes on my later reply in its conversation, not an earlier or unrelated one", () => {
  const asked = at(23, 9);
  const later = at(23, 15);
  const ask = slack("thoughts on the plan?", asked, {
    channel: "#ops",
    thread: ts(asked - 60_000),
    to: "me",
  });
  const ledger = track({}, [item([ask], "normal", "request")], [ask], opts(asked));
  const reply = (ms: number, thread?: string): Mine => ({
    channel: "#ops",
    ts: ts(ms),
    ...(thread ? { thread } : {}),
  });

  // Earlier, top-level, and other-thread messages don't answer a channel thread.
  const stale = [reply(asked - 1000, ask.thread), reply(asked + 1000), reply(asked + 1000, "1.0")];
  expect(open(update(ledger, evidence(later, [], stale)))).toHaveLength(1);
  // A Slack session that failed to open can't tell, so the loop neither closes nor reminds.
  expect(open(update(ledger, evidence(later, [], undefined)))).toHaveLength(1);
  expect(due(ledger, evidence(later, [], undefined), [])).toEqual([]);

  const answered = update(ledger, evidence(later, [], [reply(asked + 1000, ask.thread)]));
  expect(reason(answered)).toBe("replied in Slack");
  // Any reaction of mine on the ask answers it too; on the thread's root, only a ✅ does.
  const react = (m: string, emoji: string) =>
    evidence(later, [], [], ["slack/acme"], new Map(), { [m]: [emoji] });
  expect(open(update(ledger, react(`#ops:${ask.thread}`, "eyes")))).toHaveLength(1);
  expect(reason(update(ledger, react(`#ops:${ask.ts}`, "eyes")))).toBe("reacted in Slack");
  expect(reason(update(ledger, react(`#ops:${ask.thread}`, "white_check_mark")))).toBe(
    "checked off in Slack",
  );
});

test("a loop with one uncheckable anchor doesn't remind", () => {
  const asked = at(23, 9);
  const dm = slack("can you review #7?", asked);
  const pr = review(7, asked);
  const ledger = track({}, [item([dm, pr], "normal", "review")], [dm, pr], opts(asked));

  expect(due(ledger, evidence(at(23, 15), [dm, pr], [], ["slack/acme"]), [])).toEqual([]);
  const both = evidence(at(23, 15), [dm, pr], [], ["slack/acme", "github/work"]);
  expect(due(ledger, both, [])).toHaveLength(1);
});

test("a GitHub review request closes only when its source ran and no longer lists it", () => {
  const asked = at(23, 9);
  const later = at(23, 15);
  const pr = review(7, asked);
  const generic = { ...item([pr], "normal", "review"), reason: "A PR needs my review." };
  const ledger = track({}, [generic], [pr], opts(asked));
  // The PR's own number and title, not the LLM's reason, which can read the same for every PR.
  expect(open(ledger).map((l) => l.ask)).toEqual(["pat · acme/api#7: Review requested: PR 7"]);
  // An item spanning PRs names each one.
  const two = { ...item([review(8, asked), review(9, asked)], "normal", "review"), reason: "x" };
  const both = track({}, [two], two.signals, opts(asked));
  expect(open(both).map((l) => l.ask)).toEqual(["pat · acme/api#8, acme/api#9: x"]);

  expect(open(update(ledger, evidence(later, [], undefined, [])))).toHaveLength(1); // gh failed
  const stillRequested = evidence(later, [review(7, asked)], undefined, ["github/work"]);
  expect(open(update(ledger, stillRequested))).toHaveLength(1);
  const gone = update(ledger, evidence(later, [], undefined, ["github/work"]));
  expect(reason(gone)).toBe("reviewed or no longer requested");
});

test("a direct message the LLM rated low reminds quietly only while known unread", () => {
  const asked = at(23, 9);
  const later = at(23, 13);
  const dm = slack("got a sec?", asked);
  const ledger = track({}, [item([dm], "none", "noise")], [dm], opts(asked, false));
  expect(open(ledger)).toMatchObject([{ silent: true, priority: "low" }]);

  expect(due(ledger, evidence(later, [dm], []), []).length).toBe(1); // still unread
  expect(reason(update(ledger, evidence(later, [], [])))).toBe("read without reply");

  // When the unread scan hit its channel cap, a missing message may just be unscanned.
  const busy = Array.from({ length: 30 }, (_, i) =>
    slack("hi", asked + 1000, { channel: `@u${i}`, key: `acme:@u${i}:x` }),
  );
  const cut = update(ledger, evidence(later, busy, []));
  expect(open(cut)).toHaveLength(1);
  expect(due(cut, evidence(later, busy, []), [])).toEqual([]);

  // Bots don't get a safety net.
  const bot = slack("your build passed", asked, { bot: true });
  expect(track({}, [item([bot], "none", "noise")], [bot], opts(asked, false))).toEqual({});
});

test("a later top-level message answers a DM but not a channel ask", () => {
  const asked = at(23, 9);
  const top = { ts: ts(asked + 1000) };
  const dm = slack("lunch?", asked);
  const post = slack("@me can you look?", asked, { channel: "#ops", to: "me" });
  const loop = (s: Signal) => track({}, [item([s], "normal", "request")], [s], opts(asked));

  expect(reason(update(loop(dm), evidence(at(23, 10), [], [{ channel: "@sam", ...top }])))).toBe(
    "replied in Slack",
  );
  expect(
    open(update(loop(post), evidence(at(23, 10), [], [{ channel: "#ops", ...top }]))),
  ).toHaveLength(1);
});

test("a Slack ask about a requested review is one loop, closed by the review, not a reply", () => {
  const asked = at(23, 9);
  const pr = review(7, asked - 3_600_000);
  const url = "<https://github.com/acme/api/pull/7|acme/api#7>";
  const ask = slack(`can you review ${url}?`, asked);
  const reply: Mine = { channel: "@sam", ts: ts(asked + 1000) };

  // The review request opened a loop an hour ago; Sam's ask about the same PR replaces it.
  let ledger = track({}, [item([pr], "normal", "review")], [pr], opts(asked - 3_600_000));
  ledger = track(ledger, [item([ask], "normal", "request")], [ask], opts(asked, true, [pr]));
  expect(open(ledger).map((l) => l.ask)).toEqual([`Sam · @sam: can you review ${url}?`]);

  const ran = ["slack/acme", "github/work"];
  expect(open(update(ledger, evidence(at(23, 15), [pr], [reply], ran)))).toHaveLength(1);
  const reviewed = update(ledger, evidence(at(23, 15), [], [reply], ran));
  expect(open(reviewed)).toEqual([]);
  expect(Object.values(reviewed).at(-1)!.closed?.reason).toBe("reviewed or no longer requested");

  // A PR no source reported isn't linked, so its absence can't close the ask.
  const other = track({}, [item([ask], "normal", "request")], [ask], opts(asked));
  expect(open(update(other, evidence(at(23, 15), [], [], ran)))).toHaveLength(1);
});

test("a Slack ask about a PR closes once every PR it names merges or I review it after the ask", () => {
  const asked = at(23, 9);
  const later = at(23, 15);
  const iso = (ms: number) => new Date(ms).toISOString();
  const ask = slack("can you merge acme/api#7 and acme/api#8? also other/repo#1", asked);
  const ledger = track({}, [item([ask], "normal", "request")], [ask], opts(asked));
  expect(open(ledger)[0]!.prs).toEqual(["github:acme/api#7", "github:acme/api#8"]);
  expect(F.watchedPrs(ledger, [])).toEqual(["github:acme/api#7", "github:acme/api#8"]);

  const pr = (state: "OPEN" | "MERGED", closed?: number, reviewed?: number) => ({
    state,
    closedAt: closed ? iso(closed) : null,
    viewerLatestReview: reviewed ? { submittedAt: iso(reviewed) } : null,
  });
  const run = (seven: ReturnType<typeof pr>, eight?: ReturnType<typeof pr>) =>
    update(
      ledger,
      evidence(
        later,
        [ask],
        [],
        ["slack/acme"],
        new Map([
          ["github:acme/api#7", seven],
          ...(eight ? [["github:acme/api#8", eight] as const] : []),
        ]),
      ),
    );

  // One merged and one not looked up, or merged before the ask, leaves the ask open.
  expect(open(run(pr("MERGED", later)))).toHaveLength(1);
  expect(open(run(pr("MERGED", later), pr("MERGED", asked - 1000)))).toHaveLength(1);
  expect(reason(run(pr("MERGED", later), pr("OPEN", undefined, later)))).toBe("PR merged");

  // A bare #N the LLM resolved and looked up is watched like a link.
  const bare = slack("can you merge #9?", asked);
  const checked = new Map([[bare.key, ["github:acme/api#9"]]]);
  const resolved = track({}, [item([bare], "normal", "request")], [bare], {
    ...opts(asked),
    checked,
  });
  expect(open(resolved)[0]!.prs).toEqual(["github:acme/api#9"]);
});

test("a new ask in the same thread replaces its loop, but a silent one never does", () => {
  const asked = at(23, 9);
  const root = ts(asked - 60_000);
  const first = slack("review this?", asked, { channel: "#ops", thread: root, to: "me" });
  const later = slack("ping?", asked + 3_600_000, { channel: "#ops", thread: root, to: "me" });
  const ledger = track({}, [item([first], "normal", "request")], [first], opts(asked));

  const quiet = track(ledger, [item([later], "low", "fyi")], [later], opts(asked, false));
  expect(open(quiet).map((l) => l.ask)).toEqual(["Sam · #ops: review this?"]);

  const loud = track(ledger, [item([later], "normal", "request")], [later], opts(asked));
  expect(open(loud).map((l) => l.ask)).toEqual(["Sam · #ops: ping?"]);
  expect(Object.values(loud).find((l) => l.closed)?.closed?.reason).toStartWith("superseded");
});

test("with reminders off, a digest lists what still waits and keeps it open until handled", () => {
  const asked = at(23, 9);
  const later = at(24, 9);
  const dm = slack("can you approve the rollout?", asked);
  const quiet = slack("got a sec?", asked, { channel: "@kim", key: "acme:@kim:1" });
  const cfg = Config.parse({
    schema_version: 2,
    standalone_triage: { followups: { reminders: 0 } },
  }).standalone_triage.followups;
  const opened = { ...opts(asked), first: cfg.first };
  const ledger = track({}, [item([dm], "normal", "request")], [dm, quiet], opened);
  const unread = evidence(later, [dm, quiet], []);

  expect(F.due(ledger, unread, [], cfg.reminders)).toEqual([]);
  expect(F.digest(ledger, evidence(at(23, 12), [dm, quiet], []))).toEqual([]); // not 4h yet
  // A silent loop is listed only while unread; the loud one regardless.
  const listed = (ev: Evidence) => F.digest(ledger, ev).map(([, l]) => l.silent ?? false);
  expect(listed(unread)).toEqual([false, true]);
  expect(listed(evidence(later, [], []))).toEqual([false]);
  // Days later, past where two reminders would have expired it, the loud loop is still open.
  const friday = update(ledger, evidence(at(27, 17), [dm], []), cfg);
  expect(open(friday).map((l) => l.ask)).toEqual(["Sam · @sam: can you approve the rollout?"]);
});

test("watchedSlackReactions skips already-replied anchors and entity-linked loops", () => {
  const asked = at(23, 9);
  const root = ts(asked - 60_000);
  const unanswered = slack("check this?", asked, { channel: "#ops", thread: root, to: "me" });
  const answered = slack("replied already?", asked, { channel: "@sam", key: "acme:@sam:2" });
  const pr = review(7, asked - 1_000);
  const prAsk = slack("review acme/api#7", asked, { channel: "#eng", key: "acme:#eng:3" });
  const ledger = track(
    {},
    [
      item([unanswered], "normal", "request"),
      item([answered], "normal", "request"),
      item([prAsk], "normal", "request"),
    ],
    [unanswered, answered, prAsk],
    opts(asked, true, [pr]),
  );
  const mine = new Map([["acme", [{ channel: "@sam", ts: ts(asked + 60_000) }]]]);
  const watched = F.watchedSlackReactions(ledger, mine).get("acme") ?? [];
  expect(watched.map((a) => `${a.channel}:${a.ts}`)).toEqual([
    `#ops:${unanswered.ts}`,
    `#ops:${root}`,
  ]);
});

test("Jira asks anchor on jira/<source>:<ISSUE-KEY> and close on comment, Done, or reassignment", () => {
  const asked = at(23, 9);
  const later = at(23, 15);
  const jiraSig = (issue: string, suffix: string, text: string, ms = asked): Signal => ({
    key: `work:${issue}:${suffix}`,
    source: "work",
    kind: "jira",
    channel: issue,
    ts: (ms / 1000).toFixed(3),
    time: new Date(ms).toISOString(),
    author: "Sam Lee",
    text,
    url: `https://acme.atlassian.net/browse/${issue}`,
  });

  const commentAsk = jiraSig("OPS-1", "c11", "comment: OPS-1 — @me can you check?");
  const assignAsk = jiraSig("OPS-2", "a1", "assigned to me: OPS-2");
  expect(F.conv(commentAsk)).toBe("jira/work:OPS-1");
  expect(F.conv(assignAsk)).toBe("jira/work:OPS-2");

  const ledger = track(
    {},
    [item([commentAsk], "normal", "request"), item([assignAsk], "normal", "request")],
    [commentAsk, assignAsk],
    opts(asked),
  );
  expect(open(ledger)).toHaveLength(2);
  expect(F.watchedJira(ledger)).toEqual([
    { key: "jira/work:OPS-1", source: "work", issue: "OPS-1" },
    { key: "jira/work:OPS-2", source: "work", issue: "OPS-2" },
  ]);

  const ev = (outcomes: Record<string, JiraOutcome>, ran = ["jira/work"]): Evidence => ({
    ...evidence(later, [], undefined, ran),
    jira: new Map(Object.entries(outcomes)),
  });
  const pending: JiraOutcome = {
    assigneeAccountId: "me-1",
    assignedToMe: true,
    statusCategory: "In Progress",
    myLatestCommentAt: new Date(asked - 1000).toISOString(),
  };

  // Missing outcome (fetch failure) or unrun source leaves loops open and suppresses reminders.
  expect(open(update(ledger, ev({})))).toHaveLength(2);
  expect(due(ledger, ev({}), [])).toEqual([]);
  expect(open(update(ledger, ev({ "jira/work:OPS-1": pending }, [])))).toHaveLength(2);

  // Earlier comment doesn't close; a comment ask stays open even if assigned to someone else.
  const commentAssignedAway: JiraOutcome = {
    ...pending,
    assigneeAccountId: "bob",
    assignedToMe: false,
  };
  const stillOpen = update(
    ledger,
    ev({ "jira/work:OPS-1": commentAssignedAway, "jira/work:OPS-2": pending }),
  );
  expect(open(stillOpen)).toHaveLength(2);
  expect(
    due(stillOpen, ev({ "jira/work:OPS-1": commentAssignedAway, "jira/work:OPS-2": pending }), []),
  ).toHaveLength(2);

  // Comment after ask closes OPS-1; reassignment closes OPS-2 (assignment ask).
  const closedByAction = update(
    ledger,
    ev({
      "jira/work:OPS-1": { ...pending, myLatestCommentAt: new Date(asked + 1000).toISOString() },
      "jira/work:OPS-2": { ...pending, assigneeAccountId: "bob", assignedToMe: false },
    }),
  );
  expect(open(closedByAction)).toEqual([]);
  expect(Object.values(closedByAction).map((l) => l.closed?.reason)).toEqual([
    "commented in Jira",
    "reassigned in Jira",
  ]);

  // Done statusCategory closes either ask.
  const doneOutcome: JiraOutcome = { ...pending, statusCategory: "Done" };
  const closedByDone = update(
    ledger,
    ev({ "jira/work:OPS-1": doneOutcome, "jira/work:OPS-2": doneOutcome }),
  );
  expect(open(closedByDone)).toEqual([]);
  expect(Object.values(closedByDone).map((l) => l.closed?.reason)).toEqual([
    "done in Jira",
    "done in Jira",
  ]);
});

test("unread_only mail asks open follow-ups and close when read, guarded by max_messages and failures", () => {
  const asked = at(23, 9);
  const later = at(23, 15);
  const mailSig = (id: string, source = "work", extra: Partial<Signal> = {}): Signal => ({
    key: `${source}:${id}`,
    source,
    kind: "mail",
    channel: "Inbox",
    ts: (asked / 1000).toFixed(3),
    time: new Date(asked).toISOString(),
    author: "Jane",
    text: `Please review ${id}`,
    ...extra,
  });

  const m1 = mailSig("msg-1");
  const m2 = mailSig("msg-2");
  const bulk = mailSig("msg-3", "bulk");
  // Distinct Apple Mail messages get distinct conversations so they don't supersede each other.
  expect(F.conv(m1)).toBe("mail/work:msg-1");
  expect(F.conv(m2)).toBe("mail/work:msg-2");

  // Only unread_only mail sources open loops; below-threshold mail never opens silent loops.
  const ledger = track(
    {},
    [
      item([m1], "normal", "request"),
      item([m2], "normal", "review"),
      item([bulk], "normal", "request"),
    ],
    [m1, m2, bulk],
    { ...opts(asked), unreadMail: new Set(["work"]) },
  );
  expect(open(ledger)).toHaveLength(2);
  expect(
    track({}, [item([m1], "none", "noise")], [m1], {
      ...opts(asked, false),
      unreadMail: new Set(["work"]),
    }),
  ).toEqual({});

  const mailEv = (
    signals: Signal[],
    maxMessages = 3,
    ran = ["mail/work"],
    hasMail = true,
  ): Evidence => ({
    ...evidence(later, signals, undefined, ran),
    mail: hasMail ? new Map([["work", { maxMessages }]]) : new Map(),
  });

  // Source failed (not in ran) or Outlook tab unavailable (missing from ev.mail): stays open, no reminder.
  expect(open(update(ledger, mailEv([], 3, [])))).toHaveLength(2);
  expect(due(ledger, mailEv([], 3, []), [])).toEqual([]);
  expect(open(update(ledger, mailEv([], 3, ["mail/work"], false)))).toHaveLength(2);
  expect(due(ledger, mailEv([], 3, ["mail/work"], false), [])).toEqual([]);

  // Still unread -> stays open and reminds when due.
  expect(open(update(ledger, mailEv([m1, m2], 3)))).toHaveLength(2);
  expect(due(ledger, mailEv([m1, m2], 3), [])).toHaveLength(2);

  // Missing from unread inbox while hitting max_messages cap -> guarded, neither closes nor reminds.
  const cappedSignals = [mailSig("other-1"), mailSig("other-2"), mailSig("other-3")];
  expect(open(update(ledger, mailEv(cappedSignals, 3)))).toHaveLength(2);
  expect(due(ledger, mailEv(cappedSignals, 3), [])).toEqual([]);

  // Below max_messages cap and absent -> closed as read in Mail.
  const m1Read = update(ledger, mailEv([m2], 3));
  expect(open(m1Read)).toHaveLength(1);
  expect(Object.values(m1Read).find((l) => l.closed)?.closed?.reason).toBe("read in Mail");
});

test("cli --json lists, snoozes, and dismisses follow-ups as valid JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-followups-cli-"));
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (m: string) => logs.push(m);
  try {
    mkdirSync(join(dir, ".state"), { recursive: true });
    const now = at(9, 10);
    const openLoop: F.Loop = {
      ask: "Sam · #eng: review PR",
      priority: "high",
      anchors: [slack("review PR", now - 3_600_000)],
      opened: new Date(now - 3_600_000).toISOString(),
      next: new Date(now).toISOString(),
      reminded: [],
    };
    const closedLoop: F.Loop = {
      ask: "Pat · @pat: handled",
      priority: "normal",
      anchors: [],
      opened: new Date(now - 7_200_000).toISOString(),
      next: new Date(now - 3_600_000).toISOString(),
      reminded: [],
      closed: { at: new Date(now - 1_800_000).toISOString(), reason: "replied in Slack" },
    };
    writeState(F.ledgerPath(dir), { abc123def456: openLoop, zzz999: closedLoop });

    expect(F.cli(["list", "--json"], dir, now)).toBe(0);
    const listed = JSON.parse(logs.join("\n"));
    expect(listed.open.map((l: F.FollowupEntry) => l.id)).toEqual(["abc123def456"]);
    expect(listed.closed.map((l: F.FollowupEntry) => l.id)).toEqual(["zzz999"]);

    logs.length = 0;
    expect(F.cli(["snooze", "abc123", "4h", "--json"], dir, now)).toBe(0);
    const snoozed = JSON.parse(logs.join("\n"));
    expect(snoozed.id).toBe("abc123def456");
    expect(snoozed.snoozed).toBe(new Date(now + 4 * 3_600_000).toISOString());

    logs.length = 0;
    expect(F.cli(["done", "abc123", "--json"], dir, now)).toBe(0);
    const dismissed = JSON.parse(logs.join("\n"));
    expect(dismissed.id).toBe("abc123def456");
    expect(dismissed.closed).toEqual({ at: new Date(now).toISOString(), reason: "dismissed" });
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("followups.sources restricts loud, silent, and linked loops to listed sources", () => {
  const asked = at(9, 10);
  const dm = slack("can you check acme/api#9?", asked);
  const pr = review(9, asked);
  const ci: Signal = {
    key: `work:acme/api:#10:ci_failed:${asked}`,
    source: "work",
    kind: "github",
    channel: "acme/api",
    stream: "acme/api#10:ci_failed",
    ts: ts(asked),
    time: new Date(asked).toISOString(),
    author: "me",
    text: "CI failed: PR 10",
  };
  const ledger = track(
    {},
    [item([dm], "normal", "request"), item([ci], "normal", "request"), item([pr], "low", "review")],
    [dm, ci, pr],
    {
      ...opts(asked, true, [dm, ci, pr]),
      sources: new Set(["slack/acme"]),
    },
  );
  const loops = open(ledger);
  expect(loops).toHaveLength(1);
  // Only the Slack anchor is kept (no unlisted github review anchor linked), while PR ref stays.
  expect(loops[0]!.anchors.map((a) => `${a.kind}/${a.source}`)).toEqual(["slack/acme"]);
  expect(loops[0]!.prs).toEqual(["github:acme/api#9"]);
});

test("Slack Later saved items back off exponentially, ignore replies/TTL, and close only when removed", () => {
  const openedAt = at(9, 10); // Mon 10:00
  const msg = slack("follow up on the vendor contract", openedAt, {
    channel: "#ops",
    key: `acme:#ops:${ts(openedAt)}`,
    to: "me",
  });
  const savedItem: SavedItem = {
    key: msg.key,
    source: "acme",
    channel: "#ops",
    channelId: "C1",
    ts: msg.ts,
    created: new Date(openedAt).toISOString(),
    url: "https://acme.slack.com/archives/C1/p1",
  };
  const savedEv = (
    now: number,
    items: SavedItem[] | undefined,
    mine: Mine[] = [],
    reacted: Record<string, string[]> = {},
  ): Evidence => ({
    ran: new Set(["slack/acme"]),
    signals: [],
    now,
    slack: new Map([
      [
        "acme",
        {
          mine,
          reacted: new Map(Object.entries(reacted)),
          ...(items ? { saved: new Map(items.map((i) => [`${i.channel}:${i.ts}`, i])) } : {}),
          maxChannels: 30,
          maxMessages: 10,
        },
      ],
    ]),
    prs: new Map(),
  });

  // Supersedes an existing auto-tracked loop in the same conversation.
  let ledger = track({}, [item([msg], "normal", "request")], [msg], opts(openedAt));
  expect(open(ledger)).toHaveLength(1);
  ledger = F.syncSaved(ledger, [{ item: savedItem, signal: msg }], {
    now: openedAt,
    work,
    first: settings.first,
  });
  const id = F.savedLoopId(msg.key);
  expect(open(ledger)).toHaveLength(1);
  expect(ledger[id]!.saved).toBe(true);
  expect(ledger[id]!.ask).toBe("Sam · #ops: follow up on the vendor contract");
  // Not watched for reactions.
  expect(F.watchedSlackReactions(ledger, new Map()).size).toBe(0);

  // Replying, reacting, reading, or passing 7d TTL does NOT close a saved loop.
  const tenDaysLater = at(20, 14);
  ledger = update(
    ledger,
    savedEv(
      tenDaysLater,
      [savedItem],
      [{ channel: "#ops", ts: ts(openedAt + 60_000), thread: msg.ts }],
      { [`#ops:${msg.ts}`]: ["white_check_mark"] },
    ),
  );
  expect(ledger[id]!.closed).toBeUndefined();

  // Exponential backoff in work hours: 4h (first) → +12h → +24h → +40h (capped) → +40h.
  // Mon 10:00 + 4h = Mon 14:00.
  expect(due(ledger, savedEv(at(9, 13), [savedItem]), [])).toEqual([]);
  expect(due(ledger, savedEv(at(9, 14), [savedItem]), []).map(([k]) => k)).toEqual([id]);
  ledger = remind(ledger, [id], at(9, 14));
  // Mon 14:00 + 12h work (4h Mon + 8h Tue) = Tue 16:00.
  expect(Date.parse(ledger[id]!.next)).toBe(at(10, 16));

  ledger = remind(ledger, [id], at(10, 16));
  // Tue 16:00 + 24h work (2h Tue + 10h Wed + 10h Thu + 2h Fri) = Fri 10:00.
  expect(Date.parse(ledger[id]!.next)).toBe(at(13, 10));

  ledger = remind(ledger, [id], at(13, 10));
  // Capped at 40h work (not 48h): Fri 10:00 + 40h work (8h Fri + 10h Mon + 10h Tue + 10h Wed + 2h Thu) = Thu Nov 19 10:00.
  expect(Date.parse(ledger[id]!.next)).toBe(at(19, 10));

  // Still reminds past cfg.reminders (2).
  expect(ledger[id]!.reminded).toHaveLength(3);
  expect(due(ledger, savedEv(at(19, 10), [savedItem]), []).map(([k]) => k)).toEqual([id]);

  // Moving date_due later in Slack pushes `next` out.
  const laterDue = new Date(at(25, 9)).toISOString();
  ledger = update(ledger, savedEv(at(19, 10), [{ ...savedItem, due: laterDue }]));
  expect(ledger[id]!.next).toBe(laterDue);
  expect(due(ledger, savedEv(at(19, 10), [{ ...savedItem, due: laterDue }]), [])).toEqual([]);

  // Failed saved_list fetch (saved omitted) does NOT close the loop.
  ledger = update(ledger, savedEv(at(25, 10), undefined));
  expect(ledger[id]!.closed).toBeUndefined();

  // Removing/completing in Slack Later closes the loop.
  ledger = update(ledger, savedEv(at(25, 10), []));
  expect(ledger[id]!.closed?.reason).toBe("completed in Slack Later");
});

test("dismissed Slack Later item is not reopened while still saved in Slack", () => {
  const openedAt = at(9, 10);
  const savedItem: SavedItem = {
    key: `acme:#ops:${ts(openedAt)}`,
    source: "acme",
    channel: "#ops",
    channelId: "C1",
    ts: ts(openedAt),
  };
  let ledger = F.syncSaved({}, [{ item: savedItem }], {
    now: openedAt,
    work,
    first: settings.first,
  });
  const id = F.savedLoopId(savedItem.key);
  ledger = { ...ledger, [id]: F.settle(ledger[id]!, openedAt) };

  // Even 10 days later, dismissed saved loop is kept in ledger while still in Slack Later.
  const tenDaysLater = at(19, 10);
  const ev: Evidence = {
    ran: new Set(["slack/acme"]),
    signals: [],
    now: tenDaysLater,
    slack: new Map([
      [
        "acme",
        {
          mine: [],
          reacted: new Map(),
          saved: new Map([[`${savedItem.channel}:${savedItem.ts}`, savedItem]]),
          maxChannels: 30,
          maxMessages: 10,
        },
      ],
    ]),
    prs: new Map(),
  };
  ledger = update(ledger, ev);
  expect(ledger[id]!.closed?.reason).toBe("dismissed");
  ledger = F.syncSaved(ledger, [{ item: savedItem }], {
    now: tenDaysLater,
    work,
    first: settings.first,
  });
  expect(ledger[id]!.closed?.reason).toBe("dismissed");
});
