---
id: BL-6
title: Include latest comments in Linear issue lookups to match Jira and GitHub
status: todo
type: bug
priority: high
labels: [bug, linear, context]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T17:25:54Z
---

### Problem

`README.md:183` documents that context look-ups resolve `ABC-123` in configured Linear/Jira workspaces **"with latest comments"**, and `prompts/triage.md` relies on looked-up discussion to tell whether an ask was already answered.

`src/sources/jira.ts` (`issueStateToSignals`) and `src/sources/github.ts` (`prStateToSignals`) both return the item state plus the last 3 human comments with `fromMe: true` on the user's own replies. However, `src/sources/linear.ts:140-161` only queries top-level issue metadata (`identifier title url updatedAt priorityLabel state assignee creator`) and returns `[state]` with zero comments.

### Implementation Guidance

- Extend the GraphQL query in `src/sources/linear.ts` (`issueState`) to include `viewer { id }` and `comments(last: 10)` (or enough recent comments before filtering bots/mirrors, then slicing to the latest 3) with `id body createdAt url user { id name } botActor { id } externalUser { id } syncedWith { service }`.
- Filter out mirrored/bot comments consistently with `notificationsToSignals` (`!c.user || c.botActor || c.externalUser || c.syncedWith?.length`).
- Extract a pure `issueStateToSignals(name, viewerId, issue)` helper (mirroring `jira.ts`) so it can be unit-tested cleanly without network calls.
- Set `fromMe: true` when `c.user.id === viewerId`.
- Update `resolveIssue` to return `issueState(name, want, env)` directly as `Signal[]`.

### Verification

- Add unit tests in `src/sources/linear.test.ts` (modeling after `src/sources/jira.test.ts`).
- Run `task test` and `task typecheck`.

## Acceptance criteria

- [ ] `issueState` / `resolveIssue` in `src/sources/linear.ts` fetches the issue state plus up to the latest 3 human comments
- [ ] Bot, external-user, and integration-synced mirror comments are filtered out, matching `notificationsToSignals`
- [ ] Comments authored by the authenticated Linear viewer carry `fromMe: true`
- [ ] Unit tests in `src/sources/linear.test.ts` cover state + comment mapping, bot filtering, and `fromMe` tagging; `task test` and `task typecheck` pass
