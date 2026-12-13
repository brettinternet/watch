import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Item, itemKey } from "./actions";
import {
  cli,
  formatInbox,
  type Inbox,
  parseArgs,
  INBOX_TEXT_MAX_CHARS,
  inboxPath,
  queryInbox,
  readInbox,
  recordInbox,
  writeInbox,
} from "./inbox";
import type { Signal } from "./signal";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-06-10T15:00:00Z");

const sig = (overrides: Partial<Signal> = {}): Signal => ({
  key: "slack/acme:#ops:1700000100.000100",
  source: "acme",
  kind: "slack",
  channel: "#ops",
  ts: "1700000100.000100",
  time: "2026-06-10T14:00:00Z",
  author: "Pat",
  text: "why are 502s up on api?",
  ...overrides,
});

const mkItem = (overrides: Partial<Item> & { signals: Signal[] }): Item => ({
  priority: "normal",
  category: "request",
  reason: "needs attention",
  ...overrides,
});

test("recordInbox persists signal metadata, clipped text preview, research brief, and 0600 file mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-inbox-"));
  try {
    mkdirSync(join(dir, ".state"), { recursive: true, mode: 0o700 });
    const longText = `  line one\n\tline two  ${"x".repeat(INBOX_TEXT_MAX_CHARS + 50)}`;
    const s1 = sig({
      key: "slack/acme:#ops:1700000100.000100",
      thread: "1700000090.000050",
      to: "me",
      url: "https://acme.slack.com/archives/C1/p1700000100000100",
      text: longText,
    });
    const item = mkItem({
      priority: "high",
      category: "incident",
      reason: "Prod 502s spiked after deploy 14:02",
      signals: [s1],
    });
    const key = itemKey(item);
    const brief = {
      findings: "Deploy 14:02 broke auth middleware",
      next_action: "Revert PR #1234",
      links: ["https://github.com/acme/api/pull/1234"],
    };

    const inbox = recordInbox(
      { items: [], skipped: [] },
      {
        now: NOW,
        items: [item],
        fresh: [s1],
        notifiedItems: new Set([item]),
        runs: [{ name: "investigate", item }],
        minPriority: "normal",
        researchBriefs: new Map([[key, brief]]),
      },
    );

    const path = inboxPath(dir);
    writeInbox(path, inbox);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const loaded = readInbox(path);
    expect(loaded.items).toHaveLength(1);
    const stored = loaded.items[0]!;
    expect(stored.key).toBe(key);
    expect(stored.priority).toBe("high");
    expect(stored.category).toBe("incident");
    expect(stored.notified).toBe(true);
    expect(stored.actions).toEqual(["investigate"]);
    expect(stored.research).toEqual(brief);
    expect(stored.signals).toHaveLength(1);
    expect(stored.signals[0]).toMatchObject({
      key: s1.key,
      kind: "slack",
      source: "acme",
      channel: "#ops",
      ts: s1.ts,
      thread: "1700000090.000050",
      author: "Pat",
      to: "me",
      url: s1.url,
    });
    expect(stored.signals[0]!.text!.length).toBe(INBOX_TEXT_MAX_CHARS);
    expect(stored.signals[0]!.text!.startsWith("line one line two ")).toBe(true);
    expect(stored.signals[0]!.text!.endsWith("…")).toBe(true);
    expect(loaded.skipped).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordInbox classifies backlog_capped, dropped_by_llm, and below_threshold skipped signals", () => {
  const sCapped = sig({ key: "k-capped", author: "A", url: "https://slack.test/capped" });
  const sDropped = sig({ key: "k-dropped", author: "B", channel: "#random" });
  const sBelow = sig({ key: "k-below", author: "C", channel: "#fyi" });
  const sLoudLow = sig({ key: "k-loud", author: "D", channel: "#deploys" });
  const sNotified = sig({ key: "k-notified", author: "E", channel: "#eng" });

  const belowItem = mkItem({
    priority: "low",
    category: "fyi",
    reason: "minor update",
    signals: [sBelow],
  });
  const loudLowItem = mkItem({
    priority: "low",
    category: "fyi",
    reason: "staging deploy needs verification",
    signals: [sLoudLow],
  });
  const notifiedItem = mkItem({
    priority: "normal",
    category: "request",
    reason: "please review PR #88",
    signals: [sNotified],
  });

  const inbox = recordInbox(
    { items: [], skipped: [] },
    {
      now: NOW,
      items: [belowItem, loudLowItem, notifiedItem],
      fresh: [sDropped, sBelow, sLoudLow, sNotified],
      dropped: [sCapped],
      notifiedItems: new Set([loudLowItem, notifiedItem]),
      minPriority: "normal",
    },
  );

  expect(inbox.items).toHaveLength(3);
  const byKey = new Map(inbox.skipped.map((s) => [s.key, s]));
  expect(byKey.size).toBe(3);
  expect(byKey.get("k-capped")).toMatchObject({
    reason: "backlog_capped",
    url: "https://slack.test/capped",
  });
  expect(byKey.get("k-dropped")).toMatchObject({
    reason: "dropped_by_llm",
    channel: "#random",
  });
  expect(byKey.get("k-below")).toMatchObject({
    reason: "below_threshold",
    priority: "low",
    category: "fyi",
  });
  // Loud-action item was notified even though below minPriority -> not in skipped
  expect(byKey.has("k-loud")).toBe(false);
  expect(byKey.has("k-notified")).toBe(false);
});

