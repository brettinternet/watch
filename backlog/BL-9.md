---
id: BL-9
title: Reuse the open Slack MCP server for built-in mark_read instead of spawning a second instance
status: done
type: refactor
priority: high
labels: [perf, slack]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T17:48:33Z
---

### Problem

`triage.yaml` ships the built-in `clear` action (`do: [mark_read, dismiss]` on `fyi`/`noise` up to `low`), enabled by default on every clone. Currently in `src/main.ts`:
1. Line 440 calls `await closeSlack(servers)` right after `recheck`.
2. Line 539 calls `runBuiltins(...)`, which in `src/builtins.ts:84-99` spawns a **brand-new `slack-mcp-server` process** per workspace, re-authenticates with Slack, calls `conversations_unreads` a second time (`lastRead`), and then calls `conversations_mark`.

That adds an extra process boot, Slack re-authentication, and unread scan on almost every 15-minute run that sees any channel chatter.

### Implementation Guidance

- The internal `slack-mcp-server` spawned by `openServer()` in `src/sources/slack.ts` is ONLY called by trusted TypeScript code — the triage LLM is completely tool-less and never sees it (and `research` runs with its own `--strict-mcp-config`).
- Enable `conversations_mark` + `SLACK_MCP_MARK_TOOL: "true"` on `openServer()` only when any configured built-in action includes `mark_read` (or unconditionally on the internal triage client while keeping `src/slack-mcp.ts` read-only by default!).
- Move `runBuiltins` before `closeSlack(servers)` (still keeping `closeSlack(servers)` strictly BEFORE `runAction` so long-lived external action agents don't hold Slack sessions open).
- Pass the open `servers` map into `runBuiltins` and call `lastRead` + `conversations_mark` on the existing client (preserving the fresh `lastRead` check right before marking so we never move the read marker backward if the user read the channel during triage!).
- Double-check `src/slack-mcp.ts` and `src/slack-reply.ts` remain unaffected so interactive agent sessions stay read-only by default.

### Verification

- Update/extend `src/builtins.test.ts`.
- Run `task test`, `task typecheck`, and `task triage -- --dry-run`.

## Acceptance criteria

- [x] Built-in `mark_read` uses the already-open per-workspace `SlackServer` from collection instead of spawning a second `slack-mcp-server` process
  Evidence: src/builtins.ts reuses ctx.servers.get(source).callText via SlackServer opened with markRead enabled only when configured actions include mark_read; commit 9216e13
- [x] Slack sessions are still closed before external command actions (`runAction`) run
  Evidence: src/main.ts calls await closeSlack(servers) immediately after runBuiltins and before runAction (and after if (triaged) / in finally)
- [x] Marking read still respects every safety check in `readUpTo` and `lastRead` (never moves a channel's read marker backward, never marks truncated/excluded/`mentions_only` channels)
  Evidence: src/builtins.test.ts verifies readUpTo, lastRead forward-only check, excluded channels, max_messages_per_channel truncation, and mentions_only skipping
- [x] `task test`, `task typecheck`, and `src/builtins.test.ts` pass
  Evidence: task typecheck, task test (73 pass), bun test src/builtins.test.ts (4 pass), task check:staged, and task triage -- --dry-run (exit 78 NOOP) all passed

## Summary

Merged commit 9216e13 into main. Reused open SlackServer (with callText and opt-in markRead on openServer/serverEnv) for built-in mark_read, closing Slack sessions right after runBuiltins and before runAction. Verified with task typecheck, task test (73 pass), bun test src/builtins.test.ts (4 pass), task check:staged, and task triage -- --dry-run. Review pass clean; worktree and branch removed.
