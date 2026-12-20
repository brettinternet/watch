/**
 * Read-only setup and state checks: `task doctor`. Prints one `ok|warn|fail name: detail` line
 * per check, then Tell's and Noon's own doctors and recent runs. Exits 1 if any check fails.
 * Never prints secrets. Live Slack checks follow the same `SLACK_<NAME>_DIRECT_WEB_API` policy as
 * `webApi()`: `xoxp` always live-checks, and `xoxc`/`xoxd` live-checks unless direct web API
 * calls are disabled.
 */
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Config, expand, loadConfig, sourceIds } from "../core/config";
import { formatLease, readLease } from "../core/lease";
import { formatPause, readPause } from "../core/pause";
import {
  isSpoolPushActive,
  relayInboxUrl,
  relayToken,
  relayTokenEnvName,
  safeRelayUrl,
} from "../core/relay";
import { DEFAULT_SPOOL_MAX_EVENTS, openSpool, spoolPath } from "../core/spool";
import { probe } from "./research";
import {
  BETTERSTACK_API,
  betterstackGet,
  type BetterstackPage,
  betterstackToken,
} from "../collectors/sources/betterstack";
import { jiraAuth, jiraGet } from "../collectors/sources/jira";
import { linearKey, linearQuery } from "../collectors/sources/linear";
import { ROOTLY_API, rootlyGet, rootlyKey, type RootlyPage } from "../collectors/sources/rootly";
import {
  directWebApiAllowed,
  readChannels,
  readUsers,
  serverEnv,
  webApi,
} from "../collectors/sources/slack";
import { trafficEvents } from "../collectors/sources/traffic";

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