test("recordInbox deduplicates/updates repeated item keys and promotes previously capped signals", () => {
  const s1 = sig({ key: "k1", ts: "1.0" });
  const first = mkItem({
    priority: "normal",
    category: "incident",
    reason: "elevated latency",
    signals: [s1],
  });
  const key = itemKey(first);

  // First run: s1 was capped; then second run triages as normal (notified); third escalates to high with research
  let inbox = recordInbox(
    { items: [], skipped: [] },
    { now: NOW - 3_600_000, items: [], fresh: [], dropped: [s1], minPriority: "normal" },
  );
  expect(inbox.skipped.map((s) => [s.key, s.reason])).toEqual([["k1", "backlog_capped"]]);

  inbox = recordInbox(inbox, {
    now: NOW - 1_800_000,
    items: [first],
    fresh: [s1],
    notifiedItems: new Set([first]),
    runs: [{ name: "notify_team", item: first }],
    minPriority: "normal",
  });
  expect(inbox.items).toHaveLength(1);
  expect(inbox.skipped).toHaveLength(0); // promoted out of backlog_capped

  const escalated = mkItem({
    priority: "high",
    category: "incident",
    reason: "full outage on api",
    signals: [s1],
  });
  const brief = {
    findings: "DB primary failover stuck",
    next_action: "Fail over replica",
    links: ["https://status.example.com/inc-1"],
  };
  inbox = recordInbox(inbox, {
    now: NOW,
    items: [escalated],
    fresh: [s1],
    notifiedItems: new Set([escalated]),
    runs: [{ name: "page", item: escalated }],
    minPriority: "normal",
    researchBriefs: new Map([[key, brief]]),
  });

  expect(inbox.items).toHaveLength(1);
  expect(inbox.items[0]).toMatchObject({
    key,
    priority: "high",
    reason: "full outage on api",
    notified: true,
    actions: ["notify_team", "page"],
    research: brief,
  });
  expect(inbox.items[0]!.repeat).toBeUndefined();

  // Repeat at lower priority does not lose notified flag, research brief, or high priority
  const repeated = mkItem({
    priority: "normal",
    category: "incident",
    reason: "full outage on api",
    signals: [s1],
  });
  inbox = recordInbox(inbox, {
    now: NOW + 60_000,
    items: [repeated],
    fresh: [s1],
    notifiedItems: new Set(),
    repeatItems: new Set([repeated]),
    minPriority: "normal",
  });
  expect(inbox.items).toHaveLength(1);
  expect(inbox.items[0]!.priority).toBe("high");
  expect(inbox.items[0]!.notified).toBe(true);
  expect(inbox.items[0]!.repeat).toBe(true);
  expect(inbox.items[0]!.research).toEqual(brief);
});

