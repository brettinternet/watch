import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Builds a workspace-isolated `slack-mcp-server` environment containing only `SLACK_<NAME>_*`
 * credentials and safe base variables.
 */
export function serverEnv(
  name: string,
  env: Record<string, string | undefined>,
  cacheDir: string,
  { markRead = false, saved = false }: { markRead?: boolean; saved?: boolean } = {},
): Record<string, string> {
  const prefix = `SLACK_${name.toUpperCase()}_`;
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR"]) if (env[key]) out[key] = env[key];
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(prefix) && value && key !== `${prefix}DIRECT_WEB_API`)
      out[`SLACK_MCP_${key.slice(prefix.length)}`] = value;
  }
  const browser = out.SLACK_MCP_XOXC_TOKEN && out.SLACK_MCP_XOXD_TOKEN;
  if (!browser && !out.SLACK_MCP_XOXP_TOKEN) {
    throw new Error(
      `set ${prefix}XOXC_TOKEN and ${prefix}XOXD_TOKEN (or ${prefix}XOXP_TOKEN) in .env.local`,
    );
  }
  // Enterprise Grid can revoke a desktop session used with a different HTTP/TLS fingerprint.
  if (browser && (!out.SLACK_MCP_USER_AGENT || out.SLACK_MCP_CUSTOM_TLS !== "true")) {
    throw new Error(
      `${prefix}USER_AGENT and ${prefix}CUSTOM_TLS=true are required; re-run \`task setup:slack -- ${name}\` before using the xoxc/xoxd tokens`,
    );
  }
  const tools = [
    "conversations_unreads",
    "conversations_replies",
    "conversations_history",
    "conversations_search_messages",
    "usergroups_me",
    ...(markRead ? ["conversations_mark"] : []),
    ...(saved ? ["saved_list"] : []),
  ].join(",");
  return {
    ...out,
    // usergroups_me can also join and leave groups, but only this code calls it, with action list.
    SLACK_MCP_ENABLED_TOOLS: tools,
    ...(markRead ? { SLACK_MCP_MARK_TOOL: "true" } : {}),
    SLACK_MCP_USERS_CACHE: join(cacheDir, "users_cache.json"),
    SLACK_MCP_CHANNELS_CACHE: join(cacheDir, "channels_cache_v2.json"),
    SLACK_MCP_LOG_LEVEL: out.SLACK_MCP_LOG_LEVEL ?? "warn",
  };
}

export function agentCacheDir(stateDir: string, name: string): string {
  const triageCache = join(stateDir, "slack", name);
  const cacheDir = join(triageCache, "mcp");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  for (const f of ["users_cache.json", "channels_cache_v2.json"])
    if (!existsSync(join(cacheDir, f)) && existsSync(join(triageCache, f)))
      copyFileSync(join(triageCache, f), join(cacheDir, f));
  return cacheDir;
}
