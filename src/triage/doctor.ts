/**
 * Read-only setup and state checks: `task doctor`. Prints one `ok|warn|fail name: detail` line
 * per check, then Tell's and Noon's own doctors and recent runs. Exits 1 if any check fails.
 * Never prints secrets. Live Slack checks follow the same `SLACK_<NAME>_DIRECT_WEB_API` policy as
 * `webApi()`: `xoxp` always live-checks, and `xoxc`/`xoxd` live-checks unless direct web API
 * calls are disabled.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type Config, effectiveEgress, expand, loadConfig, sourceIds } from "../core/config";
import { formatLease, readLease } from "../core/lease";
import { formatPause, readPause } from "../core/pause";
import {
  isSpoolPushActive,
  relayInboxUrl,
  relayToken,
  relayTokenEnvName,
  safeRelayUrl,
} from "../core/relay";
import { relayDaemonCheck, relayGrantFindings } from "../core/relay-service";
import { DEFAULT_SPOOL_MAX_EVENTS, openSpool, spoolPath } from "../core/spool";
import { collectorRegistry, scopedCollectorEnv } from "../collectors/registry";
import { readUsers } from "../collectors/sources/slack";
import { probe } from "./research";

const root = resolve(import.meta.dir, "../..");
let failed = false;

function report(status: "ok" | "warn" | "fail", name: string, detail: string) {
  if (status === "fail") failed = true;
  console.log(`${status.padEnd(4)} ${name}: ${detail}`);
}

function run(argv: string[]) {
  const p = Bun.spawnSync(argv, { cwd: root, stdin: "ignore" });
  return { code: p.exitCode, out: `${p.stdout}${p.stderr}`.trim() };
}

/** Runs another tool's doctor with its output passed through; a nonzero exit fails. */
function delegate(name: string, argv: string[]) {
  console.log(`\n# ${name}`);
  const p = Bun.spawnSync(argv, { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  if (p.exitCode !== 0) report("fail", name, `${argv.join(" ")} exited ${p.exitCode}`);
}

const ago = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 120 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
};

export function heartbeatCheck(
  env: Record<string, string | undefined>,
  hasNoonHealthchecks: boolean,
): { status: "ok" | "warn"; detail: string } {
  if (env.WATCH_HEARTBEAT_CMD)
    return { status: "ok", detail: "configured via WATCH_HEARTBEAT_CMD (redacted)" };
  if (env.WATCH_HEARTBEAT_URL)
    return { status: "ok", detail: "configured via WATCH_HEARTBEAT_URL (redacted)" };
  if (hasNoonHealthchecks)
    return { status: "ok", detail: "configured via noon-healthchecks on PATH" };
  return {
    status: "warn",
    detail: "not configured; set WATCH_HEARTBEAT_URL or WATCH_HEARTBEAT_CMD in .env.local",
  };
}

export function pauseCheck(
  root: string,
  now = Date.now(),
): { status: "ok" | "warn"; detail: string } {
  const pause = readPause(root, now, { cleanup: false });
  return pause
    ? { status: "warn", detail: formatPause(pause, now) }
    : { status: "ok", detail: "not paused" };
}

export function egressCheck(node?: Config["node"]): { status: "ok" | "warn"; detail: string } {
  const egress = effectiveEgress(node);
  if (!egress) {
    return { status: "ok", detail: "default_mode allow · 0 rules (not configured)" };
  }
  const rulesLabel = `${egress.rules.length} ${egress.rules.length === 1 ? "rule" : "rules"}`;
  const customPart = egress.custom_patterns.length
    ? `, ${egress.custom_patterns.length} custom ${egress.custom_patterns.length === 1 ? "pattern" : "patterns"}`
    : "";
  return {
    status: "ok",
    detail: `default_mode ${egress.default_mode} · ${rulesLabel}${customPart}`,
  };
}

function extractAuthorizedKeysCommands(content: string): string[] {
  const commands: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let i = 0;
    while (i < line.length) {
      // Stop once we reach an unquoted space (start of SSH key type/material).
      if (line[i] === " " || line[i] === "\t") break;
      if (line.startsWith('command="', i) && (i === 0 || line[i - 1] === ",")) {
        i += 'command="'.length;
        let cmd = "";
        while (i < line.length) {
          const ch = line[i]!;
          if (ch === "\\" && i + 1 < line.length) {
            cmd += line[i + 1]!;
            i += 2;
            continue;
          }
          if (ch === '"') {
            i++;
            break;
          }
          cmd += ch;
          i++;
        }
        if (cmd) commands.push(cmd);
        continue;
      }
      if (line[i] === '"') {
        i++;
        while (i < line.length) {
          if (line[i] === "\\" && i + 1 < line.length) {
            i += 2;
            continue;
          }
          if (line[i] === '"') {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      i++;
    }
  }
  return commands;
}

function expandHomeVars(text: string, home: string): string {
  const cleanHome = home.replace(/\/+$/, "");
  return text
    .replace(/\$\{HOME\}(?=\/|$|[\s"'`;|&)])/g, cleanHome)
    .replace(/\$HOME(?=\/|$|[\s"'`;|&)])/g, cleanHome)
    .replace(/(^|[\s"'`=:(])~(?=\/)/g, `$1${cleanHome}`);
}

function firstExecutableToken(cmd: string): string | undefined {
  const tokens = cmd.match(/"(?:\\.|[^"\\])*"|'(?:[^'])*'|\S+/g) ?? [];
  for (const raw of tokens) {
    const tok =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    if (tok === "exec" || tok === "env") continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    return tok;
  }
  return undefined;
}

function isInsideRoot(filePath: string, roots: ReadonlySet<string>): boolean {
  const abs = resolve(filePath);
  for (const r of roots) {
    if (abs === r || abs.startsWith(`${r}/`)) return true;
  }
  return false;
}

function referencesAnyRoot(text: string, roots: ReadonlySet<string>): boolean {
  for (const r of roots) {
    const escaped = r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?=/|$|[\\s"'\\x60;|&)])`);
    if (re.test(text)) return true;
  }
  return false;
}

function extractCheckoutEntrypoints(text: string, roots: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const r of roots) {
    const escaped = r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const absRe = new RegExp(`${escaped}/((?:src|scripts)/[A-Za-z0-9_./-]+)`, "g");
    for (const m of text.matchAll(absRe)) {
      if (m[1]) found.add(m[1]);
    }
  }
  const relRe = /(?<![A-Za-z0-9_./:-])(?:\.\/)?((?:src|scripts)\/[A-Za-z0-9_./-]+)/g;
  for (const m of text.matchAll(relRe)) {
    if (m[1]) found.add(m[1]);
  }
  return [...found];
}

/**
 * Inspects hub SSH forced-command wrappers in `~/.ssh/authorized_keys` (and any local wrapper
 * scripts they invoke) that target this checkout, flagging any referenced `src/` or `scripts/`
 * entrypoint that no longer exists.
 */
export function sshWrapperCheck(
  root: string,
  opts: { home?: string; authorizedKeysPath?: string; primary?: string } = {},
): { status: "ok" | "warn" | "fail"; detail: string } {
  const home = opts.home ?? homedir();
  const authPath = opts.authorizedKeysPath ?? join(home, ".ssh", "authorized_keys");
  if (!existsSync(authPath)) {
    return { status: "ok", detail: "no ~/.ssh/authorized_keys" };
  }

  let content: string;
  try {
    content = readFileSync(authPath, "utf8");
  } catch (e) {
    return { status: "warn", detail: `cannot read ${authPath}: ${(e as Error).message}` };
  }

  const roots = new Set<string>([resolve(root)]);
  try {
    roots.add(realpathSync(root));
  } catch {
    // ignore realpath errors on non-existent test paths
  }
  if (opts.primary) {
    roots.add(resolve(opts.primary));
    try {
      roots.add(realpathSync(opts.primary));
    } catch {
      // ignore
    }
  }

  const commands = extractAuthorizedKeysCommands(content);
  let matchedWrappers = 0;
  const missing: Array<{ source: string; entry: string }> = [];

  for (const rawCmd of commands) {
    const expandedCmd = expandHomeVars(rawCmd, home);
    const firstTok = firstExecutableToken(expandedCmd);
    let sourceLabel = authPath;
    let inspectText = expandedCmd;

    if (firstTok && isAbsolute(firstTok) && !isInsideRoot(firstTok, roots)) {
      try {
        if (existsSync(firstTok) && statSync(firstTok).isFile()) {
          const buf = readFileSync(firstTok);
          if (buf.length <= 65_536 && !buf.includes(0)) {
            sourceLabel = firstTok;
            const uncommented = buf
              .toString("utf8")
              .split(/\r?\n/)
              .filter((line) => !line.trimStart().startsWith("#"))
              .join("\n");
            inspectText = expandHomeVars(uncommented, home);
          }
        }
      } catch {
        // fall back to inspecting the authorized_keys command string
      }
    }

    if (!referencesAnyRoot(inspectText, roots)) continue;
    matchedWrappers++;
    for (const entry of extractCheckoutEntrypoints(inspectText, roots)) {
      if (!existsSync(join(root, entry))) {
        missing.push({ source: sourceLabel, entry });
      }
    }
  }

  if (missing.length > 0) {
    const summary = missing.map((m) => `${m.source} -> ${m.entry} (missing)`).join("; ");
    return {
      status: "fail",
      detail: `${summary}; update wrapper to call ./scripts/relay-mcp`,
    };
  }
  if (matchedWrappers > 0) {
    return {
      status: "ok",
      detail: `${matchedWrappers} hub SSH wrapper${matchedWrappers === 1 ? "" : "s"} verified`,
    };
  }
  return { status: "ok", detail: "no hub SSH forced-command wrappers found" };
}

export function configCheck(root: string): {
  status: "ok" | "fail";
  detail: string;
  cfg?: Config;
} {
  try {
    const cfg = loadConfig(root);
    const collectors = sourceIds(cfg);
    const hostTools = Object.entries(cfg.host_tools)
      .filter(([, v]) => Boolean((v as { enabled?: boolean } | undefined)?.enabled))
      .map(([k]) => k);
    const proxies = Object.keys(cfg.mcp_proxies);
    if (collectors.length === 0 && hostTools.length === 0 && proxies.length === 0) {
      return {
        status: "fail",
        detail: "no collectors, host_tools, or mcp_proxies configured; add one to relay.local.yaml",
        cfg,
      };
    }
    const parts = [`schema v${cfg.schema_version}`, `mode ${cfg.upstream.mode}`];
    if (collectors.length) parts.push(`collectors ${collectors.join(", ")}`);
    if (hostTools.length) parts.push(`host_tools ${hostTools.join(", ")}`);
    if (proxies.length) parts.push(`mcp_proxies ${proxies.join(", ")}`);
    return { status: "ok", detail: parts.join(" · "), cfg };
  } catch (e) {
    return { status: "fail", detail: (e as Error).message };
  }
}

export function relayCheck(
  root: string,
  upstream: Config["upstream"] | undefined,
  env: Record<string, string | undefined>,
  now = Date.now(),
  standaloneTriageEnabled?: boolean,
): { status: "ok" | "warn"; detail: string } {
  const lease = readLease(root, now, { cleanup: false });
  const leasePart = lease ? formatLease(lease, now) : undefined;

  if (isSpoolPushActive(upstream, lease)) {
    const inboxUrl = relayInboxUrl(upstream);
    const target = inboxUrl ? safeRelayUrl(inboxUrl) : "[unconfigured]";
    const tokenEnv = relayTokenEnvName(upstream);
    const hasToken = Boolean(relayToken(upstream, env));
    const maxEvents = upstream?.spool_max_events ?? DEFAULT_SPOOL_MAX_EVENTS;
    const sideBySide = standaloneTriageEnabled ? ", standalone_triage on" : "";
    let pendingSuffix = "";
    const dbFile = spoolPath(root);
    if (existsSync(dbFile)) {
      const spool = openSpool(dbFile, { maxEvents });
      try {
        const s = spool.stats();
        pendingSuffix = `, spool ${s.pending} pending/${s.delivered} delivered (max ${maxEvents})`;
      } finally {
        spool.close();
      }
    }
    const suffix = leasePart ? `; ${leasePart}` : "";
    if (!hasToken) {
      return {
        status: "warn",
        detail: `spool push ${target} · ${tokenEnv} not set${sideBySide}${pendingSuffix}${suffix}`,
      };
    }
    return {
      status: "ok",
      detail: `spool push ${target} · ${tokenEnv} set (redacted), passthrough >= ${upstream?.passthrough_priority ?? "emergency"}${sideBySide}${pendingSuffix}${suffix}`,
    };
  }

  if (upstream?.url) {
    const target = safeRelayUrl(upstream.url);
    const tokenEnv = relayTokenEnvName(upstream);
    const hasToken = Boolean(relayToken(upstream, env));
    const suffix = leasePart ? `; ${leasePart}` : "";
    if (!hasToken) {
      return {
        status: "warn",
        detail: `push ${target} · ${tokenEnv} not set (fails open to local tell)${suffix}`,
      };
    }
    return {
      status: "ok",
      detail: `push ${target} · ${tokenEnv} set (redacted), passthrough >= ${upstream.passthrough_priority}, mode ${upstream.triage_mode}${suffix}`,
    };
  }

  if (leasePart) {
    return { status: "ok", detail: leasePart };
  }

  if (upstream?.mode === "pull") {
    return {
      status: "ok",
      detail: `pull (no active lease; passthrough >= ${upstream.passthrough_priority}, min >= ${upstream.min_priority})`,
    };
  }

  return { status: "ok", detail: "standalone (no upstream push, no active lease)" };
}

export async function runDoctor() {
  // Checkout: scheduled jobs run only from the primary checkout.
  const primary = dirname(
    run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]).out,
  );
  if (primary === root) report("ok", "checkout", root);
  else report("warn", "checkout", `worktree; scheduled jobs run from ${primary}`);
  const counts = run(["git", "rev-list", "--left-right", "--count", "@{upstream}...HEAD"]);
  if (counts.code !== 0)
    report("warn", "upstream", "no upstream branch; the update job can't pull");
  else {
    const [behind, ahead] = counts.out.split(/\s+/).map(Number);
    if (behind)
      report("warn", "upstream", `${behind} behind as of last fetch; the update job pulls hourly`);
    else report("ok", "upstream", ahead ? `${ahead} ahead` : "current as of last fetch");
  }

  // Per-clone files
  if (existsSync(join(root, "relay.local.yaml"))) report("ok", "relay.local.yaml", "present");
  else report("fail", "relay.local.yaml", "missing; run task setup:config");
  if (existsSync(join(root, "triage.local.yaml"))) {
    report(
      "warn",
      "triage.local.yaml",
      "legacy v1 file still present; remove after migrating to relay.local.yaml",
    );
  }
  const envMode = statSync(join(root, ".env.local")).mode & 0o777;
  if (envMode & 0o077)
    report("warn", ".env.local", `mode ${envMode.toString(8)}; run chmod 600 .env.local`);
  else report("ok", ".env.local", `mode ${envMode.toString(8)}`);
  const tellYaml = join(primary, ".git", "tell.yaml");
  if (existsSync(tellYaml)) report("ok", "tell.yaml", tellYaml);
  else report("fail", "tell.yaml", "missing, so notifications go to stderr; run task setup:tell");

  // Config, tools, and credentials
  const cfgRes = configCheck(root);
  report(cfgRes.status, "config", cfgRes.detail);
  const cfg = cfgRes.cfg;

  const sources = cfg?.collectors;
  const st = cfg?.standalone_triage;
  const tools = ["tell", "noon"];
  if (st && st.enabled !== false && cfg?.upstream.mode !== "push") {
    tools.push(st.llm.agent === "command" ? st.llm.command![0]! : st.llm.agent);
  }
  if (st?.research && !tools.includes("claude")) tools.push("claude");
  for (const [kind, instances] of Object.entries(sources ?? {})) {
    if (Object.keys(instances).length === 0) continue;
    for (const tool of collectorRegistry.get(kind)?.requiredTools ?? []) {
      if (!tools.includes(tool)) tools.push(tool);
    }
  }
  const missing = tools.filter((t) => !Bun.which(t));
  if (missing.length) report("fail", "tools", `not on PATH: ${missing.join(", ")}`);
  else report("ok", "tools", tools.join(", "));

  // Collector doctor checks: each registered collector runs with its fail-closed scoped env.
  const stateDir = join(root, ".state");
  const vips = Object.keys(st?.vips ?? {});
  const collectorCheckTasks: Promise<import("../collectors/registry").DoctorCheck[]>[] = [];
  for (const [kind, instances] of Object.entries(sources ?? {})) {
    const mod = collectorRegistry.get(kind);
    if (!mod?.doctorChecks) continue;
    for (const [instance, config] of Object.entries(instances)) {
      collectorCheckTasks.push(
        mod.doctorChecks({
          root,
          stateDir,
          instance,
          config,
          env: scopedCollectorEnv(mod, instance, process.env),
          vips,
        }),
      );
    }
  }
  const seenCheckNames = new Set<string>();
  for (const checks of await Promise.all(collectorCheckTasks)) {
    for (const c of checks) {
      if (seenCheckNames.has(c.name)) continue;
      seenCheckNames.add(c.name);
      report(c.status, c.name, c.detail);
    }
  }

  // Research: what its restricted agent gets on this host, so a server that needs signing in again
  // shows here rather than as briefs quietly missing.
  const research = st?.research;
  if (research) {
    if (!Object.keys(research.profiles).length)
      report("warn", "research", "no profiles, so nothing is researched");
    const gone = research.repos.filter((p) => !existsSync(expand(p)));
    if (gone.length) report("fail", "research repos", `missing: ${gone.join(", ")}`);
    else if (research.repos.length) report("ok", "research repos", research.repos.join(", "));
    try {
      const { servers, tools: offered } = await probe(research);
      for (const s of servers) {
        const label = `research ${s.name}`;
        const count = offered.filter((t) => t.startsWith(`mcp__${s.name}__`)).length;
        if (s.status === "connected") report("ok", label, `connected, ${count} tools`);
        else report("fail", label, `${s.status}; check it with claude mcp list`);
      }
      const absent = research.tools.filter((t) => !offered.includes(t));
      if (absent.length) report("fail", "research tools", `not offered: ${absent.join(", ")}`);
      else report("ok", "research tools", `${research.tools.length} allowed`);
    } catch (e) {
      report("fail", "research", (e as Error).message);
    }
  }

  // VIPs cross-checked against the Slack caches the last run synced
  const slackCache = (name: string) => join(stateDir, "slack", name);
  const slackNames = Object.keys(sources?.slack ?? {});
  if (vips.length && slackNames.length) {
    const emails = new Set(
      slackNames.flatMap((n) =>
        [...readUsers(slackCache(n)).values()].flatMap((u) => u.email ?? []),
      ),
    );
    const unknown = vips.filter((e) => !emails.has(e));
    if (!emails.size)
      report("warn", "vips", "not checked; no Slack users cache before the first run");
    else if (unknown.length)
      report(
        "warn",
        "vips",
        `not in any Slack workspace (typo, or Linear/Jira only): ${unknown.join(", ")}`,
      );
    else report("ok", "vips", `${vips.length} found in Slack`);
  }

  // State
  const cursors = join(root, ".state", "cursors.json");
  if (existsSync(cursors))
    report("ok", "cursors", `last advanced ${ago(Date.now() - statSync(cursors).mtimeMs)}`);
  else report("warn", "cursors", "none yet; no run has handled messages");

  const pauseStatus = pauseCheck(root);
  report(pauseStatus.status, "pause", pauseStatus.detail);
  const relayStatus = relayCheck(
    root,
    cfg?.upstream,
    process.env,
    Date.now(),
    cfg?.standalone_triage.enabled,
  );
  report(relayStatus.status, "relay", relayStatus.detail);
  const daemonStatus = relayDaemonCheck(root, cfg?.host_tools ?? {});
  report(daemonStatus.status, "relay daemon", daemonStatus.detail);
  for (const f of relayGrantFindings(root, cfg?.host_tools ?? {}))
    report(f.status, f.name, f.detail);
  const sshWrapperStatus = sshWrapperCheck(root, { primary });
  report(sshWrapperStatus.status, "ssh wrapper", sshWrapperStatus.detail);
  const egressStatus = egressCheck(cfg?.node);
  report(egressStatus.status, "relay egress", egressStatus.detail);
  const hbStatus = heartbeatCheck(process.env, Boolean(Bun.which("noon-healthchecks")));
  report(hbStatus.status, "heartbeat", hbStatus.detail);

  delegate("tell", ["tell", "-C", root, "doctor"]);
  delegate("noon", ["noon", "-C", root, "doctor"]);
  console.log("\n# recent runs");
  Bun.spawnSync(["noon", "-C", root, "history", "-n", "5"], {
    stdio: ["ignore", "inherit", "inherit"],
  });

  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await runDoctor();
