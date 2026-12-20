import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");

/**
 * Gitignored or per-clone runtime files that are intentionally absent from a fresh checkout
 * or worktree, yet legitimately referenced in README.md, AGENTS.md, and noon.yaml.
 */
function isPerCloneOrRuntimePath(p: string): boolean {
  const norm = p.replace(/^\.\//, "");
  return (
    norm === ".env.local" ||
    norm === ".noon.vars" ||
    norm === "AGENTS.local.md" ||
    norm === "relay.local.yaml" ||
    norm === "triage.local.md" ||
    norm === "runs.jsonl" ||
    norm.startsWith(".state/") ||
    norm.startsWith(".git/") ||
    norm.startsWith(".worktrees/")
  );
}

/**
 * Hypothetical user-authored script/stdin examples inside README.md YAML/shell snippets.
 * Kept minimal and explicit so stale repo entrypoints (e.g. src/relay-mcp.ts) are never masked.
 */
const README_EXAMPLE_PLACEHOLDERS = new Set([
  "scripts/check-ci",
  "scripts/verify-staging",
  "loop.json",
]);

const LEGACY_V1_FILES = new Set(["triage.yaml", "triage.local.yaml"]);

const REPO_PATH_RE =
  /(?<![A-Za-z0-9_./:-])(?:\.\/)?((?:src|scripts|prompts|docs|\.config|\.taskfiles|\.pi|\.github)\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.(?:ts|js|yaml|yml|md|sh|json|toml|jsonl))(?![A-Za-z0-9_./-])/g;

const MD_LOCAL_LINK_RE = /\]\((?!https?:\/\/|#)([^)\s#]+)(?:#[^)\s]*)?\)/g;

/**
 * Extracts documented repo-relative paths from a Markdown or YAML document.
 * Ignores URLs, absolute paths, home-relative (`~/`) paths, and per-clone runtime files.
 */
function extractDocumentedPaths(
  content: string,
  opts?: { allowLegacyInMigrationSection?: boolean; examplePlaceholders?: ReadonlySet<string> },
): string[] {
  const lines = content.split("\n");
  const found = new Set<string>();
  let inMigrationSection = false;

  for (const line of lines) {
    if (opts?.allowLegacyInMigrationSection) {
      if (/^##\s+Migrating from Config v1 to v2\b/.test(line)) {
        inMigrationSection = true;
      } else if (/^##\s+/.test(line)) {
        inMigrationSection = false;
      }
    }

    // Strip full URLs and home/absolute paths before scanning tokens so URL paths like
    // `https://.../docs/01-authentication-setup.md` or `~/.claude.json` aren't misread as local.
    const sanitized = line
      .replace(/https?:\/\/[^\s)>'"]+/g, " ")
      .replace(/~\/[A-Za-z0-9_./-]+/g, " ")
      .replace(/(^|[\s(['"])\/[A-Za-z0-9_./-]+/g, "$1 ");

    for (const m of sanitized.matchAll(MD_LOCAL_LINK_RE)) {
      const target = m[1]?.replace(/^\.\//, "");
      if (target && !target.startsWith("/") && !target.startsWith("~")) found.add(target);
    }

    for (const m of sanitized.matchAll(REPO_PATH_RE)) {
      const raw = m[1];
      if (!raw) continue;
      const norm = raw.replace(/^\.\//, "");
      if (isPerCloneOrRuntimePath(norm)) continue;
      if (opts?.examplePlaceholders?.has(norm)) continue;
      if (inMigrationSection && LEGACY_V1_FILES.has(norm)) continue;
      found.add(norm);
    }
  }

  return [...found].sort();
}

test("README.md, AGENTS.md, and noon.yaml name only entrypoints and files that exist", () => {
  const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
  const noon = readFileSync(join(REPO_ROOT, "noon.yaml"), "utf8");

  const checks: Array<{ doc: string; paths: string[] }> = [
    {
      doc: "README.md",
      paths: extractDocumentedPaths(readme, {
        allowLegacyInMigrationSection: true,
        examplePlaceholders: README_EXAMPLE_PLACEHOLDERS,
      }),
    },
    { doc: "AGENTS.md", paths: extractDocumentedPaths(agents) },
    { doc: "noon.yaml", paths: extractDocumentedPaths(noon) },
  ];

  // Also check every command executable in noon.yaml jobs.
  const noonParsed = Bun.YAML.parse(noon) as {
    jobs?: Record<string, { run?: string[]; on_failure?: string[] }>;
  };
  const noonJobPaths: string[] = [];
  for (const job of Object.values(noonParsed.jobs ?? {})) {
    for (const cmd of [job.run?.[0], job.on_failure?.[0]]) {
      if (cmd?.startsWith("./")) noonJobPaths.push(cmd.slice(2));
    }
  }
  expect(noonJobPaths.length).toBeGreaterThan(0);
  checks.push({ doc: "noon.yaml (job commands)", paths: noonJobPaths });

  // Sanity-check that key documented entrypoints were actually extracted.
  expect(checks[0]!.paths).toContain("src/relay-server.ts");
  expect(checks[0]!.paths).toContain("src/collectors/sources/mail.ts");
  expect(checks[0]!.paths).toContain("src/collectors/registry.ts");
  expect(checks[1]!.paths).toContain("src/triage/main.ts");
  expect(checks[1]!.paths).toContain("src/triage/research.ts");
  expect(checks[1]!.paths).toContain("src/collectors/sources/");
  expect(checks[2]!.paths).toContain("relay.yaml");

  const missing: string[] = [];
  for (const { doc, paths } of checks) {
    for (const p of paths) {
      if (!existsSync(join(REPO_ROOT, p))) {
        missing.push(`${doc}: ${p}`);
      }
    }
  }

  expect(missing).toEqual([]);
});
