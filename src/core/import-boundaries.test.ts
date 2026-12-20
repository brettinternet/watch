import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

type ModuleName = "core" | "collectors" | "host-tools" | "triage";

const MODULES: ReadonlySet<string> = new Set<ModuleName>([
  "core",
  "collectors",
  "host-tools",
  "triage",
]);

/** Allowed one-way dependency graph: `triage -> collectors -> core <- host-tools`. */
const ALLOWED_TARGETS: Record<ModuleName, ReadonlySet<ModuleName>> = {
  core: new Set<ModuleName>(["core"]),
  collectors: new Set<ModuleName>(["collectors", "core"]),
  "host-tools": new Set<ModuleName>(["host-tools", "core"]),
  triage: new Set<ModuleName>(["triage", "collectors", "core"]),
};

/** Top-level composition entrypoints allowed outside the four modules. */
const ALLOWED_COMPOSITION_ROOTS = new Set(["relay-server.ts", "doctor.ts"]);

/** External model-client SDKs that the zero-LLM kernel (and collectors/host-tools) must never import. */
const MODEL_CLIENT_PATTERNS: readonly RegExp[] = [
  /^@anthropic-ai\//,
  /^anthropic$/,
  /^openai(?:\/|$)/,
  /^@openai\//,
  /^@google\/genai(?:\/|$)/,
  /^@google\/generative-ai(?:\/|$)/,
  /^@ai-sdk\//,
  /^ai$/,
  /^@mistralai\//,
  /^cohere-ai(?:\/|$)/,
  /^ollama(?:\/|$)/,
  /^@aws-sdk\/client-bedrock/,
  /^@?langchain/,
];

const ZERO_LLM_MODULES: ReadonlySet<ModuleName> = new Set<ModuleName>([
  "core",
  "collectors",
  "host-tools",
]);

type SourceFile = {
  /** Path relative to `src/` using POSIX separators, e.g. `core/relay.ts`. */
  relPath: string;
  content: string;
};

function stripComments(source: string): string {
  // Strip /* ... */ and // ... comments while preserving string literals.
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match) => (match.startsWith("/*") || match.startsWith("//") ? "" : match),
  );
}

/** Extracts static imports/re-exports, side-effect imports, dynamic `import()`, and `require()`. */
function extractSpecifiers(content: string): string[] {
  const cleaned = stripComments(content);
  const found = new Set<string>();

  for (const m of cleaned.matchAll(
    /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
  )) {
    if (m[0].length < 2000 && m[1]) found.add(m[1]);
  }
  for (const m of cleaned.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of cleaned.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of cleaned.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
    if (m[1]) found.add(m[1]);
  }
  return [...found];
}

function moduleOf(relPath: string): ModuleName | undefined {
  const top = relPath.split("/")[0];
  return top && MODULES.has(top) ? (top as ModuleName) : undefined;
}

function isModelClient(specifier: string): boolean {
  return MODEL_CLIENT_PATTERNS.some((re) => re.test(specifier));
}

function checkImportBoundaries(files: readonly SourceFile[]): string[] {
  const violations: string[] = [];

  for (const file of files) {
    const fromModule = moduleOf(file.relPath);
    if (!fromModule) {
      if (!ALLOWED_COMPOSITION_ROOTS.has(file.relPath)) {
        violations.push(
          `${file.relPath}: must live under src/core, src/collectors, src/host-tools, or src/triage`,
        );
      }
      continue;
    }

    const fromDir = posix.dirname(file.relPath);
    const allowed = ALLOWED_TARGETS[fromModule];

    for (const spec of extractSpecifiers(file.content)) {
      if (ZERO_LLM_MODULES.has(fromModule) && isModelClient(spec)) {
        violations.push(`${file.relPath}: ${fromModule} cannot import model client "${spec}"`);
        continue;
      }

      if (!spec.startsWith(".")) continue;
      const targetRel = posix.normalize(posix.join(fromDir, spec));
      const targetModule = moduleOf(targetRel);

      if (!targetModule) {
        violations.push(
          `${file.relPath}: ${fromModule} cannot import outside module boundary ("${spec}" -> ${targetRel})`,
        );
        continue;
      }

      if (!allowed.has(targetModule)) {
        violations.push(
          `${file.relPath}: ${fromModule} cannot import from ${targetModule} ("${spec}")`,
        );
      }
    }
  }

  return violations;
}

