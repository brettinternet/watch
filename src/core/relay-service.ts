/**
 * Cross-platform relay daemon service management and health-check helpers:
 * - macOS (`darwin`): LaunchAgent (`com.local.watch.relay`) via argv-only `launchctl`
 * - Linux (`linux`): systemd user unit (`watch-relay.service`) via argv-only `systemctl --user`
 * Lives in `src/core/` so both `scripts/relay-service.ts` and `src/triage/doctor.ts`
 * can share it without violating module import boundaries.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "./config";

export const RELAY_LAUNCHD_LABEL = "com.local.watch.relay";
export const RELAY_SYSTEMD_UNIT = "watch-relay.service";

export type ServiceCommandResult = { exitCode: number; stdout: string; stderr: string };
export type ServiceCommandRunner = (argv: string[]) => ServiceCommandResult;

export type RelayDaemonHealth = {
  pid: number;
  host: string;
  started_at: string;
  last_heartbeat_at: string;
  services: {
    herdr_forward: boolean;
    presence: boolean;
  };
};

export type RelayServiceStatus = {
  platform: NodeJS.Platform;
  manager: "launchd" | "systemd" | "unsupported";
  unitPath: string;
  installed: boolean;
  loaded: boolean;
  running: boolean;
  pid: number | null;
  health?: RelayDaemonHealth;
};

export const relayDaemonHealthPath = (root: string): string =>
  join(root, ".state", "relay-daemon.json");

export function writeRelayDaemonHealth(root: string, health: RelayDaemonHealth): void {
  const path = relayDaemonHealthPath(root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(health, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readRelayDaemonHealth(root: string): RelayDaemonHealth | undefined {
  const path = relayDaemonHealthPath(root);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RelayDaemonHealth>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.host === "string" &&
      typeof parsed.started_at === "string" &&
      typeof parsed.last_heartbeat_at === "string" &&
      parsed.services &&
      typeof parsed.services.herdr_forward === "boolean" &&
      typeof parsed.services.presence === "boolean"
    ) {
      return parsed as RelayDaemonHealth;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function clearRelayDaemonHealth(root: string): void {
  const path = relayDaemonHealthPath(root);
  if (existsSync(path)) {
    try {
      unlinkSync(path);
    } catch {
      // ignore cleanup error
    }
  }
}

export const defaultServiceRunner: ServiceCommandRunner = (argv) => {
  const res = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: res.exitCode ?? 1,
    stdout: res.stdout.toString(),
    stderr: res.stderr.toString(),
  };
};

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function systemdQuote(arg: string): string {
  if (/^[A-Za-z0-9._/:=-]+$/.test(arg)) return arg;
  return `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function relayDaemonProgramArgs(opts: {
  root: string;
  bunBin: string;
  varlockBin?: string | null;
  hasEnvLocal?: boolean;
}): string[] {
  const daemonEntry = join(opts.root, "src", "host-tools", "relay-daemon.ts");
  if (opts.hasEnvLocal && opts.varlockBin) {
    return [
      opts.varlockBin,
      "run",
      "--no-redact-stdout",
      "--filter",
      "AGENT_INBOX_TOKEN,WATCH_RELAY_TOKEN",
      "-p",
      join(opts.root, ".env.schema"),
      "-p",
      join(opts.root, ".env.local"),
      "--",
      opts.bunBin,
      daemonEntry,
      opts.root,
    ];
  }
  return [opts.bunBin, daemonEntry, opts.root];
}

export function renderLaunchAgentPlist(opts: {
  root: string;
  bunBin: string;
  varlockBin?: string | null;
  hasEnvLocal?: boolean;
  label?: string;
}): string {
  const label = opts.label ?? RELAY_LAUNCHD_LABEL;
  const argv = relayDaemonProgramArgs(opts);
  const stdoutLog = join(opts.root, ".state", "relay-daemon.out.log");
  const stderrLog = join(opts.root, ".state", "relay-daemon.err.log");
  const argsXml = argv.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argsXml,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(opts.root)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(stdoutLog)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(stderrLog)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderSystemdUserUnit(opts: {
  root: string;
  bunBin: string;
  varlockBin?: string | null;
  hasEnvLocal?: boolean;
}): string {
  const argv = relayDaemonProgramArgs(opts);
  const execStart = argv.map(systemdQuote).join(" ");
  return [
    "[Unit]",
    "Description=Watch Host Relay Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${opts.root}`,
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function serviceUnitPath(platform: NodeJS.Platform, home = homedir()): string {
  if (platform === "darwin") {
    return join(home, "Library", "LaunchAgents", `${RELAY_LAUNCHD_LABEL}.plist`);
  }
  return join(home, ".config", "systemd", "user", RELAY_SYSTEMD_UNIT);
}

export function parseLaunchctlPrint(res: ServiceCommandResult): {
  loaded: boolean;
  running: boolean;
  pid: number | null;
} {
  const loaded = res.exitCode === 0;
  const running = loaded && /state = running/.test(res.stdout);
  const pidMatch = /pid = (\d+)/.exec(res.stdout);
  return { loaded, running, pid: pidMatch ? Number(pidMatch[1]) : null };
}

export function parseSystemdShow(res: ServiceCommandResult): {
  loaded: boolean;
  running: boolean;
  pid: number | null;
} {
  if (res.exitCode !== 0) return { loaded: false, running: false, pid: null };
  const props: Record<string, string> = {};
  for (const line of res.stdout.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const loaded = props.LoadState === "loaded";
  const running = props.ActiveState === "active";
  const mainPid = Number(props.MainPID ?? 0);
  return { loaded, running, pid: mainPid > 0 ? mainPid : null };
}

export type ServiceManageOptions = {
  root: string;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  bunBin?: string;
  varlockBin?: string | null;
  runner?: ServiceCommandRunner;
};

function currentUid(override?: number): number {
  if (override !== undefined) return override;
  return typeof process.getuid === "function" ? process.getuid() : 501;
}

export function installRelayService(opts: ServiceManageOptions): {
  unitPath: string;
  manager: "launchd" | "systemd";
} {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const runner = opts.runner ?? defaultServiceRunner;
  const bunBin = opts.bunBin ?? Bun.which("bun") ?? process.execPath;
  const varlockBin =
    opts.varlockBin !== undefined ? opts.varlockBin : (Bun.which("varlock") ?? null);
  const hasEnvLocal = existsSync(join(opts.root, ".env.local"));
  const unitPath = serviceUnitPath(platform, home);

  mkdirSync(dirname(unitPath), { recursive: true });
  mkdirSync(join(opts.root, ".state"), { recursive: true, mode: 0o700 });

  if (platform === "darwin") {
    const domain = `gui/${currentUid(opts.uid)}`;
    const target = `${domain}/${RELAY_LAUNCHD_LABEL}`;
    const plist = renderLaunchAgentPlist({ root: opts.root, bunBin, varlockBin, hasEnvLocal });
    writeFileSync(unitPath, plist, { mode: 0o644 });
    runner(["launchctl", "bootout", target]);
    const boot = runner(["launchctl", "bootstrap", domain, unitPath]);
    if (boot.exitCode !== 0) {
      throw new Error(
        `launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.exitCode}`}`,
      );
    }
    const kick = runner(["launchctl", "kickstart", "-k", target]);
    if (kick.exitCode !== 0) {
      throw new Error(
        `launchctl kickstart failed: ${kick.stderr.trim() || `exit ${kick.exitCode}`}`,
      );
    }
    return { unitPath, manager: "launchd" };
  }

  if (platform === "linux") {
    const unit = renderSystemdUserUnit({ root: opts.root, bunBin, varlockBin, hasEnvLocal });
    writeFileSync(unitPath, unit, { mode: 0o644 });
    const reload = runner(["systemctl", "--user", "daemon-reload"]);
    if (reload.exitCode !== 0) {
      throw new Error(
        `systemctl daemon-reload failed: ${reload.stderr.trim() || `exit ${reload.exitCode}`}`,
      );
    }
    const enable = runner(["systemctl", "--user", "enable", "--now", RELAY_SYSTEMD_UNIT]);
    if (enable.exitCode !== 0) {
      throw new Error(
        `systemctl enable --now failed: ${enable.stderr.trim() || `exit ${enable.exitCode}`}`,
      );
    }
    const restart = runner(["systemctl", "--user", "restart", RELAY_SYSTEMD_UNIT]);
    if (restart.exitCode !== 0) {
      throw new Error(
        `systemctl restart failed: ${restart.stderr.trim() || `exit ${restart.exitCode}`}`,
      );
    }
    return { unitPath, manager: "systemd" };
  }

  throw new Error(`Relay daemon installation is unsupported on platform "${platform}"`);
}

export function restartRelayService(opts: ServiceManageOptions): void {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const runner = opts.runner ?? defaultServiceRunner;
  const unitPath = serviceUnitPath(platform, home);

  if (platform === "darwin") {
    const domain = `gui/${currentUid(opts.uid)}`;
    const target = `${domain}/${RELAY_LAUNCHD_LABEL}`;
    const status = parseLaunchctlPrint(runner(["launchctl", "print", target]));
    if (!status.loaded && existsSync(unitPath)) {
      const boot = runner(["launchctl", "bootstrap", domain, unitPath]);
      if (boot.exitCode !== 0) {
        throw new Error(
          `launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.exitCode}`}`,
        );
      }
    }
    const kick = runner(["launchctl", "kickstart", "-k", target]);
    if (kick.exitCode !== 0) {
      throw new Error(
        `launchctl kickstart failed: ${kick.stderr.trim() || `exit ${kick.exitCode}`}`,
      );
    }
    return;
  }

  if (platform === "linux") {
    const res = runner(["systemctl", "--user", "restart", RELAY_SYSTEMD_UNIT]);
    if (res.exitCode !== 0) {
      throw new Error(`systemctl restart failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }
    return;
  }

  throw new Error(`Relay daemon restart is unsupported on platform "${platform}"`);
}

export function uninstallRelayService(opts: ServiceManageOptions): void {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const runner = opts.runner ?? defaultServiceRunner;
  const unitPath = serviceUnitPath(platform, home);

  if (platform === "darwin") {
    const target = `gui/${currentUid(opts.uid)}/${RELAY_LAUNCHD_LABEL}`;
    runner(["launchctl", "bootout", target]);
    if (existsSync(unitPath)) unlinkSync(unitPath);
    return;
  }

  if (platform === "linux") {
    runner(["systemctl", "--user", "disable", "--now", RELAY_SYSTEMD_UNIT]);
    if (existsSync(unitPath)) unlinkSync(unitPath);
    runner(["systemctl", "--user", "daemon-reload"]);
    return;
  }

  throw new Error(`Relay daemon uninstall is unsupported on platform "${platform}"`);
}

export function probeRelayServiceStatus(opts: ServiceManageOptions): RelayServiceStatus {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const runner = opts.runner ?? defaultServiceRunner;
  const unitPath = serviceUnitPath(platform, home);
  const installed = existsSync(unitPath);
  const health = readRelayDaemonHealth(opts.root);

  if (platform === "darwin") {
    const target = `gui/${currentUid(opts.uid)}/${RELAY_LAUNCHD_LABEL}`;
    const parsed = parseLaunchctlPrint(runner(["launchctl", "print", target]));
    return {
      platform,
      manager: "launchd",
      unitPath,
      installed,
      ...parsed,
      ...(health ? { health } : {}),
    };
  }

  if (platform === "linux") {
    const parsed = parseSystemdShow(
      runner([
        "systemctl",
        "--user",
        "show",
        RELAY_SYSTEMD_UNIT,
        "--property=LoadState,ActiveState,MainPID",
        "--no-pager",
      ]),
    );
    return {
      platform,
      manager: "systemd",
      unitPath,
      installed,
      ...parsed,
      ...(health ? { health } : {}),
    };
  }

  return {
    platform,
    manager: "unsupported",
    unitPath,
    installed: false,
    loaded: false,
    running: false,
    pid: null,
    ...(health ? { health } : {}),
  };
}

/** Health check for `task doctor` verifying LaunchAgent / systemd relay daemon status. */
export function relayDaemonCheck(
  root: string,
  hostTools: Config["host_tools"],
  opts: {
    platform?: NodeJS.Platform;
    home?: string;
    uid?: number;
    runner?: ServiceCommandRunner;
  } = {},
): { status: "ok" | "warn"; detail: string } {
  const herdr = hostTools.herdr as { forward?: { enabled?: boolean } } | undefined;
  const presence = hostTools.presence as { enabled?: boolean } | undefined;
  const wantDaemon = Boolean(herdr?.forward?.enabled || presence?.enabled);
  const st = probeRelayServiceStatus({ root, ...opts });

  if (!wantDaemon && !st.installed && !st.running) {
    return { status: "ok", detail: "not configured (opt-in)" };
  }

  if (st.manager === "unsupported") {
    return { status: "warn", detail: `unsupported platform (${st.platform})` };
  }

  if (st.running) {
    const pidPart = st.pid ? `pid ${st.pid}` : "running";
    const services: string[] = [];
    if (st.health?.services.herdr_forward) services.push("herdr-forward");
    if (st.health?.services.presence) services.push("presence");
    const svcPart = services.length ? ` · ${services.join(", ")}` : "";
    return { status: "ok", detail: `${st.manager} ${pidPart}${svcPart}` };
  }

  if (st.installed) {
    return {
      status: "warn",
      detail: `${st.manager} installed (${st.unitPath}) but not running; run task relay:restart`,
    };
  }

  return {
    status: "warn",
    detail: `relay daemon services enabled in config but ${st.manager} unit not installed; run task relay:install`,
  };
}
