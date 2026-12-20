import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../core/config";
import {
  installRelayService,
  RELAY_LAUNCHD_LABEL,
  RELAY_SYSTEMD_UNIT,
  relayDaemonCheck,
  relayDaemonHealthPath,
  renderLaunchAgentPlist,
  renderSystemdUserUnit,
  restartRelayService,
  type ServiceCommandRunner,
  uninstallRelayService,
  writeRelayDaemonHealth,
} from "./relay-service";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

test("renderLaunchAgentPlist and renderSystemdUserUnit include daemon entrypoint and varlock filter when .env.local exists", () => {
  const plist = renderLaunchAgentPlist({
    root: "/srv/watch",
    bunBin: "/usr/local/bin/bun",
    varlockBin: "/usr/local/bin/varlock",
    hasEnvLocal: true,
  });
  expect(plist).toContain(RELAY_LAUNCHD_LABEL);
  expect(plist).toContain("/usr/local/bin/varlock");
  expect(plist).toContain("AGENT_INBOX_TOKEN,WATCH_RELAY_TOKEN");
  expect(plist).toContain("/srv/watch/src/host-tools/relay-daemon.ts");
  expect(plist).toContain("<key>KeepAlive</key>");

  const unit = renderSystemdUserUnit({
    root: "/srv/watch",
    bunBin: "/usr/local/bin/bun",
    hasEnvLocal: false,
  });
  expect(unit).toContain("WorkingDirectory=/srv/watch");
  expect(unit).toContain(
    "ExecStart=/usr/local/bin/bun /srv/watch/src/host-tools/relay-daemon.ts /srv/watch",
  );
  expect(unit).toContain("Restart=on-failure");
});

test("install, restart, uninstall, and doctor health-check work argv-only on macOS launchd and Linux systemd", () => {
  const root = mkdtempSync(join(tmpdir(), "watch-svc-root-"));
  const home = mkdtempSync(join(tmpdir(), "watch-svc-home-"));
  cleanup.push(root, home);
  writeFileSync(join(root, ".env.local"), "");

  // macOS LaunchAgent lifecycle
  const macCalls: string[][] = [];
  const macRunner: ServiceCommandRunner = (argv) => {
    macCalls.push(argv);
    if (argv[1] === "print") {
      return { exitCode: 0, stdout: "state = running\npid = 4242\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const macInstalled = installRelayService({
    root,
    home,
    platform: "darwin",
    uid: 501,
    bunBin: "/usr/local/bin/bun",
    varlockBin: "/usr/local/bin/varlock",
    runner: macRunner,
  });
  expect(macInstalled.manager).toBe("launchd");
  expect(existsSync(macInstalled.unitPath)).toBe(true);
  expect(readFileSync(macInstalled.unitPath, "utf8")).toContain(RELAY_LAUNCHD_LABEL);
  expect(macCalls.map((c) => c.slice(0, 2))).toEqual([
    ["launchctl", "bootout"],
    ["launchctl", "bootstrap"],
    ["launchctl", "kickstart"],
  ]);

  restartRelayService({ root, home, platform: "darwin", uid: 501, runner: macRunner });
  expect(macCalls.at(-1)).toEqual([
    "launchctl",
    "kickstart",
    "-k",
    `gui/501/${RELAY_LAUNCHD_LABEL}`,
  ]);

  writeRelayDaemonHealth(root, {
    pid: 4242,
    host: "work-mac",
    started_at: "2026-06-08T15:00:00.000Z",
    last_heartbeat_at: "2026-06-08T15:01:00.000Z",
    services: { herdr_forward: true, presence: true },
  });
  expect(statSync(relayDaemonHealthPath(root)).mode & 0o777).toBe(0o600);

  const cfg = Config.parse({
    version: 1,
    llm: { agent: "claude" },
    categories: { ops: "Ops" },
    notify: {},
    sources: {},
    relay: {
      inbox_url: "https://agent.example.test",
      presence: { enabled: true },
    },
  });

  const okDoctor = relayDaemonCheck(root, cfg.relay, {
    platform: "darwin",
    home,
    uid: 501,
    runner: macRunner,
  });
  expect(okDoctor.status).toBe("ok");
  expect(okDoctor.detail).toContain("launchd pid 4242");
  expect(okDoctor.detail).toContain("herdr-forward, presence");

  // Installed but stopped warns in task doctor.
  const stoppedDoctor = relayDaemonCheck(root, cfg.relay, {
    platform: "darwin",
    home,
    uid: 501,
    runner: () => ({ exitCode: 113, stdout: "", stderr: "Could not find service" }),
  });
  expect(stoppedDoctor.status).toBe("warn");
  expect(stoppedDoctor.detail).toContain("task relay:restart");

  uninstallRelayService({ root, home, platform: "darwin", uid: 501, runner: macRunner });
  expect(existsSync(macInstalled.unitPath)).toBe(false);

  // Enabled in config but not installed warns in task doctor.
  const missingDoctor = relayDaemonCheck(root, cfg.relay, {
    platform: "darwin",
    home,
    uid: 501,
    runner: () => ({ exitCode: 113, stdout: "", stderr: "" }),
  });
  expect(missingDoctor.status).toBe("warn");
  expect(missingDoctor.detail).toContain("task relay:install");

  // Linux systemd user service lifecycle
  const linuxCalls: string[][] = [];
  const linuxRunner: ServiceCommandRunner = (argv) => {
    linuxCalls.push(argv);
    if (argv.includes("show")) {
      return {
        exitCode: 0,
        stdout: "LoadState=loaded\nActiveState=active\nMainPID=7777\n",
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const linuxInstalled = installRelayService({
    root,
    home,
    platform: "linux",
    bunBin: "/usr/bin/bun",
    varlockBin: null,
    runner: linuxRunner,
  });
  expect(linuxInstalled.manager).toBe("systemd");
  expect(existsSync(linuxInstalled.unitPath)).toBe(true);
  expect(linuxCalls).toEqual([
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", RELAY_SYSTEMD_UNIT],
    ["systemctl", "--user", "restart", RELAY_SYSTEMD_UNIT],
  ]);

  const linuxDoctor = relayDaemonCheck(root, cfg.relay, {
    platform: "linux",
    home,
    runner: linuxRunner,
  });
  expect(linuxDoctor.status).toBe("ok");
  expect(linuxDoctor.detail).toContain("systemd pid 7777");
});
