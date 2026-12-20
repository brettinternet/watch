import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../core/config";
import { aboutMe, ownedPatterns, refreshOwners } from "./owners";

test("CODEOWNERS patterns naming me or my teams, matched case-insensitively", () => {
  const codeowners = [
    "# Default",
    "* @acme/everyone",
    "/billing/ @Acme/Platform @sam # payments",
    "/infra/**   @me",
    "# /old/ @me",
    "/docs/ @pat",
  ].join("\n");
  expect(ownedPatterns(codeowners, new Set(["@me", "@acme/platform"]))).toEqual([
    "/billing/",
    "/infra/**",
  ]);
});

test("refreshOwners batches CODEOWNERS lookups in one GraphQL call, keeps lookup order, and tolerates missing repos", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-owners-"));
  mkdirSync(join(root, ".state"));
  try {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      if (args[1] === "user/teams") return "@acme/platform\n";
      return JSON.stringify({
        data: {
          viewer: { login: "me" },
          // acme/api: empty .github/CODEOWNERS stops fallback to root CODEOWNERS
          r0: { f0: { text: "" }, f1: { text: "/should-not-match/ @me\n" }, f2: null },
          // acme/missing: inaccessible repo returned as null with GraphQL error
          r1: null,
          // acme/web: falls through to docs/CODEOWNERS
          r2: { f0: null, f1: null, f2: { text: "/ui/ @acme/platform\n/docs/ @pat\n" } },
        },
        errors: [{ message: "Could not resolve to a Repository", path: ["r1"] }],
      });
    };
    const cfg = {
      collectors: {
        github: {
          work: {
            repos: ["acme/web", "acme/api", "acme/missing"],
            author: "@me",
            events: ["merged"],
          },
        },
      },
    } as unknown as Config;

    await refreshOwners(root, cfg, {}, Date.parse("2026-12-01T00:00:00Z"), run);
    expect(calls).toHaveLength(2); // 1 GraphQL batch + 1 user/teams
    expect(calls.filter((c) => c[1] === "graphql")).toHaveLength(1);
    expect(aboutMe(root)).toEqual([
      "- GitHub: @me; my teams: @acme/platform",
      "- Repos I watch: acme/api, acme/missing, acme/web",
      "- What I own by CODEOWNERS, as path patterns: acme/web: /ui/",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
