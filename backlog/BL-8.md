---
id: BL-8
title: Track last-work-run per source and bound work-hours math, Slack reply search, and recheck
status: done
type: bug
priority: medium
labels: [reliability, followups]
blocked_by: [BL-2]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T18:00:11Z
---

### Problem

Four related boundary conditions weaken long-running unattended reliability:

1. **Global `last-work-run` freezes on a single failing source (`src/main.ts:164-171,575`)**:
   `last-work-run` is only updated when `!collectFailed`. If one non-critical source (e.g., a broken RSS feed or down 511 API) fails for several days, `last-work-run` stays frozen for **all** sources. Every healthy source then re-fetches an ever-growing lookback window (Slack `from:me`, Jira `updated >= -Nm`, GitHub `merged:>=`, HN, USGS) and `cursors.json` / `notified.json` stop pruning.

2. **Unbounded loops in `afterWork()` and `nextWorkStart()` (`src/config.ts:436-451`)**:
   Both functions loop until `workDay(work, ...)` returns true without an upper bound. A typo in `work_hours.off` (e.g. `2026-01-01..2099-12-31`) hangs the process indefinitely.

3. **Redundant LLM calls in `recheck.ts` (`src/recheck.ts:45-61`)**:
   `recheck()` calls the LLM whenever a Slack thread has *any* message after `ask.ts` from someone else (`!s.fromMe`). Because loops don't store the latest message ts already rechecked, if someone replied earlier and the LLM judged "still waits on me", later digest runs or clipped reminders re-call the LLM on the exact same unchanged thread.

4. **`from:me` 100-message cap (`src/sources/slack.ts:207-212`)**:
   `whoAmI` fetches at most `limit: 100` messages from `from:me` since `ctx.since`. On a very busy day or post-vacation catch-up, earlier replies are truncated from `me.mine`, so open Slack follow-ups you already replied to fail to auto-close.

### Implementation Guidance

- Track work-hours collection timestamps per source (extending `.state/collected.json` to record every source that succeeded during work hours, with migration fallback from `.state/last-work-run` on first run). Compute each source's `windows[id]` independently from its own last work-hours timestamp (clamped to a sane max catch-up window, e.g., 14d, if desired).
- In `src/config.ts`, cap `afterWork` / `nextWorkStart` iteration (e.g., max 365 days), throwing a clear config error or returning a safe fallback if exceeded.
- Add optional `rechecked?: string` (latest thread ts inspected) to `Loop` in `src/followups.ts`; in `src/recheck.ts`, skip threads with no non-`fromMe` message newer than `loop.rechecked ?? ask.ts`, and update `rechecked` for threads checked and still open.
- In `src/sources/slack.ts`, inspect `conversations_search_messages` pagination support (e.g., `cursor` / `page` parameter in `slack-mcp-server`) or split/cap cleanly and log a warning when `recent.length === 100`.

### Verification

- Extend `src/config.test.ts`, `src/recheck.test.ts`, and `src/signal.test.ts`.
- Run `task test` and `task typecheck`.

## Acceptance criteria

- [x] Work-hours catch-up timestamps are tracked per source so one persistently failing source never freezes `from` or blocks cursor pruning for healthy sources
  Evidence: src/signal.ts (sourceWindows, nextCollected) and src/main.ts track work-hours timestamps per source in collected.json with one-time last-work-run migration and 14d clamp; verified by src/signal.test.ts
- [x] `afterWork()` and `nextWorkStart()` in `src/config.ts` guard against pathological `work_hours.off` ranges and cannot infinite-loop
  Evidence: src/config.ts caps afterWork() and nextWorkStart() at 365 days and throws a clear work_hours error; verified by src/config.test.ts
- [x] `src/recheck.ts` records the latest inspected thread timestamp (`recheckedTs`) on each loop so unchanged threads do not trigger repeat LLM calls
  Evidence: src/followups.ts adds Loop.recheckedTs and src/recheck.ts skips threads with no non-fromMe message newer than recheckedTs while updating recheckedTs after LLM checks; verified by src/recheck.test.ts
- [x] `whoAmI` in `src/sources/slack.ts` handles >100 `from:me` messages (paginating or warning clearly) so busy days do not miss follow-up replies
  Evidence: src/sources/slack.ts whoAmI paginates from:me search via Cursor up to 5 pages (500 messages) and logs a warning if truncated; verified by src/sources/slack.test.ts
- [x] Unit tests cover per-source catch-up windows, `afterWork` bounds, and `recheck` skipping unchanged threads; `task test` and `task typecheck` pass
  Evidence: task typecheck and task test pass (81 pass, 0 fail across 23 files) on merged commit 0c2af2d