function collectNonTestTsFiles(rootDir: string, baseDir = rootDir): SourceFile[] {
  const out: SourceFile[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectNonTestTsFiles(full, baseDir));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      const rel = full.slice(baseDir.length + 1).replaceAll("\\", "/");
      out.push({ relPath: rel, content: readFileSync(full, "utf8") });
    }
  }
  return out;
}

test("src/ modules satisfy one-way import boundaries (triage -> collectors -> core <- host-tools) and zero-LLM core", () => {
  const srcRoot = resolve(import.meta.dir, "..");
  const files = collectNonTestTsFiles(srcRoot);

  // Sanity: all four modules contain source files.
  const seenModules = new Set(files.map((f) => moduleOf(f.relPath)).filter(Boolean));
  expect(seenModules).toEqual(new Set(["core", "collectors", "host-tools", "triage"]));

  const violations = checkImportBoundaries(files);
  expect(violations).toEqual([]);
});

test("boundary checker rejects core importing triage, collectors, host-tools, or model clients", () => {
  const cases: Array<{ relPath: string; content: string; expected: RegExp }> = [
    {
      relPath: "core/relay.ts",
      content: 'import { triage } from "../triage/llm";',
      expected: /core cannot import from triage/,
    },
    {
      relPath: "core/egress.ts",
      content: 'import { collectSlack } from "../collectors/sources/slack";',
      expected: /core cannot import from collectors/,
    },
    {
      relPath: "core/relay-mcp.ts",
      content: 'import { registerRelayHerdrTools } from "../host-tools/relay-herdr";',
      expected: /core cannot import from host-tools/,
    },
    {
      relPath: "core/spool.ts",
      content: 'import Anthropic from "@anthropic-ai/sdk";',
      expected: /core cannot import model client "@anthropic-ai\/sdk"/,
    },
    {
      relPath: "core/http.ts",
      content: 'const OpenAI = await import("openai");',
      expected: /core cannot import model client "openai"/,
    },
    {
      relPath: "core/lease.ts",
      content: 'export { createRelayServer } from "../relay-server";',
      expected: /core cannot import outside module boundary/,
    },
  ];

  for (const c of cases) {
    const violations = checkImportBoundaries([{ relPath: c.relPath, content: c.content }]);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0]).toMatch(c.expected);
  }
});

test("boundary checker rejects one-way direction violations across collectors, host-tools, and triage", () => {
  const cases: Array<{ relPath: string; content: string; expected: RegExp }> = [
    {
      relPath: "collectors/signal.ts",
      content: 'import { triage } from "../triage/llm";',
      expected: /collectors cannot import from triage/,
    },
    {
      relPath: "collectors/sources/github.ts",
      content: 'import { herdrEnv } from "../../host-tools/relay-herdr";',
      expected: /collectors cannot import from host-tools/,
    },
    {
      relPath: "host-tools/relay-herdr.ts",
      content: 'import { readInbox } from "../triage/inbox";',
      expected: /host-tools cannot import from triage/,
    },
    {
      relPath: "host-tools/relay-herdr-forwarder.ts",
      content: 'import { collectSlack } from "../collectors/sources/slack";',
      expected: /host-tools cannot import from collectors/,
    },
    {
      relPath: "triage/main.ts",
      content: 'import { herdrEnv } from "../host-tools/relay-herdr";',
      expected: /triage cannot import from host-tools/,
    },
  ];

  for (const c of cases) {
    const violations = checkImportBoundaries([{ relPath: c.relPath, content: c.content }]);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0]).toMatch(c.expected);
  }
});
