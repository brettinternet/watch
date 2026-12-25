import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

type ModuleName = "core" | "collectors" | "host-tools" | "triage";
type ImportKind = "static-value" | "type-only" | "dynamic";

type ExtractedImport = {
  specifier: string;
  kind: ImportKind;
};

type CompositionRootRule = {
  allowedModules: ReadonlySet<ModuleName>;
  exemptions: Readonly<Record<string, { kinds: readonly ImportKind[]; reason: string }>>;
};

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

/**
 * Top-level composition entrypoints allowed outside the four modules, with every cross-module
 * exemption listed per import.
 */
const COMPOSITION_ROOT_RULES: Readonly<Record<string, CompositionRootRule>> = {
  "relay-server.ts": {
    allowedModules: new Set<ModuleName>(["core", "host-tools"]),
    exemptions: {
      "triage/relay-triage": {
        kinds: ["dynamic", "type-only"],
        reason: "lazy-loaded only when triage tools are enabled",
      },
    },
  },
  "doctor.ts": {
    allowedModules: new Set<ModuleName>(["core"]),
    exemptions: {
      "collectors/registry": {
        kinds: ["static-value"],
        reason: "registers collector config schemas for doctor validation",
      },
      "host-tools/registry": {
        kinds: ["static-value"],
        reason: "registers host-tool config schemas for doctor validation",
      },
      "triage/doctor": {
        kinds: ["static-value"],
        reason: "doctor CLI runner",
      },
    },
  },
  "config-check.ts": {
    allowedModules: new Set<ModuleName>(["core"]),
    exemptions: {
      "collectors/registry": {
        kinds: ["static-value"],
        reason: "registers collector config schemas for secret-free config preflight",
      },
      "host-tools/registry": {
        kinds: ["static-value"],
        reason: "registers host-tool config schemas for secret-free config preflight",
      },
    },
  },
};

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

/** Model CLIs that zero-LLM modules and composition roots must never spawn. */
const MODEL_CLI_NAMES = [
  "claude",
  "pi",
  "codex",
  "ollama",
  "gemini",
  "aider",
  "opencode",
  "goose",
  "llm",
] as const;

const MODEL_CLI_BIN_RE = new RegExp(
  `^(?:.*[\\\\/])?(${MODEL_CLI_NAMES.join("|")})(?:\\.exe)?$`,
  "i",
);
const MODEL_CLI_CMD_RE = new RegExp(
  `^\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*(?:.*[\\\\/])?(${MODEL_CLI_NAMES.join("|")})(?:\\.exe)?(?:\\s|$)`,
  "i",
);

const ZERO_LLM_MODULES: ReadonlySet<ModuleName> = new Set<ModuleName>([
  "core",
  "collectors",
  "host-tools",
]);

/** Only `core/relay-service.ts` may invoke `Bun.spawnSync` (for launchctl/systemctl). */
const ALLOWED_CORE_SPAWN_FILES: ReadonlySet<string> = new Set(["core/relay-service.ts"]);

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

