#!/usr/bin/env bun
/**
 * Unified per-host relay daemon (`task relay:daemon`, managed by LaunchAgent/systemd via
 * `task relay:install`). Runs enabled background host-tools services (Herdr forwarder and
 * desk presence heartbeat) sharing one mode-0600 SQLite WAL spool and writing mode-0600
 * `.state/relay-daemon.json` health metadata for `task doctor`.
 */
import { join, resolve } from "node:path";
import { type Config, loadConfig } from "../core/config";
import { relayHost } from "../core/relay";
import { clearRelayDaemonHealth, writeRelayDaemonHealth } from "../core/relay-service";
import { openSpool } from "../core/spool";
import { createHerdrForwarder, type HerdrForwarderHandle } from "./herdr";
import { createPresenceReporter, type PresenceReporterHandle } from "./presence";

export type RelayDaemonHandle = {
  start(): Promise<void>;
  stop(): void;
};

export function createRelayDaemon(opts: {
  root: string;
  cfg?: Config;
  env?: Record<string, string | undefined>;
  now?: () => number;
}): RelayDaemonHandle {
  const cfg = opts.cfg ?? loadConfig(opts.root);
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const stateDir = join(opts.root, ".state");
  const host = relayHost(cfg.relay);
  const spool = openSpool(join(stateDir, "spool.sqlite"), {
    ...(cfg.relay?.spool_max_events !== undefined ? { maxEvents: cfg.relay.spool_max_events } : {}),
  });

  const herdrEnabled = Boolean(cfg.relay?.herdr?.forward?.enabled);
  const presenceEnabled = Boolean(cfg.relay?.presence?.enabled);

  let herdrForwarder: HerdrForwarderHandle | null = null;
  let presenceReporter: PresenceReporterHandle | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const startedAt = new Date(now()).toISOString();

  const touchHealth = () => {
    writeRelayDaemonHealth(opts.root, {
      pid: process.pid,
      host,
      started_at: startedAt,
      last_heartbeat_at: new Date(now()).toISOString(),
      services: {
        herdr_forward: herdrEnabled,
        presence: presenceEnabled,
      },
    });
  };

  return {
    async start() {
      if (herdrEnabled) {
        herdrForwarder = createHerdrForwarder({
          cfg,
          stateDir,
          env,
          spool,
          useSpool: true,
        });
        await herdrForwarder.start();
      }
      if (presenceEnabled) {
        presenceReporter = createPresenceReporter({
          cfg,
          stateDir,
          env,
          spool,
        });
        await presenceReporter.start();
      }
      touchHealth();
      heartbeatTimer = setInterval(touchHealth, 30_000);
      heartbeatTimer.unref?.();
    },
    stop() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      herdrForwarder?.stop();
      presenceReporter?.stop();
      spool.close();
      clearRelayDaemonHealth(opts.root);
    },
  };
}

if (import.meta.main) {
  const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
  const daemon = createRelayDaemon({ root });
  const shutdown = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await daemon.start();
  await new Promise(() => {});
}
