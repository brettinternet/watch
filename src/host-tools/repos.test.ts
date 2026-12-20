import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpAuditPath } from "../core/audit";
import { createRelayServer } from "../relay-server";
import { runGitInspection, validateQuery, validateRevision } from "./repos";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const res = Bun.spawnSync(["/usr/bin/git", "-C", cwd, ...args], {
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/var/empty",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@acme.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@acme.test",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString() || `git failed: ${args.join(" ")}`);
}

function makeTempRepo(): { root: string; repo: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-repos-root-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "watch-repos-outside-")));
  cleanup.push(root, outside);

  const repo = join(root, "acme");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "src", "app.ts"), "export const contact = '555-234-5678';\n");
  writeFileSync(join(repo, ".env"), "SECRET_KEY=super-secret-value\n");
  writeFileSync(join(repo, "triage.local.yaml"), "secret: true\n");
  writeFileSync(join(outside, "leak.txt"), "OUTSIDE SECRET\n");
  symlinkSync(join(outside, "leak.txt"), join(repo, "src", "escape.ts"));
  git(repo, "add", "src/app.ts", ".env", "triage.local.yaml");
  git(repo, "commit", "-m", "initial commit");
  return { root, repo, outside };
}

function makeWatchRoot(relay: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-repos-cfg-"));
  cleanup.push(dir);
  writeFileSync(
    join(dir, "triage.yaml"),
    JSON.stringify(
      {
        version: 1,
        llm: { agent: "claude" },
        categories: { ops: "Ops" },
        notify: {},
        sources: {},
        relay,
      },
      null,
      2,
    ),
  );
  return dir;
}

test("git_inspect fails closed when disabled or allowed_roots is empty", async () => {
  const d1 = makeWatchRoot({ repos: { enabled: false, allowed_roots: ["/tmp"] } });
  const h1 = createRelayServer({ primary: d1, noSlack: true });
  const [ct1, st1] = InMemoryTransport.createLinkedPair();
  await h1.server.connect(st1);
  const c1 = new Client({ name: "t", version: "1" });
  await c1.connect(ct1);
  expect((await c1.listTools()).tools.map((t) => t.name)).not.toContain("git_inspect");
  await c1.close();
  await h1.close();

  const d2 = makeWatchRoot({ repos: { enabled: true, allowed_roots: [] } });
  const h2 = createRelayServer({ primary: d2, noSlack: true });
  const [ct2, st2] = InMemoryTransport.createLinkedPair();
  await h2.server.connect(st2);
  const c2 = new Client({ name: "t", version: "1" });
  await c2.connect(ct2);
  expect((await c2.listTools()).tools.map((t) => t.name)).not.toContain("git_inspect");
  await c2.close();
  await h2.close();
});

test("git_inspect blocks unauthorized roots, traversal, symlinks, sensitive paths, and unsafe args", async () => {
  const { root, repo, outside } = makeTempRepo();

  // Discovers allowed repo and lists only non-sensitive files.
  const listed = await runGitInspection({ action: "list_repos" }, [root]);
  expect(listed).toContain("acme");

  const files = await runGitInspection({ action: "list_files", repository: "acme" }, [root]);
  expect(files).toContain("src/app.ts");
  expect(files).not.toContain(".env");
  expect(files).not.toContain("triage.local.yaml");

  // Blocks outside root, subdirectory (enclosing repo), traversal, symlink escape, and sensitive files.
  await expect(runGitInspection({ action: "status", repository: outside }, [root])).rejects.toThrow(
    /outside configured allowed_roots/i,
  );
  await expect(
    runGitInspection({ action: "status", repository: join(repo, "src") }, [root]),
  ).rejects.toThrow(/Git repository root/i);
  await expect(
    runGitInspection({ action: "show_file", repository: "acme", path: "../outside/leak.txt" }, [
      root,
    ]),
  ).rejects.toThrow(/inside the selected repository/i);
  await expect(
    runGitInspection({ action: "show_file", repository: "acme", path: "src/escape.ts" }, [root]),
  ).rejects.toThrow(/outside the selected repository/i);
  await expect(
    runGitInspection({ action: "show_file", repository: "acme", path: ".env" }, [root]),
  ).rejects.toThrow(/sensitive/i);
  await expect(
    runGitInspection({ action: "show_file", repository: "acme", path: "triage.local.yaml" }, [
      root,
    ]),
  ).rejects.toThrow(/sensitive/i);

  // Rejects unsafe revisions and multiline queries.
  expect(() => validateRevision("--exec=sh")).toThrow(/revision/i);
  expect(() => validateRevision("main..HEAD")).toThrow(/revision/i);
  expect(() => validateQuery("foo\nbar")).toThrow(/single line/i);
});

test("git_inspect routes through core egress scrubbing and mode-0600 audit logging", async () => {
  const { root } = makeTempRepo();
  const watchRoot = makeWatchRoot({
    egress: { default_mode: "scrub_local" },
    repos: { enabled: true, allowed_roots: [root] },
  });

  const handle = createRelayServer({ primary: watchRoot, noSlack: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await handle.server.connect(st);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(ct);
  try {
    const res = await client.callTool({
      name: "git_inspect",
      arguments: { action: "show_file", repository: "acme", path: "src/app.ts" },
    });
    expect(res.isError).toBeFalsy();
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    expect(text).not.toContain("555-234-5678");

    const auditFile = mcpAuditPath(join(watchRoot, ".state"));
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const entries = readFileSync(auditFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) => JSON.parse(l) as { server: string; tool: string; ok: boolean; redactions?: number },
      );
    expect(
      entries.some(
        (e) => e.server === "repos" && e.tool === "git_inspect" && e.ok && (e.redactions ?? 0) > 0,
      ),
    ).toBe(true);
  } finally {
    await client.close();
    await handle.close();
  }
});