test("recordInbox prunes entries older than retentionDays and enforces maxItems/maxSkipped caps", () => {
  const staleItem = {
    key: "old-item",
    at: new Date(NOW - 8 * DAY_MS).toISOString(),
    priority: "normal" as const,
    category: "fyi",
    reason: "old",
    notified: false,
    actions: [],
    signals: [],
  };
  const staleSkipped = {
    at: new Date(NOW - 8 * DAY_MS).toISOString(),
    key: "old-skip",
    kind: "slack",
    source: "acme",
    channel: "#ops",
    ts: "1",
    author: "Pat",
    time: new Date(NOW - 8 * DAY_MS).toISOString(),
    reason: "dropped_by_llm" as const,
  };

  let inbox: Inbox = { items: [staleItem], skipped: [staleSkipped] };
  for (let i = 1; i <= 4; i++) {
    const s = sig({ key: `item-${i}`, ts: `${i}.0` });
    const d = sig({ key: `skip-${i}`, ts: `${i}.1` });
    inbox = recordInbox(inbox, {
      now: NOW - (4 - i) * 60_000,
      items: [mkItem({ reason: `reason ${i}`, signals: [s] })],
      fresh: [s, d],
      minPriority: "normal",
      retentionDays: 7,
      maxItems: 2,
      maxSkipped: 3,
    });
  }

  expect(inbox.items.map((i) => i.reason)).toEqual(["reason 4", "reason 3"]);
  expect(inbox.skipped.map((s) => s.key)).toEqual(["skip-4", "skip-3", "skip-2"]);
});

test("queryInbox filters by days, minPriority, source, category, query, notifiedOnly, skipped, and limit", () => {
  const s1 = sig({
    key: "slack/acme:#ops:1",
    kind: "slack",
    source: "acme",
    channel: "#ops",
    author: "Pat",
    text: "deploy 14:02 broke auth",
    url: "https://acme.slack.com/p1",
  });
  const s2 = sig({
    key: "github/acme:pr-88",
    kind: "github",
    source: "acme",
    channel: "acme/web",
    author: "Sam",
    text: "ready for review",
    url: "https://github.com/acme/web/pull/88",
  });
  const sSkip = sig({
    key: "slack/acme:#random:2",
    kind: "slack",
    source: "acme",
    channel: "#random",
    author: "Kim",
    text: "lunch?",
  });

  let inbox = recordInbox(
    { items: [], skipped: [] },
    {
      now: NOW - 3 * DAY_MS,
      items: [
        mkItem({
          priority: "normal",
          category: "review",
          reason: "old PR review",
          signals: [s2],
        }),
      ],
      fresh: [s2],
      minPriority: "normal",
    },
  );
  const incItem = mkItem({
    priority: "high",
    category: "incident",
    reason: "Prod 502s on api",
    signals: [s1],
  });
  inbox = recordInbox(inbox, {
    now: NOW - 2 * 3_600_000,
    items: [incItem],
    fresh: [s1, sSkip],
    notifiedItems: new Set([incItem]),
    minPriority: "normal",
  });

  // Default days=2 excludes 3d-old item
  expect(queryInbox(inbox, { days: 2, now: NOW }).items).toHaveLength(1);
  // days=5 includes both
  expect(queryInbox(inbox, { days: 5, now: NOW }).items).toHaveLength(2);
  // minPriority=high
  expect(queryInbox(inbox, { days: 5, now: NOW, minPriority: "high" }).items).toHaveLength(1);
  // source by kind/name and by kind
  expect(queryInbox(inbox, { days: 5, now: NOW, source: "github/acme" }).items).toHaveLength(1);
  expect(queryInbox(inbox, { days: 5, now: NOW, source: "slack" }).items).toHaveLength(1);
  // category
  expect(queryInbox(inbox, { days: 5, now: NOW, category: "review" }).items).toHaveLength(1);
  // query matches signal text preview case-insensitively
  expect(queryInbox(inbox, { days: 5, now: NOW, query: "AUTH" }).items).toHaveLength(1);
  // query matches author
  expect(queryInbox(inbox, { days: 5, now: NOW, query: "sam" }).items).toHaveLength(1);
  // notifiedOnly
  expect(queryInbox(inbox, { days: 5, now: NOW, notifiedOnly: true }).items).toHaveLength(1);
  // includeSkipped / skippedOnly
  const both = queryInbox(inbox, { days: 5, now: NOW, includeSkipped: true });
  expect(both.items).toHaveLength(2);
  expect(both.skipped).toHaveLength(1);
  const skippedOnly = queryInbox(inbox, { days: 5, now: NOW, skippedOnly: true, query: "random" });
  expect(skippedOnly.items).toHaveLength(0);
  expect(skippedOnly.skipped).toHaveLength(1);
  // limit
  expect(queryInbox(inbox, { days: 5, now: NOW, limit: 1 }).items).toHaveLength(1);
});

