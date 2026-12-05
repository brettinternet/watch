import { expect, test } from "bun:test";
import { unsafeTool } from "./config";

test("research allows only named read tools from listed servers", () => {
  const servers = ["linear", "notion", "sentry"];
  for (const tool of [
    "mcp__linear__get_issue",
    "mcp__linear__list_comments",
    "mcp__notion__fetch",
    "mcp__notion__search",
    "mcp__sentry__get_pull_request_status",
  ])
    expect(unsafeTool(tool, servers)).toBeUndefined();
  for (const tool of [
    "mcp__linear__create_comment",
    "mcp__linear__update_issue",
    "mcp__notion__updatePage", // camel case
    "mcp__sentry__resolve-issue", // kebab case
    "mcp__linear__*",
    "mcp__linear", // a whole server
    "mcp__github__get_issue", // server not listed
    "Bash",
  ])
    expect(unsafeTool(tool, servers)).toBeString();
});
