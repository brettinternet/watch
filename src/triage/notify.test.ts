import { describe, expect, test } from "bun:test";
import { assembleNotifications, PUSHOVER_LIMIT } from "./notify";

describe("assembleNotifications", () => {
  test("returns nothing when there is neither a triage carrier nor open follow-ups", () => {
    expect(assembleNotifications({})).toEqual([]);
  });

  test("combines summary, actions, and still-open follow-ups when they fit in 1024 chars", () => {
    const plans = assembleNotifications({
      carrier: {
        priority: "normal",
        title: "Deploy check",
        summary: "• Alice · #eng: staging deploy failed\n• Bob · #ops: cert renews tonight",
        url: "https://example.test/1",
      },
      actions: ["research", "mark-read"],
      still: [
        { id: "loop-1", line: "Sam · @sam: approve PR? (4h)", url: "https://example.test/pr" },
        { id: "loop-2", line: "Pat · #dev: review RFC (1d)" },
      ],
      stillPriority: "normal",
    });

    expect(plans).toHaveLength(1);
    const [plan] = plans;
    expect(plan!.priority).toBe("normal");
    expect(plan!.title).toBe("Deploy check");
    expect(plan!.url).toBe("https://example.test/1");
    expect(plan!.carriesTriage).toBe(true);
    expect(plan!.body).toBe(
      [
        "• Alice · #eng: staging deploy failed",
        "• Bob · #ops: cert renews tonight",
        "Actions: research, mark-read",
        "Still open:",
        "• Sam · @sam: approve PR? (4h)",
        "• Pat · #dev: review RFC (1d)",
      ].join("\n"),
    );
    expect(plan!.body.length).toBeLessThanOrEqual(PUSHOVER_LIMIT);
    expect(plan!.includedStillIds).toEqual(["loop-1", "loop-2"]);
  });

  test("preserves Actions: in full and truncates long summaries on whole lines", () => {
    const summaryLines = Array.from(
      { length: 14 },
      (_, i) => `• Person ${i + 1} · #channel-${i + 1}: ${"x".repeat(72)}`,
    );
    const plans = assembleNotifications({
      carrier: {
        priority: "high",
        title: "Busy catch-up",
        summary: summaryLines.join("\n"),
      },
      actions: ["research", "auto-triage", "mark-read"],
    });

    expect(plans).toHaveLength(1);
    const [plan] = plans;
    expect(plan!.body.length).toBeLessThanOrEqual(PUSHOVER_LIMIT);
    expect(plan!.body.endsWith("\nActions: research, auto-triage, mark-read")).toBe(true);
    expect(plan!.body).toMatch(/\n… \(\+\d+ more\)\nActions: research, auto-triage, mark-read$/);
    // Every kept summary line is intact rather than sliced mid-line.
    const kept = plan!.body.split("\n").filter((l) => l.startsWith("• "));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(summaryLines.slice(0, kept.length));
  });

  test("splits Still open: into a separate follow-up notification when combining would overflow", () => {
    const summary = Array.from(
      { length: 8 },
      (_, i) => `• Team ${i + 1} · #eng: ${"a".repeat(85)}`,
    ).join("\n");
    const still = Array.from({ length: 4 }, (_, i) => ({
      id: `loop-${i + 1}`,
      line: `Requester ${i + 1} · #review: please check PR #${100 + i} (${"b".repeat(55)}) (6h)`,
      url: `https://example.test/pr/${100 + i}`,
    }));

    const lowPlans = assembleNotifications({
      carrier: {
        priority: "normal",
        title: "Morning catch-up",
        summary,
        url: "https://example.test/triage",
      },
      actions: ["research"],
      still,
      stillPriority: "normal",
    });

    expect(lowPlans).toHaveLength(2);
    const [triagePlan, stillPlan] = lowPlans;
    expect(triagePlan!.carriesTriage).toBe(true);
    expect(triagePlan!.priority).toBe("normal");
    expect(triagePlan!.body.length).toBeLessThanOrEqual(PUSHOVER_LIMIT);
    expect(triagePlan!.body).toContain("Actions: research");
    expect(triagePlan!.body).not.toContain("Still open:");
    expect(triagePlan!.includedStillIds).toEqual([]);

    expect(stillPlan!.carriesTriage).toBeUndefined();
    expect(stillPlan!.priority).toBe("low");
    expect(stillPlan!.title).toBe("Still open: 4 follow-ups");
    expect(stillPlan!.url).toBe("https://example.test/pr/100");
    expect(stillPlan!.body.length).toBeLessThanOrEqual(PUSHOVER_LIMIT);
    expect(stillPlan!.includedStillIds).toEqual(["loop-1", "loop-2", "loop-3", "loop-4"]);

    // When a high-priority ask waits, the split follow-up notification escalates to high.
    const highPlans = assembleNotifications({
      carrier: { priority: "normal", title: "Morning catch-up", summary },
      still,
      stillPriority: "high",
    });
    expect(highPlans).toHaveLength(2);
    expect(highPlans[1]!.priority).toBe("high");
  });

  test("standalone Still open: clips on line boundaries and only reports delivered reminder IDs", () => {
    const still = Array.from({ length: 16 }, (_, i) => ({
      id: `loop-${i + 1}`,
      line: `Owner ${i + 1} · #ops: follow up on ticket #${i + 1} ${"z".repeat(65)} (2d)`,
      url: `https://example.test/issue/${i + 1}`,
    }));

    const plans = assembleNotifications({ still, stillPriority: "low" });
    expect(plans).toHaveLength(1);
    const [plan] = plans;
    expect(plan!.priority).toBe("low");
    expect(plan!.title).toBe("Still open: 16 follow-ups");
    expect(plan!.body.length).toBeLessThanOrEqual(PUSHOVER_LIMIT);
    expect(plan!.body).toMatch(/\n… \(\+\d+ more\)$/);

    const shownLines = plan!.body.split("\n").filter((l) => l.startsWith("• "));
    expect(shownLines.length).toBeGreaterThan(0);
    expect(shownLines.length).toBeLessThan(still.length);
    expect(plan!.includedStillIds).toEqual(still.slice(0, shownLines.length).map((s) => s.id));
    for (let i = 0; i < still.length; i++) {
      expect(plan!.body.includes(still[i]!.line)).toBe(i < shownLines.length);
    }
  });
});
