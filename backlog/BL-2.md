---
id: BL-2
title: Preserve after-hours notified.json entries across weekends and vacations
status: done
type: bug
priority: high
labels: [bug, reliability]
created: 2026-12-05T17:25:32Z
updated: 2026-12-05T17:44:09Z
---

### Problem

In `src/main.ts:164-171` and `src/main.ts:520-522`:
- `lastWork` is only read when `!afterHours`; during after-hours runs it is `Infinity`, so `from = now - cfg.max_age` (default 24h).
- When an after-hours notification is delivered, `writeState(notifiedPath, record(sent, carried, now, from))` prunes all `notified.json` entries older than `from` (24h).

Failure scenario:
1. Friday 17:50: work-hours run writes `last-work-run = Fri 17:50`.
2. Saturday 10:00 (after hours): urgent item A notifies and is written to `notified.json`.
3. Sunday 11:00 (after hours): urgent item B notifies; `from = Sat 11:00`, so `record()` **prunes item A** from `notified.json`.
4. Monday 08:00 (work hours): `from = Fri 17:50`, so item A is re-collected (handled cursors didn't advance after hours). Because A was pruned, `repeat(sent, A)` returns `false`, causing A to re-notify at `high` priority, re-run research, and re-trigger actions — violating README's after-hours contract. The same occurs over multi-day `work_hours.off` vacations.

### Implementation Guidance

- Read `.state/last-work-run` unconditionally (even when `afterHours` is set) into e.g. `lastWorkRecorded`.
- Keep `from` for after-hours collection bounded as today (`now - cfg.max_age`), OR compute a dedicated `notifiedRetentionFrom = Math.min(from, lastWorkRecorded)` and pass that to `record(sent, carried, now, notifiedRetentionFrom)`.
- Check if any other scheduled source window (`windows`) reaches further back than `from` so statuspage/scheduled sources with longer schedules don't lose dedupe entries either.

### Verification

- Extend `src/items.test.ts` (and/or add a helper test) verifying `record()` retention across a >24h weekend/vacation window.
- Run `task test` and `task typecheck`.

## Acceptance criteria

- [x] After-hours runs do not prune `notified.json` entries newer than the persisted `last-work-run` timestamp
  Evidence: src/main.ts reads last-work-run unconditionally and passes retentionFrom(from, lastWorkRecorded, windowBounds) to record() when writing notified.json (commit 4d8fec4)
- [x] An urgent item notified early in a weekend or multi-day `work_hours.off` period is still recognized as `repeat` at the next work-hours run even if another urgent item notifies >24h later
  Evidence: Verified by src/items.test.ts multi-day weekend and vacation test: item A notified Saturday stays repeat(sent, A) === true after Sunday (>24h) and Wednesday alerts until work hours resume
- [x] Unit tests verify multi-day weekend/vacation pruning behavior; `task test` and `task typecheck` pass
  Evidence: Added weekend/vacation and scheduled-window retention tests in src/items.test.ts; task test (61 pass, 0 fail), task typecheck, and task check:staged all passed

## Summary

Added retentionFrom() in src/items.ts and wired src/main.ts to read last-work-run unconditionally and include scheduled source windows when pruning notified.json. Verified with new tests in src/items.test.ts, task test (61 pass), task typecheck, and task check:staged. Merged commit 4d8fec4 into main and removed worktree.
