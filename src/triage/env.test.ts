import { expect, test } from "bun:test";
import { actionEnv } from "./actions";
import { directWebApiAllowed, serverEnv, webApi } from "../collectors/sources/slack";

const env = {
  PATH: "/bin",
  HOME: "/home/me",
  SLACK_ACME_XOXC_TOKEN: "xoxc-acme",
  SLACK_ACME_XOXD_TOKEN: "xoxd-acme",
  SLACK_ACME_USER_AGENT: "Slack/4",
  SLACK_ACME_CUSTOM_TLS: "true",
  SLACK_ACMEX_XOXC_TOKEN: "xoxc-acmex",
  SLACK_OTHER_XOXP_TOKEN: "xoxp-other",
  PUSHOVER_TOKEN: "pushover",
  NOON_EVENT_FILE: "/tmp/event",
};

test("a workspace's MCP server sees only that workspace's tokens", () => {
  const out = serverEnv("acme", env, "/cache");
  expect(out.SLACK_MCP_XOXC_TOKEN).toBe("xoxc-acme");
  expect(out.SLACK_MCP_XOXD_TOKEN).toBe("xoxd-acme");
  for (const secret of ["xoxc-acmex", "xoxp-other", "pushover"])
    expect(Object.values(out)).not.toContain(secret);
  expect(() => serverEnv("missing", env, "/cache")).toThrow("SLACK_MISSING_XOXC_TOKEN");
});

test("serverEnv stays read-only by default and enables mark_read only when requested", () => {
  const ro = serverEnv("acme", env, "/cache");
  expect(ro.SLACK_MCP_ENABLED_TOOLS).not.toContain("conversations_mark");
  expect(ro.SLACK_MCP_MARK_TOOL).toBeUndefined();

  const rw = serverEnv("acme", env, "/cache", { markRead: true });
  expect(rw.SLACK_MCP_ENABLED_TOOLS).toContain("conversations_mark");
  expect(rw.SLACK_MCP_MARK_TOOL).toBe("true");
});

test("xoxc/xoxd without the desktop client fingerprint is refused", () => {
  const { SLACK_ACME_USER_AGENT: _agent, ...noAgent } = env;
  const { SLACK_ACME_CUSTOM_TLS: _tls, ...noTls } = env;
  expect(() => serverEnv("acme", noAgent, "/cache")).toThrow("task setup:slack -- acme");
  expect(() => serverEnv("acme", noTls, "/cache")).toThrow("SLACK_ACME_CUSTOM_TLS=true");
  expect(serverEnv("other", env, "/cache").SLACK_MCP_XOXP_TOKEN).toBe("xoxp-other");
});

test("SLACK_<NAME>_DIRECT_WEB_API=false blocks non-custom-TLS webApi calls and is not forwarded to MCP", () => {
  expect(directWebApiAllowed("acme", env)).toBe(true);
  expect(directWebApiAllowed("other", env)).toBe(false);

  const strict = { ...env, SLACK_ACME_DIRECT_WEB_API: "false" };
  expect(directWebApiAllowed("acme", strict)).toBe(false);
  expect(directWebApiAllowed("acme", { ...env, SLACK_ACME_DIRECT_WEB_API: "FALSE" })).toBe(false);
  expect(() => webApi("acme", strict)).toThrow("SLACK_ACME_DIRECT_WEB_API=false");
  expect(serverEnv("acme", strict, "/cache").SLACK_MCP_DIRECT_WEB_API).toBeUndefined();
});

test("actions get no secrets or parent Noon context", () => {
  const item = { priority: "high" as const, category: "incident", reason: "Outage", signals: [] };
  expect(Object.keys(actionEnv(env, "investigate", item)).sort()).toEqual([
    "HOME",
    "PATH",
    "TRIAGE_ACTION",
    "TRIAGE_CATEGORY",
    "TRIAGE_KEY",
    "TRIAGE_PRIORITY",
  ]);
});
