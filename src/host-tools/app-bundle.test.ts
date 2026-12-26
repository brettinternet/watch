import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureMacosAppBundle,
  renderAppInfoPlist,
  type SyncCommandRunner,
  validateAppName,
} from "./app-bundle";

/** sha256 of every file under `dir`, keyed by relative path. */
function treeHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out[full.slice(dir.length)] = createHash("sha256").update(readFileSync(full)).digest("hex");
  }
  return out;
}

describe("relay launcher .app bundle", () => {
  it("rejects unsafe app names with path separators or traversal", () => {
    expect(validateAppName("Agent Relay")).toBe("Agent Relay");
    expect(() => validateAppName("../evil")).toThrow(/Invalid macOS app name/);
    expect(() => validateAppName("foo/bar")).toThrow(/Invalid macOS app name/);
    expect(() => validateAppName("bad..name")).toThrow(/Invalid macOS app name/);
    expect(() => validateAppName("")).toThrow(/Invalid macOS app name/);
  });

  it("renders background-only Info.plist with matching executable and bundle id", () => {
    const xml = renderAppInfoPlist({ appName: "Agent Relay", bundleId: "com.local.watch.relay" });
    expect(xml).toContain("<key>CFBundleExecutable</key>\n  <string>Agent Relay</string>");
    expect(xml).toContain(
      "<key>CFBundleIdentifier</key>\n  <string>com.local.watch.relay</string>",
    );
    expect(xml).toContain("<key>LSBackgroundOnly</key>\n  <true/>");
    expect(xml).toContain("<key>NSAppleEventsUsageDescription</key>");
  });

  it("reuses an unchanged bundle byte for byte so ad-hoc grants survive reinstalls", async () => {
    const appsDir = await mkdtemp(join(tmpdir(), "watch-app-bundle-reuse-"));
    try {
      let builds = 0;
      // Stand-in for clang/codesign: "compiles" a unique binary each time it runs.
      const runSync: SyncCommandRunner = (argv) => {
        if (argv.includes("-o")) {
          builds++;
          writeFileSync(argv[argv.indexOf("-o") + 1]!, `binary-${builds}-${Math.random()}`);
        }
        return { code: 0, stdout: "", stderr: "" };
      };
      const opts = {
        appName: "Agent Relay",
        bundleId: "com.local.watch.test",
        applicationsDir: appsDir,
        runSync,
      };
      const first = ensureMacosAppBundle(opts);
      expect(first.rebuilt).toBe(true);
      const before = treeHashes(first.appPath);

      const second = ensureMacosAppBundle(opts);
      expect(second.rebuilt).toBe(false);
      expect(builds).toBe(1);
      expect(treeHashes(second.appPath)).toEqual(before);

      // A changed identity (and so changed launcher stamp) rebuilds.
      const changed = ensureMacosAppBundle({ ...opts, bundleId: "com.local.watch.other" });
      expect(changed.rebuilt).toBe(true);
    } finally {
      await rm(appsDir, { recursive: true, force: true });
    }
  });

  if (process.platform === "darwin") {
    it("compiles, signs, runs the child under the launcher, and forwards SIGTERM", async () => {
      const appsDir = await mkdtemp(join(tmpdir(), "watch-app-bundle-test-"));
      try {
        const opts = {
          appName: "Agent Relay",
          bundleId: "com.local.watch.test",
          applicationsDir: appsDir,
        };
        const first = ensureMacosAppBundle(opts);
        expect(first.rebuilt).toBe(true);
        const verify = Bun.spawnSync(["/usr/bin/codesign", "--verify", first.appPath]);
        expect(verify.exitCode).toBe(0);
        const before = treeHashes(first.appPath);
        const second = ensureMacosAppBundle(opts);
        expect(second.rebuilt).toBe(false);
        expect(treeHashes(second.appPath)).toEqual(before);

        // The launcher stays the child's parent (so macOS attributes access to the bundle) and
        // forwards SIGTERM so the daemon drains gracefully.
        const proc = Bun.spawn(
          [
            first.executablePath,
            "/bin/sh",
            "-c",
            'trap "echo caught-term; exit 0" TERM; echo "ppid=$PPID"; while :; do sleep 0.05; done',
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const reader = proc.stdout.getReader();
        const firstChunk = new TextDecoder().decode((await reader.read()).value);
        expect(firstChunk.trim()).toBe(`ppid=${proc.pid}`);
        proc.kill("SIGTERM");
        const exitCode = await proc.exited;
        let trailing = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          trailing += new TextDecoder().decode(value);
        }
        expect(exitCode).toBe(0);
        expect(trailing).toContain("caught-term");
      } finally {
        await rm(appsDir, { recursive: true, force: true });
      }
    });
  }
});
