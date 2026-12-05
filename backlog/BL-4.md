---
id: BL-4
title: Stagger noon.yaml job schedules and add lock guard to scripts/deps
status: done
type: bug
priority: high
labels: [reliability, ops]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T17:57:36Z
---

### Problem

Multiple Noon jobs share identical cron trigger minutes in `noon.yaml`:
- `triage`: `*/15 * * * *` (fires at `:00`, `:15`, `:30`, `:45`)
- `update`: `0 * * * *` (fires at `:00` — exact collision with `triage`)
- `agenda`: `30 7 * * 1-5` (fires at `07:30` — exact collision with `triage` and `standup`)
- `standup`: `30 7 * * 1-5` (fires at `07:30` — exact collision with `triage` and `agenda`)

Consequences:
1. At `:00`, `scripts/update` runs `git merge --ff-only` and `scripts/deps` on the primary checkout at the exact moment `scripts/triage` starts `scripts/deps` and `bun src/main.ts`, risking mid-run file/dependency mutation.
2. At `07:30`, three jobs invoke `scripts/deps` simultaneously (which has no locking around `bun install` and `cp bun.lock node_modules/.installed-bun.lock`), and `triage` + `agenda` hit the same Slack workspace concurrently.

### Implementation Guidance

- In `noon.yaml`, stagger default schedules while keeping them intuitive, e.g.:
  - `UPDATE_SCHEDULE`: `7 * * * *` (mid-interval between `:00` and `:15`)
  - `AGENDA_SCHEDULE`: `32 7 * * 1-5`
  - `STANDUP_SCHEDULE`: `33 7 * * 1-5` (or `35 7 * * 1-5`)
- Update the `.noon.vars` defaults block in `README.md` to stay in sync.
- In `scripts/deps`, keep the fast-path `cmp -s bun.lock node_modules/.installed-bun.lock && exit 0` before locking, then acquire a portable lock (e.g., atomic `mkdir node_modules/.deps.lock` with retry loop, PID/stale check, and `trap` cleanup) before re-checking `cmp -s` and running `bun install --frozen-lockfile`.
- Note: `noon.yaml` changes will trigger the existing update notification on hosts so `noon enable` is re-run.

### Verification

- Verify `scripts/deps` manually with concurrent shells (including when `node_modules/.installed-bun.lock` is absent).
- Check `noon.yaml` syntax and confirm `README.md` defaults match.

## Acceptance criteria

- [x] `noon.yaml` schedules `update`, `agenda`, and `standup` on minutes that do not collide with `triage` (`*/15 * * * *`) or each other
  Evidence: noon.yaml staggered: agenda 32 7 * * 1-5, standup 35 7 * * 1-5, update 7 * * * * (triage remains */15 * * * *); commit 4c705e7
- [x] `scripts/deps` serializes concurrent `bun install --frozen-lockfile` runs with a portable lock (works on macOS and Linux) and cleans up on exit
  Evidence: scripts/deps uses POSIX atomic mkdir node_modules/.deps.lock with PID stale-lock reclaim, EXIT/INT/TERM/HUP cleanup, re-check cmp -s, and atomic temp-file mv; commit 4c705e7
- [x] `README.md` `.noon.vars` default schedule snippet matches `noon.yaml`
  Evidence: README.md .noon.vars defaults updated to match noon.yaml (32 7 * * 1-5, 35 7 * * 1-5, 7 * * * *); Prettier check passed
- [x] Concurrent `scripts/deps` invocations succeed without race corruption
  Evidence: Verified 5 concurrent scripts/deps invocations without .installed-bun.lock (all exited 0, exactly 1 ran bun install, .installed-bun.lock matched bun.lock, .deps.lock cleaned up) plus dead-PID stale-lock recovery
