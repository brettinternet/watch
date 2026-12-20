import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heartbeatCheck, pauseCheck } from "../triage/doctor";
import { clearPause, cli, parseArgs, pausePath, readPause, writePause } from "./pause";

const dirs: string[] = [];
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-pause-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("writePause persists mode 0o600, readPause cleans up expired files unless read-only, and clearPause removes it", () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00.000Z");

  const written = writePause(root, {
    durationMs: 2 * 3_600_000,
    mode: "after_hours",
    reason: "deep work",
    now,
  });
  const path = pausePath(root);
  expect(existsSync(path)).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(written).toEqual({
    until: "2026-06-08T17:00:00.000Z",
    mode: "after_hours",
    reason: "deep work",
    setAt: "2026-06-08T15:00:00.000Z",
  });

  // Active before expiry
  expect(readPause(root, now + 3_600_000)).toEqual(written);

  // Read-only check on expired pause does not remove the file
  expect(readPause(root, now + 2 * 3_600_000, { cleanup: false })).toBeUndefined();
  expect(existsSync(path)).toBe(true);

  // Default read on expired pause removes the file automatically
  expect(readPause(root, now + 2 * 3_600_000)).toBeUndefined();
  expect(existsSync(path)).toBe(false);

  // Malformed file is cleaned up on default read
  mkdirSync(join(root, ".state"), { recursive: true });
  writeFileSync(path, "{bad json", { mode: 0o600 });
  expect(readPause(root, now)).toBeUndefined();
  expect(existsSync(path)).toBe(false);

  // clearPause returns true when removing an active file, false when absent
  writePause(root, { durationMs: 60_000, mode: "all", now });
  expect(clearPause(root)).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(clearPause(root)).toBe(false);
});

test("parseArgs and cli handle status, pause options, resume, and validation errors", () => {
  expect(parseArgs([])).toEqual({ kind: "status" });
  expect(parseArgs(["--status"])).toEqual({ kind: "status" });
  expect(parseArgs(["--resume"])).toEqual({ kind: "resume" });
  expect(parseArgs(["2h"])).toEqual({
    kind: "pause",
    durationMs: 7_200_000,
    mode: "after_hours",
  });
  expect(parseArgs(["1d", "--all", "--reason", "travel"])).toEqual({
    kind: "pause",
    durationMs: 86_400_000,
    mode: "all",
    reason: "travel",
  });
  expect(parseArgs(["--all", "--reason=focus time", "30m"])).toEqual({
    kind: "pause",
    durationMs: 1_800_000,
    mode: "all",
    reason: "focus time",
  });

  expect(parseArgs(["0h"]).kind).toBe("error");
  expect(parseArgs(["nope"]).kind).toBe("error");
  expect(parseArgs(["2h", "--reason"]).kind).toBe("error");
  expect(parseArgs(["--unknown"]).kind).toBe("error");

  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00.000Z");
  expect(cli(["2h", "--all", "--reason", "PTO"], root, now)).toBe(0);
  expect(readPause(root, now)?.mode).toBe("all");
  expect(cli([], root, now)).toBe(0);
  expect(cli(["--resume"], root, now)).toBe(0);
  expect(readPause(root, now)).toBeUndefined();
  expect(cli(["bad"], root, now)).toBe(2);
});

test("doctor checks report active pause as warn and heartbeat config without leaking secrets", () => {
  const root = makeRoot();
  const now = Date.parse("2026-06-08T15:00:00.000Z");

  expect(pauseCheck(root, now)).toEqual({ status: "ok", detail: "not paused" });
  writePause(root, { durationMs: 3_600_000, mode: "all", reason: "focus", now });
  const active = pauseCheck(root, now);
  expect(active.status).toBe("warn");
  expect(active.detail).toContain("all");
  expect(active.detail).toContain("2026-06-08T16:00:00.000Z");
  expect(active.detail).toContain("focus");

  const secretUrl = "https://hc-ping.com/super-secret-token-12345";
  const secretCmd = "curl -fsS https://cronitor.link/p/secret-cmd-token";

  const withUrl = heartbeatCheck({ WATCH_HEARTBEAT_URL: secretUrl }, false);
  expect(withUrl.status).toBe("ok");
  expect(withUrl.detail).not.toContain("super-secret-token");
  expect(withUrl.detail).toContain("WATCH_HEARTBEAT_URL");

  const withCmd = heartbeatCheck(
    { WATCH_HEARTBEAT_CMD: secretCmd, WATCH_HEARTBEAT_URL: secretUrl },
    true,
  );
  expect(withCmd.status).toBe("ok");
  expect(withCmd.detail).not.toContain("secret-cmd-token");
  expect(withCmd.detail).toContain("WATCH_HEARTBEAT_CMD");

  const withNoon = heartbeatCheck({}, true);
  expect(withNoon.status).toBe("ok");
  expect(withNoon.detail).toContain("noon-healthchecks");

  const missing = heartbeatCheck({}, false);
  expect(missing.status).toBe("warn");
});
