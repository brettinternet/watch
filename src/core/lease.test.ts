import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./config";
import { relayCheck } from "../triage/doctor";
import { clearLease, cli, leasePath, parseLeaseArgs, readLease, writeLease } from "./lease";

const dirs: string[] = [];
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-lease-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("writeLease persists mode 0o600 v1 schema, readLease cleans up expired/malformed files unless read-only, and clearLease removes it", () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00.000Z");

  const written = writeLease(root, {
    ttlMs: 900_000,
    passthroughPriority: "emergency",
    consumer: "agent",
    now,
  });
  const path = leasePath(root);
  expect(existsSync(path)).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(written).toEqual({
    version: 1,
    consumer: "agent",
    renewed_at: "2026-06-08T15:00:00.000Z",
    expires_at: "2026-06-08T15:15:00.000Z",
    passthrough_priority: "emergency",
  });

  // Active before expiry
  expect(readLease(root, now + 60_000)).toEqual(written);

  // Read-only check on expired lease does not delete the file
  expect(readLease(root, now + 900_000, { cleanup: false })).toBeUndefined();
  expect(existsSync(path)).toBe(true);

  // Default read on expired lease cleans up automatically
  expect(readLease(root, now + 900_000)).toBeUndefined();
  expect(existsSync(path)).toBe(false);

  // Malformed file is cleaned up on default read
  mkdirSync(join(root, ".state"), { recursive: true });
  writeFileSync(path, "{bad json", { mode: 0o600 });
  expect(readLease(root, now)).toBeUndefined();
  expect(existsSync(path)).toBe(false);

  // clearLease returns true when removing an active file, false when absent
  writeLease(root, { ttlMs: 60_000, now });
  expect(clearLease(root)).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(clearLease(root)).toBe(false);
});

test("parseLeaseArgs and cli support renew (--ttl, --passthrough, --consumer), status, clear, and validation errors", () => {
  expect(parseLeaseArgs([])).toEqual({ kind: "status" });
  expect(parseLeaseArgs(["status"])).toEqual({ kind: "status" });
  expect(parseLeaseArgs(["clear"])).toEqual({ kind: "clear" });
  expect(
    parseLeaseArgs([
      "renew",
      "--ttl",
      "900s",
      "--passthrough",
      "emergency",
      "--consumer",
      "personal-agent",
    ]),
  ).toEqual({
    kind: "renew",
    ttlMs: 900_000,
    passthroughPriority: "emergency",
    consumer: "personal-agent",
  });
  expect(parseLeaseArgs(["renew", "--ttl=15m"])).toEqual({
    kind: "renew",
    ttlMs: 900_000,
    passthroughPriority: "emergency",
    consumer: "agent",
  });
  expect(parseLeaseArgs(["renew", "--ttl", "1h", "--passthrough=high"])).toEqual({
    kind: "renew",
    ttlMs: 3_600_000,
    passthroughPriority: "high",
    consumer: "agent",
  });

  expect(parseLeaseArgs(["renew"]).kind).toBe("error");
  expect(parseLeaseArgs(["renew", "--ttl", "0s"]).kind).toBe("error");
  expect(parseLeaseArgs(["renew", "--ttl", "15m", "--passthrough", "bogus"]).kind).toBe("error");
  expect(parseLeaseArgs(["unknown"]).kind).toBe("error");

  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00.000Z");
  expect(
    cli(["renew", "--ttl", "900s", "--passthrough", "high", "--consumer", "hub"], root, now),
  ).toBe(0);
  expect(readLease(root, now)).toEqual({
    version: 1,
    consumer: "hub",
    renewed_at: "2026-06-08T15:00:00.000Z",
    expires_at: "2026-06-08T15:15:00.000Z",
    passthrough_priority: "high",
  });
  expect(cli(["status"], root, now)).toBe(0);
  expect(cli(["clear"], root, now)).toBe(0);
  expect(readLease(root, now)).toBeUndefined();
  expect(cli(["renew", "--ttl", "bad"], root, now)).toBe(2);
});

test("doctor relayCheck reports standalone, active lease, and push config with secrets redacted", () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00.000Z");

  // Standalone
  expect(relayCheck(root, undefined, {}, now)).toEqual({
    status: "ok",
    detail: "standalone (no relay config, no active lease)",
  });

  // Active lease only
  writeLease(root, { ttlMs: 900_000, passthroughPriority: "emergency", consumer: "agent", now });
  const leaseOnly = relayCheck(root, undefined, {}, now);
  expect(leaseOnly.status).toBe("ok");
  expect(leaseOnly.detail).toContain("lease (agent)");
  expect(leaseOnly.detail).toContain("passthrough >= emergency");

  // Push config with secret token set -> redacted, never leaks secret or query params
  const secretToken = "super-secret-relay-bearer-99999";
  const cfg = Config.parse({
    version: 1,
    llm: {},
    categories: { fyi: "fyi" },
    notify: {},
    relay: {
      enabled: true,
      url: "http://192.0.2.10:8765/v1/watch/snapshot?leak=nope",
      token_env: "MY_RELAY_SECRET",
    },
  });
  const withToken = relayCheck(root, cfg.relay, { MY_RELAY_SECRET: secretToken }, now);
  expect(withToken.status).toBe("ok");
  expect(withToken.detail).toContain("http://192.0.2.10:8765/v1/watch/snapshot");
  expect(withToken.detail).toContain("MY_RELAY_SECRET set (redacted)");
  expect(withToken.detail).not.toContain(secretToken);
  expect(withToken.detail).not.toContain("leak=nope");

  // Push config with missing token -> warn (fails open)
  const missingToken = relayCheck(root, cfg.relay, {}, now);
  expect(missingToken.status).toBe("warn");
  expect(missingToken.detail).toContain("MY_RELAY_SECRET not set");
});
