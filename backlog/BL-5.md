---
id: BL-5
title: Make Apple Mail async with timeout and stabilize Outlook mail timestamps and visibility
status: done
type: bug
priority: high
labels: [bug, reliability, mail]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T17:45:35Z
---

### Problem

Three issues exist in `src/sources/mail.ts`:

1. **Event-loop blocking & hang risk (`src/sources/mail.ts:62`)**:
   `collectAppleMail` uses `Bun.spawnSync(argv, { stdin: "ignore" })` with no timeout. Because all sources run inside `Promise.all`, a slow Mail.app or macOS Automation prompt blocks the entire Bun event loop and stalls every other collector until Noon's 10m job timeout kills the run.

2. **Outlook time parsing & infinite 15m re-triage loop (`src/sources/mail.ts:116-148`)**:
   - `parseOutlookTime("3:45 PM", now)` sets hours on `new Date(now)`. At 00:15 AM (before Outlook flips yesterday's row label), it returns 3:45 PM *today* (15.5h in the future).
   - When `parseOutlookTime` returns `undefined`, `rowsToSignals` falls back to `when = now`. On every 15-minute run `now` increases, so `compareTs(s.ts, cursor) > 0` stays true forever — triggering an LLM triage pass every 15 minutes for the same unread email (even if `notified.json` suppresses Pushover).

3. **Silent Outlook outages (`src/sources/mail.ts:173-220`)**:
   If Chrome crashes, DevTools isn't running, or Outlook redirects to Microsoft SSO login, `evaluate()` returns `undefined` and `collectOutlook` silently returns `[]`. `main.ts` marks `mail/<name>` as `ran` with `0` signals and logs nothing, so broken mail collection can go unnoticed for days.

### Implementation Guidance

- Replace `Bun.spawnSync` in `collectAppleMail` with async `Bun.spawn` + `timeout: 30_000` (reading stdout/stderr/exited via `Promise.all`).
- In `parseOutlookTime`, if a clock-only match resolves to `> now + 5 * 60_000`, subtract 1 day.
- For Outlook rows where `parseOutlookTime` returns `undefined`, stabilize `ts` so unchanged unseen rows don't bump their cursor every run: e.g., pass existing cursors or persist first-seen timestamps in `.state/` (or use a fixed synthetic timestamp `0` / first-seen epoch keyed by `stream` id, while ensuring `unseen()` still accepts first sighting and skips repeats once cursor advances). Keep `unseen()`'s `minTs` check in mind!
- When `evaluate()` finds Chrome unreachable or no matching Outlook tab, log a clear `console.warn("mail/<name>: ...")` (keeping return value `[]` so intentional Chrome closure doesn't page `on_failure`).

### Verification

- Extend `src/sources/mail.test.ts` for midnight rollover and repeated collection with unparseable `timeText`.
- Run `task test` and `task typecheck`.

## Acceptance criteria

- [x] `collectAppleMail` uses async `Bun.spawn` with a bounded timeout instead of blocking `Bun.spawnSync`
  Evidence: Replaced Bun.spawnSync with async Bun.spawn (timeout: 30_000, piped stdout/stderr, Promise.all) in collectAppleMail (src/sources/mail.ts, commit 1c5cd21).
- [x] `parseOutlookTime` rolls clock-only labels like `3:45 PM` back one day when they would otherwise resolve into the future
  Evidence: parseOutlookTime rolls clock-only labels back 1 day when > now + 5m; verified by midnight rollover unit test in src/sources/mail.test.ts.
- [x] Outlook rows with unparseable `timeText` do not repeatedly advance past their cursor and trigger LLM triage every 15 minutes
  Evidence: rowsToSignals + collectOutlook pin unparseable Outlook rows to persisted first-seen timestamps in .state/outlook-seen-<name>.json; verified across cursor advance and prune in src/sources/mail.test.ts.
- [x] When Chrome DevTools or the Outlook tab is unreachable, triage logs a visible diagnostic warning without failing the run
  Evidence: evaluate/collectOutlook log console.warn('mail/<name>: ...') and return [] without failing when Chrome DevTools or Outlook tab is unavailable; verified in src/sources/mail.test.ts.
- [x] Unit tests in `src/sources/mail.test.ts` cover midnight clock rollover and unparseable time stability; `task test` and `task typecheck` pass
  Evidence: Added midnight rollover, unparseable time stability, and unreachable DevTools/tab warning tests in src/sources/mail.test.ts; task test (64 pass) and task typecheck passed on rebased commit 1c5cd21.

## Summary

Made collectAppleMail async with a 30s Bun.spawn timeout, rolled future clock-only Outlook labels back one day across midnight, persisted first-seen timestamps for unparseable Outlook rows to stop 15m re-triage loops, and added console.warn diagnostics when Chrome DevTools or the Outlook tab is unavailable. Merged to main at 1c5cd21; verified with task test (64 pass), task typecheck, and task check:staged.
