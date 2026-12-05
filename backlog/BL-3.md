---
id: BL-3
title: Normalize leading hash prefix in Slack exclude_channels and validate in doctor
status: todo
type: bug
priority: high
labels: [bug, slack]
created: 2026-12-05T17:25:54Z
updated: 2026-12-05T17:25:54Z
---

### Problem

Channel name normalization is inconsistent across Slack config options:
- `priority_channels` (`src/config.ts:77`) strips leading `#`: `k.replace(/^#/, "")`.
- `actions.when.channels` (`src/config.ts:207`) strips leading `#`: `c.replace(/^#/, "")`.
- `exclude_channels` (`src/config.ts:75`) does **not** strip `#`: `z.array(z.string()).default([])`.

`slack-mcp-server` returns channel names with a leading `#` (e.g., `"#ops"`, verified in `src/sources/slack.test.ts:13`). Both `src/sources/slack.ts:252` (`source.exclude_channels.includes(r.Channel!)`) and `src/builtins.ts:71` (`!s.exclude_channels.includes(channel)`) compare raw strings, so writing `exclude_channels: [random]` (matching README's `priority_channels: { incidents: high }` style) silently fails to exclude `#random`. Additionally, `src/doctor.ts:226-237` checks `priority_channels` against `channels_cache_v2.json` but skips `exclude_channels`.

### Implementation Guidance

- In `src/config.ts`, normalize `exclude_channels` items with `.transform((c) => c.replace(/^#/, ""))` (and reject empty strings via `.min(1)`).
- In `src/sources/slack.ts` (`collectSlack`) and `src/builtins.ts` (`runBuiltins`), normalize the signal's channel name via `.replace(/^#/, "")` when checking `exclude_channels.includes(...)`.
- In `src/doctor.ts`, check `exclude_channels` against `known` channel names from `readChannels(slackCache(name))` alongside `priority_channels`.

### Verification

- Extend `src/config.test.ts`, `src/sources/slack.test.ts`, and `src/builtins.test.ts`.
- Run `task test` and `task typecheck`.

## Acceptance criteria

- [ ] `exclude_channels` in `src/config.ts` normalizes channel names by stripping any leading `#` (consistent with `priority_channels` and `actions.when.channels`)
- [ ] Exclusion checks in `src/sources/slack.ts` and `src/builtins.ts` match channel names with or without `#`
- [ ] `src/doctor.ts` flags unknown `exclude_channels` entries against the Slack channel cache just like `priority_channels`
- [ ] Unit tests cover `exclude_channels` with and without `#`; `task test` and `task typecheck` pass
