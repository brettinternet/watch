#!/usr/bin/env bun
/**
 * CLI wrapper for LaunchAgent (macOS) / systemd user service (Linux) management
 * of the host relay daemon (`task relay:install`, `relay:restart`, `relay:status`, `relay:uninstall`).
 */
import { resolve } from "node:path";
import {
  installRelayService,
  probeRelayServiceStatus,
  restartRelayService,
  uninstallRelayService,
} from "../src/core/relay-service";

const [action, rawRoot] = process.argv.slice(2);
const root = rawRoot ? resolve(rawRoot) : process.cwd();

try {
  switch (action) {
    case "install": {
      const { unitPath, manager, legacyHerdrForwarders } = installRelayService({ root });
      console.log(`Installed and started relay daemon (${manager}): ${unitPath}`);
      if (legacyHerdrForwarders.length > 0) {
        console.warn(
          "Warning: detected legacy standalone Herdr forwarder service(s) alongside the relay daemon:",
        );
        for (const svc of legacyHerdrForwarders) {
          const state = svc.running ? "running" : svc.loaded ? "loaded" : "installed";
          console.warn(`  - ${svc.id} (${svc.unitPath}, ${state})`);
          console.warn(`    Disable it with: ${svc.disableCommand}`);
        }
      }
      break;
    }
    case "restart": {
      restartRelayService({ root });
      console.log("Restarted relay daemon.");
      break;
    }
    case "status": {
      const status = probeRelayServiceStatus({ root });
      console.log(JSON.stringify(status, null, 2));
      process.exit(status.running ? 0 : 1);
    }
    case "uninstall": {
      uninstallRelayService({ root });
      console.log("Uninstalled relay daemon.");
      break;
    }
    default: {
      console.error(
        "Usage: bun scripts/relay-service.ts <install|restart|status|uninstall> [root]",
      );
      process.exit(2);
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
