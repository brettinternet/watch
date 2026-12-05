import { expect, test } from "bun:test";
import { ownedPatterns } from "./owners";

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
