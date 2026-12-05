---
id: BL-1
title: Prevent repeated items from re-firing command actions and misprioritized notifications
status: done
type: bug
priority: high
labels: [bug, reliability]
created: 2026-12-05T17:25:32Z
updated: 2026-12-05T17:46:32Z
---

### Problem

Two related bugs live in notification/action dispatch (`src/main.ts:449,471-505`) and forced-floor assembly (`src/items.ts:83-106`):

1. **Repeated items still fire command actions and duplicate notifications**:
   - `news` filters out items already notified at the same or higher priority (`!repeat(sent, i)`), and `priority` is computed from `news`.
   - However, `actionRuns()` runs over `items` rather than `news`. When an after-hours urgent item is re-collected at 8:00 AM (or a statuspage Atom entry updates without escalating), matching command actions (`action.run`, e.g. `investigate`) fire again.
   - Because loud command actions (`!action.quiet`) set `carrier = true`, they also send a duplicate Pushover notification.
   - Worse, `[p, title, body, url]` passes `p = priority` to `tellArgv()`. When `news` is empty (or all `none`), `p` is `"none"`, which has no entry in `cfg.notify.args`, dropping `--pushover-priority low` and falling back to Pushover's default `normal` priority. This also affects genuinely new loud actions whose `when.min_priority` is `none`.

2. **Skipped VIP/priority-channel items lose follow-ups and collide with placeholder summaries**:
   - In `src/items.ts:88`, floored signals omitted by the LLM become synthetic items with `category: ""`. Because `followups.ts` checks `ASKS = new Set(["request", "review"])`, a skipped VIP ask cannot open a loud follow-up or match category-filtered actions.
   - Because `triageSchema` enforces `summary.min(1)`, when the LLM skips a VIP message and returns `summary: ["Nothing needs attention."]`, `toItems()` prepends forced lines onto that placeholder instead of replacing it.

### Implementation Guidance

- In `src/main.ts`:
  - Restrict command actions (`action.run`) to `news` (while still allowing built-in `action.do` steps such as `mark_read`/`dismiss` on `items`, since built-ins are quiet and idempotent).
  - When `carrier` is true via `!above && loud.length > 0`, compute notification priority `p` as the highest priority across `loud.map((r) => r.item.priority)`, clamped to at least `"low"` (never `"none"`).
- In `src/items.ts`:
  - Assign a sensible category to skipped floored signals (e.g., `"request"` if directly addressed to me via `dm`/`me`/`my_thread`/`after_me` and `"request"` exists, otherwise `"fyi"` or fallback) rather than `""`, or ensure follow-up tracking handles them cleanly.
  - When `forced.length > 0` and none of the non-forced LLM items were summarized (e.g., `rest.every((i) => !summarized(i.priority))` or `restTop === "none"`), use `forced.map(itemLine)` as the summary instead of appending `t.summary`'s placeholder line.
- Keep message text untrusted and preserve `minimalEnv` isolation for actions.

### Verification

- Extend `src/items.test.ts` and `src/actions.test.ts` (or add focused unit tests for carrier priority and repeat filtering).
- Run `task test` and `task typecheck`.

## Acceptance criteria

- [x] Command actions (`action.run`) match only non-repeated items (`news`), while idempotent built-in actions (`action.do`) keep working as intended
  Evidence: src/actions.ts actionRuns() accepts isRepeat and skips action.run on repeated items while keeping action.do; wired in src/main.ts with !newsSet.has(i) and covered by src/actions.test.ts (commit 5133abf)
- [x] A loud command action firing below `notify.min_priority` never passes `priority = "none"` to `tellArgv` (uses at least `low`, or the highest priority among matched loud items)
  Evidence: src/actions.ts loudPriority() clamps loud command notification priority to at least low (highest priority among loud runs, never none); wired in src/main.ts carrier dispatch and covered by src/actions.test.ts (commit 5133abf)
- [x] Floored VIP/priority-channel signals skipped by the LLM get a valid non-empty category and do not concatenate onto placeholder no-action LLM summary lines
  Evidence: src/items.ts fallbackCategory() assigns request/fyi/first-configured category to skipped floored signals, and toItems() omits t.summary placeholder lines when restTop === none; covered by src/items.test.ts (commit 5133abf)
- [x] Unit tests cover repeat suppression for command actions, loud-action notification priority, and forced VIP summary merging; `task test` and `task typecheck` pass
  Evidence: Added unit tests in src/actions.test.ts and src/items.test.ts; task test (70 pass, 0 fail) and task typecheck passed on main after merge (commit 5133abf)
