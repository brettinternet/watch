---
id: BL-7
title: Reconcile Slack webApi() custom-TLS policy across follow-ups, agenda, and slack-reply
status: done
type: chore
priority: high
labels: [reliability, slack]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T17:59:00Z
---

### Problem

There is a direct contradiction in how the codebase protects Slack `xoxc`/`xoxd` desktop sessions against Enterprise Grid revocation:
- `src/sources/slack.ts:34` (`serverEnv`) hard-fails if `SLACK_<NAME>_CUSTOM_TLS !== "true"`, noting Enterprise Grid can revoke desktop sessions on TLS fingerprint mismatch.
- `src/doctor.ts:75` refuses to run a single `auth.test` call on `xoxc`/`xoxd` credentials for the exact same reason.
- Yet `src/sources/slack.ts:47-67` (`webApi`) uses raw Bun `fetch()` (no custom TLS) and is called:
  - **Every 15 minutes** in `src/main.ts:390` (`myReactions` calling `reactions.get` for every open Slack follow-up and its thread root),
  - **Every weekday morning** in `src/agenda.ts` (up to 24 requests polling `views.get`), and
  - On demand in `src/slack-reply.ts` (`markRead` on thread replies and `save`).

If Enterprise Grid session revocation is a real risk, `webApi()` currently undermines the entire `CUSTOM_TLS` investment. If raw Bun `fetch` with the desktop User-Agent has proven safe in practice, `doctor.ts`'s refusal to check `xoxc`/`xoxd` is unnecessary friction.

### Implementation Guidance

Evaluate the two options and implement the cleaner one:
1. **Option A (preferred if custom TLS is needed)**: Check whether `slack-mcp-server` (already in `mise.toml`) exposes or can handle reaction lookups (e.g., whether newer `slack-mcp-server` versions include user IDs on reactions or `saved_add`), OR route `webApi()` through a small TLS-impersonating helper/binary (or `curl-impersonate` if practical) — and skip calling `reactions.get` when there are no Slack follow-ups or when `xoxp` is used.
2. **Option B (if custom TLS is only needed for `slack-mcp-server` or desktop UA suffices)**: Explicitly gate `webApi()` behind an opt-in or clearly documented policy, reduce unnecessary `reactions.get` calls (e.g., only check reactions before reminding or on non-replied loops), and align `src/doctor.ts` + `README.md` so every file tells the same story.

Check `slack-mcp-server`'s installed version/tools first before adding any new dependency.

### Verification

- `task test`
- `task typecheck`
- `task doctor` (on a host with `.env.local`)

## Acceptance criteria

- [x] Documented decision and unified implementation so desktop-session (`xoxc`/`xoxd`) requests either consistently use Chrome-like TLS fingerprinting or explicitly govern non-custom-TLS calls
  Evidence: Evaluated slack-mcp-server v1.3.0 (lacks reactions.get user IDs, saved.add, subscriptions.thread.mark, and agenda Home tab APIs). Added directWebApiAllowed() and SLACK_<NAME>_DIRECT_WEB_API=false enforcement in src/sources/slack.ts and documented the unified policy in README.md.
- [x] `myReactions` (`src/sources/slack.ts`), `src/agenda.ts`, `src/slack-reply.ts`, and `src/doctor.ts` follow one consistent TLS/session-safety policy without silent contradictions
  Evidence: Updated myReactions (src/sources/slack.ts), watchedSlackReactions (src/followups.ts + src/main.ts, skipping already-replied and entity-linked loops), src/agenda.ts, src/slack-reply.ts (via webApi), and src/doctor.ts to enforce SLACK_<NAME>_DIRECT_WEB_API consistently.
- [x] If `webApi()` is retained or replaced with a TLS-impersonating transport, `task doctor` reflects the real behavior accurately
  Evidence: Updated src/doctor.ts slackAuth() to live-test xoxc/xoxd via webApi('auth.test') when direct web API is allowed, and warn without making non-custom-TLS calls when SLACK_<NAME>_DIRECT_WEB_API=false; README.md updated to match.
- [x] `task test` and `task typecheck` pass
  Evidence: Added unit tests in src/env.test.ts and src/followups.test.ts; task test (76 pass, 0 fail), task typecheck, and task check:staged passed on commit 242e5a9 merged to main.

## Summary

Unified Slack direct Web API / custom-TLS policy via directWebApiAllowed() and SLACK_<NAME>_DIRECT_WEB_API=false in src/sources/slack.ts. Aligned myReactions/src/main.ts (also skipping already-replied and entity-linked loops via watchedSlackReactions), src/agenda.ts, src/slack-reply.ts, src/doctor.ts (live-checks xoxc/xoxd via webApi() unless disabled), and README.md. Committed and merged to main at 242e5a9; verified with task test (76 pass), task typecheck, and task check:staged.