/** Extracts static value imports, type-only imports, side-effect imports, dynamic `import()`, and `require()`. */
function extractImports(content: string): ExtractedImport[] {
  const cleaned = stripComments(content);
  const found: ExtractedImport[] = [];
  const seen = new Set<string>();
  const add = (specifier: string, kind: ImportKind) => {
    const key = `${kind}:${specifier}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ specifier, kind });
  };

  for (const m of cleaned.matchAll(
    /\b(?:import|export)\s+(type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+))?)\s+from\s+["']([^"']+)["']/g,
  )) {
    if (m[2]) add(m[2], m[1] ? "type-only" : "static-value");
  }
  for (const m of cleaned.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
    if (m[1]) add(m[1], "static-value");
  }
  for (const m of cleaned.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    if (m[1]) add(m[1], "dynamic");
  }
  for (const m of cleaned.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
    if (m[1]) add(m[1], "static-value");
  }
  return found;
}

function moduleOf(relPath: string): ModuleName | undefined {
  const top = relPath.split("/")[0];
  return top && MODULES.has(top) ? (top as ModuleName) : undefined;
}

function isModelClient(specifier: string): boolean {
  return MODEL_CLIENT_PATTERNS.some((re) => re.test(specifier));
}

function normalizeTarget(fromRelPath: string, specifier: string): string {
  const fromDir = posix.dirname(fromRelPath);
  return posix.normalize(posix.join(fromDir, specifier)).replace(/\.ts$/, "");
}

/** Finds direct spawns of a model CLI binary (`Bun.spawn(["claude", ...])`, `execFile("pi", ...)`, ``Bun.$`claude ...` ``). */
function findDirectModelCliSpawns(content: string): string[] {
  const cleaned = stripComments(content);
  const hits = new Set<string>();

  // Array-form argv: Bun.spawn(["claude", ...]), spawnSync(["/usr/bin/pi", ...]), etc.
  for (const m of cleaned.matchAll(
    /\b(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn|execFileSync|execFile)\s*\(\s*\[\s*["'`]([^"'`]+)["'`]/g,
  )) {
    const bin = m[1]?.trim();
    const match = bin ? MODEL_CLI_BIN_RE.exec(bin) : null;
    if (match?.[1]) hits.add(match[1].toLowerCase());
  }

  // String-form binary or shell command: execFile("claude", ...), exec("claude -p ..."), spawn("codex", ...)
  for (const m of cleaned.matchAll(
    /\b(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn|execFileSync|execFile|execSync|exec)\s*\(\s*["'`]([^"'`]+)["'`]/g,
  )) {
    const cmd = m[1];
    const match = cmd ? MODEL_CLI_CMD_RE.exec(cmd) : null;
    if (match?.[1]) hits.add(match[1].toLowerCase());
  }

  // Bun.$`claude ...` shell template literal
  for (const m of cleaned.matchAll(/\bBun\.\$\s*`([^`]+)`/g)) {
    const cmd = m[1];
    const match = cmd ? MODEL_CLI_CMD_RE.exec(cmd) : null;
    if (match?.[1]) hits.add(match[1].toLowerCase());
  }

  return [...hits];
}

/** Finds process-spawning API calls (`Bun.spawn`, `Bun.spawnSync`, `Bun.$`). */
function findCoreProcessSpawnApis(content: string): string[] {
  const cleaned = stripComments(content);
  const apis = new Set<string>();
  for (const m of cleaned.matchAll(/\b(Bun\.spawnSync|Bun\.spawn)\s*\(/g)) {
    if (m[1]) apis.add(m[1]);
  }
  if (/\bBun\.\$\s*`/.test(cleaned)) apis.add("Bun.$");
  return [...apis];
}

/** Finds bare model-CLI string literals in spawn-capable core files. */
function findModelCliLiterals(content: string): string[] {
  const cleaned = stripComments(content);
  const hits = new Set<string>();
  for (const m of cleaned.matchAll(/["']([^"'\n]+)["']/g)) {
    const match = m[1] ? MODEL_CLI_BIN_RE.exec(m[1].trim()) : null;
    if (match?.[1]) hits.add(match[1].toLowerCase());
  }
  return [...hits];
}

function checkImportBoundaries(
  files: readonly SourceFile[],
  opts: { checkUnusedExemptions?: boolean } = {},
): string[] {
  const violations: string[] = [];

  for (const file of files) {
    const fromModule = moduleOf(file.relPath);
    const imports = extractImports(file.content);

    if (!fromModule) {
      const rule = COMPOSITION_ROOT_RULES[file.relPath];
      if (!rule) {
        violations.push(
          `${file.relPath}: must live under src/core, src/collectors, src/host-tools, or src/triage`,
        );
        continue;
      }

      for (const cli of findDirectModelCliSpawns(file.content)) {
        violations.push(`${file.relPath}: composition root cannot spawn model CLI "${cli}"`);
      }

      const usedExemptions = new Set<string>();
      for (const imp of imports) {
        if (isModelClient(imp.specifier)) {
          violations.push(
            `${file.relPath}: composition root cannot import model client "${imp.specifier}"`,
          );
          continue;
        }
        if (!imp.specifier.startsWith(".")) continue;

        const targetRel = normalizeTarget(file.relPath, imp.specifier);
        const targetModule = moduleOf(targetRel);
        if (!targetModule) {
          violations.push(
            `${file.relPath}: composition root cannot import outside module boundary ("${imp.specifier}" -> ${targetRel})`,
          );
          continue;
        }

        if (rule.allowedModules.has(targetModule)) continue;

        const exemption = rule.exemptions[targetRel];
        if (!exemption) {
          violations.push(
            `${file.relPath}: composition root cannot import "${targetRel}" without a per-import exemption`,
          );
          continue;
        }
        usedExemptions.add(targetRel);
        if (!exemption.kinds.includes(imp.kind)) {
          violations.push(
            `${file.relPath}: exemption for "${targetRel}" allows only [${exemption.kinds.join(", ")}], not "${imp.kind}"`,
          );
        }
      }

      if (opts.checkUnusedExemptions) {
        for (const exemptedTarget of Object.keys(rule.exemptions)) {
          if (!usedExemptions.has(exemptedTarget)) {
            violations.push(
              `${file.relPath}: unused composition-root exemption "${exemptedTarget}"`,
            );
          }
        }
      }
      continue;
    }

    const allowed = ALLOWED_TARGETS[fromModule];

    if (ZERO_LLM_MODULES.has(fromModule)) {
      for (const cli of findDirectModelCliSpawns(file.content)) {
        violations.push(`${file.relPath}: ${fromModule} cannot spawn model CLI "${cli}"`);
      }
    }

    if (fromModule === "core") {
      const spawnApis = findCoreProcessSpawnApis(file.content);
      if (spawnApis.length > 0 && !ALLOWED_CORE_SPAWN_FILES.has(file.relPath)) {
        for (const api of spawnApis) {
          violations.push(
            `${file.relPath}: core cannot invoke process-spawning API "${api}" outside [${[...ALLOWED_CORE_SPAWN_FILES].join(", ")}]`,
          );
        }
      }
      if (ALLOWED_CORE_SPAWN_FILES.has(file.relPath)) {
        for (const cli of findModelCliLiterals(file.content)) {
          violations.push(
            `${file.relPath}: spawn-capable core file cannot reference model CLI "${cli}"`,
          );
        }
      }
    }

    for (const imp of imports) {
      if (fromModule === "core" && /^(?:node:)?child_process$/.test(imp.specifier)) {
        violations.push(`${file.relPath}: core cannot import "${imp.specifier}"`);
        continue;
      }

      if (ZERO_LLM_MODULES.has(fromModule) && isModelClient(imp.specifier)) {
        violations.push(
          `${file.relPath}: ${fromModule} cannot import model client "${imp.specifier}"`,
        );
        continue;
      }

      if (!imp.specifier.startsWith(".")) continue;
      const targetRel = normalizeTarget(file.relPath, imp.specifier);
      const targetModule = moduleOf(targetRel);

      if (!targetModule) {
        violations.push(
          `${file.relPath}: ${fromModule} cannot import outside module boundary ("${imp.specifier}" -> ${targetRel})`,
        );
        continue;
      }

      if (!allowed.has(targetModule)) {
        violations.push(
          `${file.relPath}: ${fromModule} cannot import from ${targetModule} ("${imp.specifier}")`,
        );
      }
    }
  }

  return violations;
}

/** Walks all transitive static runtime (`static-value`) local imports starting from `entryRelPath`. */
function collectStaticImportGraph(
  entryRelPath: string,
  filesByRelPath: ReadonlyMap<string, SourceFile>,
): Set<string> {
  const visited = new Set<string>();
  const queue = [entryRelPath];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const file = filesByRelPath.get(current);
    if (!file) continue;

    for (const imp of extractImports(file.content)) {
      if (imp.kind !== "static-value" || !imp.specifier.startsWith(".")) continue;
      const base = normalizeTarget(current, imp.specifier);
      const candidates = [`${base}.ts`, `${base}/index.ts`];
      const resolved = candidates.find((c) => filesByRelPath.has(c));
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
  }

  return visited;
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

test("src/ modules and composition roots satisfy import boundaries and zero-LLM core", () => {
  const srcRoot = resolve(import.meta.dir, "..");
  const files = collectNonTestTsFiles(srcRoot);

  // Sanity: all four modules and both composition roots exist.
  const seenModules = new Set(files.map((f) => moduleOf(f.relPath)).filter(Boolean));
  expect(seenModules).toEqual(new Set(["core", "collectors", "host-tools", "triage"]));
  const relPaths = new Set(files.map((f) => f.relPath));
  expect(relPaths.has("relay-server.ts")).toBe(true);
  expect(relPaths.has("doctor.ts")).toBe(true);

  const violations = checkImportBoundaries(files, { checkUnusedExemptions: true });
  expect(violations).toEqual([]);
});

test("follow-up sweep readers live in src/host-tools, so scheduled collectors never need Full Disk Access for chat.db", () => {
  const srcRoot = resolve(import.meta.dir, "..");
  const files = collectNonTestTsFiles(srcRoot);
  const touchesChatDb = (f: SourceFile) => /chat\.db|Library\/Messages|"Messages"/.test(f.content);
  expect(
    files
      .filter((f) => moduleOf(f.relPath) !== "host-tools" && touchesChatDb(f))
      .map((f) => f.relPath),
  ).toEqual([]);
  expect(files.some((f) => f.relPath === "host-tools/imessage.ts" && touchesChatDb(f))).toBe(true);
  expect(
    files.some(
      (f) => /\bscripts\/mail-apple\b/.test(f.content) && f.relPath === "host-tools/followups.ts",
    ),
  ).toBe(true);
});

test("relay-server.ts static import graph loads only core and host-tools when triage tools are not enabled", () => {
  const srcRoot = resolve(import.meta.dir, "..");
  const files = collectNonTestTsFiles(srcRoot);
  const filesByRelPath = new Map(files.map((f) => [f.relPath, f]));

  const graph = collectStaticImportGraph("relay-server.ts", filesByRelPath);

  // Sanity: traversal actually walked core and host-tools.
  expect(graph.has("relay-server.ts")).toBe(true);
  expect(graph.has("core/relay-mcp.ts")).toBe(true);
  expect(graph.has("host-tools/registry.ts")).toBe(true);

  // Zero triage or collector files in the static runtime graph.
  const nonCoreOrHostTools = [...graph].filter((rel) => {
    if (rel === "relay-server.ts") return false;
    const mod = moduleOf(rel);
    return mod !== "core" && mod !== "host-tools";
  });
  expect(nonCoreOrHostTools).toEqual([]);
  expect(graph.has("triage/llm.ts")).toBe(false);
  expect(graph.has("triage/research.ts")).toBe(false);
  expect(graph.has("triage/relay-triage.ts")).toBe(false);
  expect(graph.has("collectors/registry.ts")).toBe(false);
});

test("boundary checker covers src/doctor.ts and src/relay-server.ts with per-import exemptions", () => {
  const cases: Array<{ relPath: string; content: string; expected: RegExp }> = [
    {
      relPath: "relay-server.ts",
      content: 'import { triage } from "./triage/llm";',
      expected: /composition root cannot import "triage\/llm" without a per-import exemption/,
    },
    {
      relPath: "relay-server.ts",
      content: 'import { registerRelayTriageTools } from "./triage/relay-triage";',
      expected:
        /exemption for "triage\/relay-triage" allows only \[dynamic, type-only\], not "static-value"/,
    },
    {
      relPath: "relay-server.ts",
      content: 'import "./collectors/registry";',
      expected:
        /composition root cannot import "collectors\/registry" without a per-import exemption/,
    },
    {
      relPath: "relay-server.ts",
      content: 'import Anthropic from "@anthropic-ai/sdk";',
      expected: /composition root cannot import model client "@anthropic-ai\/sdk"/,
    },
    {
      relPath: "doctor.ts",
      content: 'import { triage } from "./triage/llm";',
      expected: /composition root cannot import "triage\/llm" without a per-import exemption/,
    },
    {
      relPath: "doctor.ts",
      content: 'import OpenAI from "openai";',
      expected: /composition root cannot import model client "openai"/,
    },
  ];

  for (const c of cases) {
    const violations = checkImportBoundaries([{ relPath: c.relPath, content: c.content }]);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0]).toMatch(c.expected);
  }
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

test("boundary checker rejects core (and composition roots) spawning a model CLI", () => {
  const cases: Array<{ relPath: string; content: string; expected: RegExp }> = [
    {
      relPath: "core/relay.ts",
      content: 'const proc = Bun.spawn(["claude", "-p", "--output-format", "json"]);',
      expected: /core cannot spawn model CLI "claude"/,
    },
    {
      relPath: "core/egress.ts",
      content: 'const res = Bun.spawnSync(["/usr/local/bin/pi", "--print"]);',
      expected: /core cannot spawn model CLI "pi"/,
    },
    {
      relPath: "core/http.ts",
      content: "const cmd = buildArgv(); const proc = Bun.spawn(cmd, { stdout: 'pipe' });",
      expected: /core cannot invoke process-spawning API "Bun\.spawn"/,
    },
    {
      relPath: "core/spool.ts",
      content: 'import { execFile } from "node:child_process"; execFile("codex", ["exec"]);',
      expected: /core cannot spawn model CLI "codex"/,
    },
    {
      relPath: "core/lease.ts",
      content: "await Bun.$`ollama run llama3`;",
      expected: /core cannot spawn model CLI "ollama"/,
    },
    {
      relPath: "core/relay-service.ts",
      content: 'const cmd = ["claude", "-p"]; Bun.spawnSync(cmd);',
      expected: /spawn-capable core file cannot reference model CLI "claude"/,
    },
    {
      relPath: "relay-server.ts",
      content: 'Bun.spawn(["claude", "-p"]);',
      expected: /composition root cannot spawn model CLI "claude"/,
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