test("parseArgs validates positive safe-integer day and limit values", () => {
  expect(parseArgs(["--days", "14"])).toEqual({
    days: 14,
    notifiedOnly: false,
    skippedOnly: false,
    includeSkipped: false,
    json: false,
  });
  expect(parseArgs(["--days=30", "--limit=25"])).toMatchObject({ days: 30, limit: 25 });
  for (const argv of [
    ["--days", "0"],
    ["--days", "1.5"],
    ["--days", "1e3"],
    ["--days", "9007199254740992"],
    ["--limit", "0"],
    ["--limit", "1.5"],
    ["--limit", "1e3"],
  ]) {
    expect("error" in parseArgs(argv)).toBe(true);
  }
});

test("formatInbox prints unclipped reasons with all URLs and cli handles flags, --json, and missing state", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-inbox-cli-"));
  const logs: string[] = [];
  const errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (m: string) => logs.push(m);
  console.error = (m: string) => errs.push(m);

  try {
    // Missing .state/inbox.json -> clean message in text mode, empty JSON in --json mode
    expect(cli([], dir, NOW)).toBe(0);
    expect(logs.pop()).toBe("No inbox found at .state/inbox.json.");
    expect(cli(["--json"], dir, NOW)).toBe(0);
    expect(JSON.parse(logs.pop()!)).toEqual({ items: [], skipped: [] });

    // Invalid flags -> exit 2
    expect(cli(["--days", "abc"], dir, NOW)).toBe(2);
    expect(errs.pop()).toContain("invalid --days");
    expect(cli(["--priority", "urgent"], dir, NOW)).toBe(2);
    expect(errs.pop()).toContain("invalid --priority");

    // Populate inbox with long unclipped reason and multiple URLs (signal + research)
    mkdirSync(join(dir, ".state"), { recursive: true, mode: 0o700 });
    const longReason = `Full unclipped reason: ${"detail ".repeat(35)}end-marker`;
    const s1 = sig({
      key: "slack/acme:#ops:1",
      url: "https://acme.slack.com/archives/C1/p1",
    });
    const s2 = sig({
      key: "slack/acme:#ops:2",
      url: "https://acme.slack.com/archives/C1/p2",
    });
    const sSkip = sig({
      key: "slack/acme:#noise:3",
      channel: "#noise",
      author: "Bot",
      url: "https://acme.slack.com/archives/C2/p3",
    });
    const item = mkItem({
      priority: "high",
      category: "incident",
      reason: longReason,
      signals: [s1, s2],
    });
    const key = itemKey(item);
    const inbox = recordInbox(
      { items: [], skipped: [] },
      {
        now: NOW - 3_600_000,
        items: [item],
        fresh: [s1, s2, sSkip],
        notifiedItems: new Set([item]),
        minPriority: "normal",
        researchBriefs: new Map([
          [
            key,
            {
              findings: "Root cause in auth",
              next_action: "Revert #1234",
              links: ["https://github.com/acme/api/pull/1234"],
            },
          ],
        ]),
      },
    );
    writeInbox(inboxPath(dir), inbox);

    // Text output includes unclipped reason, research, and every URL
    expect(cli(["--all"], dir, NOW)).toBe(0);
    const out = logs.pop()!;
    expect(out).toContain(longReason);
    expect(out).toContain("https://acme.slack.com/archives/C1/p1");
    expect(out).toContain("https://acme.slack.com/archives/C1/p2");
    expect(out).toContain("https://github.com/acme/api/pull/1234");
    expect(out).toContain("research: Root cause in auth — next: Revert #1234");
    expect(out).toContain("Skipped:");
    expect(out).toContain("[dropped_by_llm]");
    expect(out).toContain("https://acme.slack.com/archives/C2/p3");

    // --json output returns machine-readable structure
    expect(cli(["--all", "--json"], dir, NOW)).toBe(0);
    const parsed = JSON.parse(logs.pop()!) as { items: unknown[]; skipped: unknown[] };
    expect(parsed.items).toHaveLength(1);
    expect(parsed.skipped).toHaveLength(1);

    // --skipped returns only skipped
    expect(cli(["--skipped"], dir, NOW)).toBe(0);
    const skippedOut = logs.pop()!;
    expect(skippedOut).toContain("[dropped_by_llm]");
    expect(skippedOut).not.toContain(longReason);

    // Malformed inbox file handled cleanly
    writeFileSync(inboxPath(dir), "{not json", { mode: 0o600 });
    expect(readInbox(inboxPath(dir))).toEqual({ items: [], skipped: [] });
    expect(formatInbox({ items: [], skipped: [] }, { days: 2, now: NOW })).toBe(
      "No inbox items in the last 2d.",
    );
  } finally {
    console.log = origLog;
    console.error = origErr;
    rmSync(dir, { recursive: true, force: true });
  }
});
