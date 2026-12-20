/**
 * Secret-free composition root for `task config:check`.
 * Imports both collector and host-tools registries so `loadConfig()` validates every
 * `collectors.*` and `host_tools.*` block against its module-owned schema without
 * requiring `.env.local`, Varlock, or any network calls.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import "./collectors/registry";
import "./host-tools/registry";
import { loadConfig, sourceIds } from "./core/config";

export type ConfigCheckResult = {
  schemaVersion: number;
  hasLocal: boolean;
  collectors: number;
  proxies: number;
};

export function parseConfigCheckArgs(argv: readonly string[]): {
  sharedRoot: string;
  localRoot: string;
} {
  let sharedRoot: string | undefined;
  let localRoot: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--shared") {
      const next = argv[++i];
      if (!next) throw new Error("--shared requires a directory path");
      sharedRoot = resolve(next);
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown flag: ${arg}`);
    } else if (!localRoot) {
      localRoot = resolve(arg);
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }

  const target = localRoot ?? resolve(process.cwd());
  return {
    sharedRoot: sharedRoot ?? target,
    localRoot: target,
  };
}

export function runConfigCheck(sharedRoot: string, localRoot: string): ConfigCheckResult {
  const cfg = loadConfig(sharedRoot, { localRoot });
  return {
    schemaVersion: cfg.schema_version,
    hasLocal: existsSync(join(localRoot, "relay.local.yaml")),
    collectors: sourceIds(cfg).length,
    proxies: Object.keys(cfg.mcp_proxies).length,
  };
}

export function cli(argv: readonly string[]): number {
  try {
    const { sharedRoot, localRoot } = parseConfigCheckArgs(argv);
    const res = runConfigCheck(sharedRoot, localRoot);
    console.log(
      `config ok (schema_version: ${res.schemaVersion}, relay.local.yaml: ${res.hasLocal ? "present" : "absent"}, collectors: ${res.collectors}, proxies: ${res.proxies})`,
    );
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