async function slackAuth(name: string) {
  let env: Record<string, string>;
  try {
    env = serverEnv(name, process.env, "");
  } catch (e) {
    return report("fail", `slack/${name}`, (e as Error).message);
  }
  const xoxp = env.SLACK_MCP_XOXP_TOKEN;
  if (!xoxp) {
    if (!directWebApiAllowed(name, process.env)) {
      return report(
        "warn",
        `slack/${name}`,
        `xoxc/xoxd not live-tested; SLACK_${name.toUpperCase()}_DIRECT_WEB_API=false disables non-custom-TLS calls`,
      );
    }
    try {
      const body = (await webApi(name, process.env)("auth.test")) as {
        user?: string;
        team?: string;
      };
      report("ok", `slack/${name}`, `${body.user} @ ${body.team} (direct web API)`);
    } catch (e) {
      report(
        "fail",
        `slack/${name}`,
        `${(e as Error).message}; re-run: task setup:slack -- ${name}`,
      );
    }
    return;
  }
  try {
    const res = await fetch("https://slack.com/api/auth.test", {
      method: "POST",
      headers: { Authorization: `Bearer ${xoxp}` },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as {
      ok: boolean;
      error?: string;
      user?: string;
      team?: string;
    };
    if (body.ok) report("ok", `slack/${name}`, `${body.user} @ ${body.team}`);
    else report("fail", `slack/${name}`, `${body.error}; re-run: task setup:slack -- ${name}`);
  } catch (e) {
    report("fail", `slack/${name}`, `auth.test: ${(e as Error).message}`);
  }
}

/** A read-only identity request with the source's own credentials. */
async function whoami(label: string, check: () => Promise<string>) {
  try {
    report("ok", label, await check());
  } catch (e) {
    report("fail", label, (e as Error).message);
  }
}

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

export function egressCheck(relay: Config["relay"]): { status: "ok" | "warn"; detail: string } {
  const egress = relay?.egress;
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

export function relayCheck(
  root: string,
  relay: Config["relay"],
  env: Record<string, string | undefined>,
  now = Date.now(),
): { status: "ok" | "warn"; detail: string } {
  const lease = readLease(root, now, { cleanup: false });
  const leasePart = lease ? formatLease(lease, now) : undefined;

  if (isSpoolPushActive(relay, lease)) {
    const inboxUrl = relayInboxUrl(relay);
    const target = inboxUrl ? safeRelayUrl(inboxUrl) : "[unconfigured]";
    const tokenEnv = relayTokenEnvName(relay);
    const hasToken = Boolean(relayToken(relay, env));
    const maxEvents = relay?.spool_max_events ?? DEFAULT_SPOOL_MAX_EVENTS;
    const sideBySide = relay?.standalone_triage ? ", standalone_triage on" : "";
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
      detail: `spool push ${target} · ${tokenEnv} set (redacted), passthrough >= ${relay?.passthrough_priority ?? "emergency"}${sideBySide}${pendingSuffix}${suffix}`,
    };
  }

  if (relay?.enabled && relay.url) {
    const target = safeRelayUrl(relay.url);
    const tokenEnv = relayTokenEnvName(relay);
    const hasToken = Boolean(relayToken(relay, env));
    const suffix = leasePart ? `; ${leasePart}` : "";
    if (!hasToken) {
      return {
        status: "warn",
        detail: `push ${target} · ${tokenEnv} not set (fails open to local tell)${suffix}`,
      };
    }
    return {
      status: "ok",
      detail: `push ${target} · ${tokenEnv} set (redacted), passthrough >= ${relay.passthrough_priority}, mode ${relay.triage_mode}${suffix}`,
    };
  }

  if (leasePart) {
    return { status: "ok", detail: leasePart };
  }

  if (relay?.enabled) {
    return {
      status: "ok",
      detail: `enabled (no push url, no active lease; passthrough >= ${relay.passthrough_priority}, min >= ${relay.min_priority})`,
    };
  }

  return { status: "ok", detail: "standalone (no relay config, no active lease)" };
}

async function main() {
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
  if (existsSync(join(root, "triage.local.yaml"))) report("ok", "triage.local.yaml", "present");
  else report("fail", "triage.local.yaml", "missing; run task setup:config");
  const envMode = statSync(join(root, ".env.local")).mode & 0o777;
  if (envMode & 0o077)
    report("warn", ".env.local", `mode ${envMode.toString(8)}; run chmod 600 .env.local`);
  else report("ok", ".env.local", `mode ${envMode.toString(8)}`);
  const tellYaml = join(primary, ".git", "tell.yaml");
  if (existsSync(tellYaml)) report("ok", "tell.yaml", tellYaml);
  else report("fail", "tell.yaml", "missing, so notifications go to stderr; run task setup:tell");

  // Config, tools, and credentials
  let cfg: Config | undefined;
  try {
    cfg = loadConfig(root);
    const names = sourceIds(cfg);
    if (names.length) report("ok", "config", `llm ${cfg.llm.agent}; sources ${names.join(", ")}`);
    else report("fail", "config", "no sources; add one to triage.local.yaml");
  } catch (e) {
    report("fail", "config", (e as Error).message);
  }

  const sources = cfg?.sources;
  const tools = ["tell", "noon"];
  if (cfg) tools.push(cfg.llm.agent === "command" ? cfg.llm.command![0]! : cfg.llm.agent);
  if (cfg?.research && !tools.includes("claude")) tools.push("claude");
  if (Object.keys(sources?.slack ?? {}).length) tools.push("slack-mcp-server");
  const usesGh = Object.keys({ ...sources?.github, ...sources?.dependabot }).length > 0;
  if (usesGh) tools.push("gh");
  const missing = tools.filter((t) => !Bun.which(t));
  if (missing.length) report("fail", "tools", `not on PATH: ${missing.join(", ")}`);
  else report("ok", "tools", tools.join(", "));

  await Promise.all([
    ...Object.keys(sources?.slack ?? {}).map(slackAuth),
    ...Object.keys(sources?.linear ?? {}).map((name) =>
      whoami(`linear/${name}`, async () => {
        const { viewer } = await linearQuery<{ viewer: { name: string } }>(
          linearKey(name, process.env),
          "{ viewer { name } }",
        );
        return viewer.name;
      }),
    ),
    ...Object.entries(sources?.jira ?? {}).map(([name, s]) =>
      whoami(`jira/${name}`, async () => {
        const auth = jiraAuth(name, process.env);
        const me = await jiraGet<{ displayName: string }>(s, auth, "/rest/api/2/myself");
        return `${me.displayName} @ ${s.url}`;
      }),
    ),
    ...Object.entries(sources?.betterstack ?? {}).map(([name, s]) =>
      whoami(`betterstack/${name}`, async () => {
        const token = betterstackToken(name, process.env);
        const query = new URLSearchParams({ per_page: "1" });
        if (s.teams?.length === 1 && /^t[1-9]\d*$/.test(s.teams[0]!))
          query.set("team_id", s.teams[0]!);
        const page = await betterstackGet<BetterstackPage>(`${BETTERSTACK_API}?${query}`, token);
        const count = page.pagination?.total_count ?? page.data.length;
        return `authenticated (${count} incidents)`;
      }),
    ),
    ...Object.keys(sources?.rootly ?? {}).map((name) =>
      whoami(`rootly/${name}`, async () => {
        const key = rootlyKey(name, process.env);
        try {
          const me = await rootlyGet<{
            data?: { attributes?: { full_name?: string; email?: string } };
          }>("https://api.rootly.com/v1/users/me", key);
          const who = me.data?.attributes?.full_name || me.data?.attributes?.email;
          if (who) return who;
        } catch (e) {
          // Team/org API keys may not have a user identity on /v1/users/me; fall back to incidents.
          if (!(e instanceof Error) || !/HTTP (403|404)\b/.test(e.message)) throw e;
        }
        const page = await rootlyGet<RootlyPage>(`${ROOTLY_API}?page%5Bsize%5D=1`, key);
        return `authenticated (${page.data.length} recent incident sample)`;
      }),
    ),
    ...Object.entries(sources?.traffic ?? {}).map(([name, s]) =>
      whoami(`traffic/${name}`, async () => {
        const events = await trafficEvents(name, s, process.env);
        return `${events.length} events @ ${s.url}`;
      }),
    ),
  ]);
  if (usesGh) {
    const gh = run(["gh", "auth", "status"]);
    if (gh.code === 0) report("ok", "gh", "authenticated");
    else report("fail", "gh", gh.out.split("\n")[0] ?? `exit ${gh.code}`);
  }

  // Research: what its restricted agent gets on this host, so a server that needs signing in again
  // shows here rather than as briefs quietly missing.
  const research = cfg?.research;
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

  // Command sources: read-only executable and cwd checks (never execute user commands).
  for (const [name, s] of Object.entries(sources?.command ?? {})) {
    const label = `command/${name}`;
    const issues: string[] = [];
    if (s.cwd) {
      if (!existsSync(s.cwd)) issues.push(`cwd not found: ${s.cwd}`);
      else if (!statSync(s.cwd).isDirectory()) issues.push(`cwd is not a directory: ${s.cwd}`);
    }
    if (Array.isArray(s.command)) {
      const bin = s.command[0]!;
      const found = bin.includes("/")
        ? existsSync(resolve(s.cwd ?? root, bin))
        : Boolean(Bun.which(bin));
      if (!found) issues.push(`executable not found: ${bin}`);
    }
    if (issues.length) {
      report("fail", label, issues.join("; "));
    } else {
      const what = Array.isArray(s.command) ? s.command[0]! : "shell";
      report("ok", label, s.cwd ? `${what} · cwd ${s.cwd}` : what);
    }
  }

  // Mail: apple reads Mail.app locally; outlook needs a reachable DevTools endpoint with the tab open.
  for (const [name, s] of Object.entries(sources?.mail ?? {})) {
    const label = `mail/${name}`;
    if (s.client === "apple") {
      report("ok", label, "apple · reads Mail.app inboxes");
      continue;
    }
    try {
      const res = await fetch(`${s.cdp}/json/version`, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) report("ok", label, `outlook · DevTools at ${s.cdp}`);
      else report("warn", label, `outlook · ${s.cdp} HTTP ${res.status}`);
    } catch {
      report(
        "warn",
        label,
        `outlook · ${s.cdp} not reachable; start Chrome with --remote-debugging-port and open ${s.url}`,
      );
    }
  }

  // VIPs and configured Slack channels, checked against the Slack caches the last run synced
  const slackCache = (name: string) => join(root, ".state", "slack", name);
  const slackNames = Object.keys(sources?.slack ?? {});
  const vips = Object.keys(cfg?.vips ?? {});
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
  for (const name of slackNames) {
    const slack = sources!.slack[name]!;
    const checks: [string, string[]][] = [
      ["priority_channels", Object.keys(slack.priority_channels)],
      ["exclude_channels", slack.exclude_channels],
    ];
    if (checks.every(([, wanted]) => !wanted.length)) continue;
    const known = new Set(readChannels(slackCache(name)).map((c) => c.name.replace(/^#/, "")));
    for (const [field, wanted] of checks) {
      if (!wanted.length) continue;
      const label = `slack/${name} ${field}`;
      const unknown = wanted.filter((c) => !known.has(c));
      if (!known.size) report("warn", label, "not checked; no channel cache before the first run");
      else if (unknown.length) report("warn", label, `unknown: ${unknown.join(", ")}`);
      else report("ok", label, wanted.join(", "));
    }
  }

  // State
  const cursors = join(root, ".state", "cursors.json");
  if (existsSync(cursors))
    report("ok", "cursors", `last advanced ${ago(Date.now() - statSync(cursors).mtimeMs)}`);
  else report("warn", "cursors", "none yet; no run has handled messages");

  const pauseStatus = pauseCheck(root);
  report(pauseStatus.status, "pause", pauseStatus.detail);
  const relayStatus = relayCheck(root, cfg?.relay, process.env);
  report(relayStatus.status, "relay", relayStatus.detail);
  const egressStatus = egressCheck(cfg?.relay);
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

if (import.meta.main) await main();
