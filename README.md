# watch

Watch noisy stuff and only get summaries about the important things.

> **2027 Evolution Plan:** See [`docs/edge-relay-2027.md`](./docs/edge-relay-2027.md) for the planned
> offline SQLite spool with direct push to the agent, the split into `core`, `collectors`,
> `host-tools`, and `triage` modules, consolidated host tools, and Config v2 (`relay.yaml`).

Every 15 minutes a [Noon](https://github.com/brettinternet/noon) job collects new signals (Slack, GitHub, Linear, Jira, mail, weather, traffic, news, …), one tool-less Claude or Pi call groups and prioritizes them, and [Tell](https://github.com/brettinternet/tell) sends one Pushover notification:

```text
Prod 502s on api; Sam needs a review
• Pat: why are 502s up? → deploy 14:02 broke auth, revert #1234
• Sam asks you to review acme/web#88 (checks passing)
Actions: investigate
Still open:
• Lee: can you approve the Q3 budget doc? (5h)
```

```mermaid
flowchart TD
  cron["noon · every 15m"] --> main["task triage"]
  main --> s1["slack: acme<br/>own SLACK_ACME_* only"]
  main --> s2["slack: side"]
  main --> g1["github: prs<br/>gh, watched repos"]
  main --> t1["linear / jira<br/>API key, own LINEAR_/JIRA_* only"]
  main --> w1["weather · traffic · earthquake · airquality<br/>dependabot · kev · hackernews · feed<br/>prefiltered to severe, nearby, or top"]
  s1 & s2 & g1 & t1 & w1 --> dedupe["drop handled (cursors)<br/>+ older than max_age"]
  dedupe --> llm["one LLM call, no tools<br/>group → priority + category<br/>(text is untrusted)"]
  llm --> prio{"≥ notify.min_priority?"}
  prio -- yes --> tell["tell notify<br/>--pushover-priority P"] --> push["Pushover"]
  prio -- no --> noop["exit 78 · noop"]
  llm --> act["matching actions<br/>item JSON on stdin, no secrets"]
  act --> agent["e.g. noon run investigate<br/>in another repo"]
  tell --> cursors["advance cursors"]
  fail["any failure"] -.-> hook["noon on_failure → tell once"]
```

## Setup

Each clone is configured separately.

```sh
task init                  # tools, deps, hooks; creates .env.local and relay.local.yaml
task setup:slack -- acme   # Slack tokens → SLACK_ACME_* (see Token automation)
$EDITOR .env.local         # Pushover and tracker credentials, below
$EDITOR relay.local.yaml   # collectors, host tools, upstream, below
task setup:tell            # route notifications to Pushover in .git/tell.yaml
task triage -- --dry-run   # preview: no notify, no actions, no state
noon enable                # schedule triage, agenda, standup, update
```

```dotenv
# .env.local
PUSHOVER_TOKEN=...
PUSHOVER_USER=...
LINEAR_ACME_API_KEY=...    # https://linear.app/settings/account/security
JIRA_ACME_EMAIL=...
JIRA_ACME_API_TOKEN=...    # https://id.atlassian.com/manage-profile/security/api-tokens
BETTERSTACK_ACME_API_TOKEN=... # Team or Global API token
ROOTLY_ACME_API_KEY=...        # Organization, Team, or Personal API key
```

```yaml
# relay.local.yaml (scaffolded from relay.example.yaml; deep-merges over relay.yaml)
node:
    id: work-mac
collectors:
    slack:
        acme: {}
        side: { channel_types: dm, mentions_only: true }
    github:
        acme: { repos: [acme/api, acme/web] }
    linear:
        acme: {}
    jira:
        acme: { url: https://acme.atlassian.net }
standalone_triage:
    llm:
        agent: pi # default: claude
        args: [--model, sonnet] # pass 2 synthesis (and default when fast_args is unset)
        fast_args: [--model, haiku] # optional: cheaper/faster model for pass 1 triage and follow-up recheck
```

Notes:

- `setup:slack -- acme` picks the signed-in workspace whose name or URL contains `acme`; pass `--workspace <name>` otherwise. It may ask once for Keychain access.
- The first run against a large Slack workspace is slow while caches sync.
- `update` runs hourly: fast-forwards, installs deps, and notifies when `noon.yaml` changed and needs `noon enable` again.
- Every job notifies once when it starts failing. The Noon service's `PATH` needs `mise`, the agent CLI, and `gh`.

## Sources

Sources are keyed by kind, then name. The name sets the env prefix (`slack/acme` → `SLACK_ACME_*`), so use lowercase letters and digits. Each source sees only its own prefix; Slack's is remapped to `SLACK_MCP_*`.

| Kind          | Fields                                                                                                                                                                                                                               | Produces                                                                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slack`       | `url` (enables links), `channel_types` (`all`/`dm`/`group_dm`/`partner`/`internal`), `mentions_only`, `thread_mentions` (true), `max_channels`, `max_messages_per_channel`, `exclude_channels`, `priority_channels`, `saved` (false) | unread messages; thread replies that mention you or are in your threads; with `saved: true` (`xoxc`/`xoxd`), Slack Later items as explicit follow-ups                   |
| `github`      | `repos`, `author` (`@me`), `events` (`merged`, `ready`, `review`, `ci_failed`, `feedback`; default `[merged]`)                                                                                                                       | PRs merged within `max_age`, open PRs with all required checks and reviews passing, review requests to you, failing checks and review/comment feedback on your open PRs |
| `linear`      | none                                                                                                                                                                                                                                 | unread inbox assignments, mentions, comments                                                                                                                            |
| `jira`        | `url`                                                                                                                                                                                                                                | comments and assignments on issues you follow                                                                                                                           |
| `betterstack` | `teams` (team names or IDs), `apps` (monitor/app names, URLs, monitor IDs, or metadata values), `include_resolved` (false)                                                                                                           | active Better Stack incidents matching the configured teams and apps (`BETTERSTACK_<NAME>_API_TOKEN`)                                                                   |
| `rootly`      | `teams` (names, slugs, or IDs), `services` (names, slugs, or IDs), `environments` (names, slugs, or IDs), `include_resolved` (false)                                                                                                 | active Rootly incidents matching the configured teams, services, and environments (`ROOTLY_<NAME>_API_KEY`)                                                             |
| `mail`        | `client` (`apple`/`outlook`), `unread_only` (true), `max_messages` (30); outlook: `url`, `cdp`                                                                                                                                       | inbox messages                                                                                                                                                          |
| `usps`        | `mailbox` (default: Mail.app unified inbox), `unread_only` (false), `max_messages` (5), `ocr` (true), `trash` (false)                                                                                                                | USPS Informed Delivery packages and locally OCR'd mailpiece scans; optionally moves handled digests to Trash                                                            |
| `weather`     | `lat`, `lon`                                                                                                                                                                                                                         | NWS severe/extreme warnings, observed or likely, now or expected (US only)                                                                                              |
| `traffic`     | `url` (511 site with IBI API), `areas: [{ lat, lon, km }]` (`km` 10)                                                                                                                                                                 | started crashes, incidents, closures that block every lane or are Major; no roadwork                                                                                    |
| `earthquake`  | `lat`, `lon`, `km` (150), `min_magnitude` (4)                                                                                                                                                                                        | USGS earthquakes within `km`                                                                                                                                            |
| `airquality`  | `lat`, `lon`                                                                                                                                                                                                                         | today or tomorrow reaching US AQI 151 (unhealthy), once per day                                                                                                         |
| `dependabot`  | `owners` (users or orgs)                                                                                                                                                                                                             | new critical/high alerts on active, non-fork repos                                                                                                                      |
| `kev`         | `match: [text, …]`                                                                                                                                                                                                                   | CISA Known Exploited Vulnerabilities whose vendor or product matches                                                                                                    |
| `hackernews`  | `min_points` (1000)                                                                                                                                                                                                                  | stories within `max_age` with that many points                                                                                                                          |
| `feed`        | `url` (RSS/Atom)                                                                                                                                                                                                                     | new items; the LLM keeps only major news                                                                                                                                |
| `command`     | `command` (shell string or argv), `timeout` (`30s`), `cwd` (optional)                                                                                                                                                                | JSON array of signals emitted on stdout by a local watcher script                                                                                                       |

- Location sources hold coordinates: configure them only in `relay.local.yaml`. `traffic` reads `TRAFFIC_<NAME>_API_KEY`.
- Stories, traffic events, earthquakes, alerts, and vulnerabilities each get a cursor, so one that crosses the threshold late still arrives once.
- Linear and Jira keep only what a teammate asked of you. Linear drops notifications from integrations, bots, and synced users (so no GitHub/Slack mirrors). Jira drops app users and your own activity, and misses mentions on issues you don't watch (no notifications API).

### Mail

Neither client stores credentials; both read what's already signed in.

| Client    | Reads                                                            | `vips` match | Caveats                                                                                                |
| --------- | ---------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------ |
| `apple`   | Mail.app unified inbox via `scripts/mail-apple` (read-only JXA)  | yes          | asks once for Mail automation access                                                                   |
| `outlook` | rendered rows of an open Outlook web tab in Chrome over DevTools | no           | visible rows only; DOM changes may need `src/collectors/sources/mail.ts` tuning; Chrome must stay open |

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.watch-chrome"
```

Outlook times come from row labels; an unparseable one falls back to collection time and may notify twice.

### Command

Run per-clone local watchers (internal CI pipelines, Sentry/Datadog alerts, disk/cert/cluster checks, etc.) without adding source kinds to the shared repo.

```yaml
sources:
    command:
        ci:
            command: [scripts/check-ci] # argv array, or a shell command string
            cwd: ~/dev/service # optional
            timeout: 30s # default: 30s
            schedule: "*/30 * * * *" # optional
            instructions: Failing main builds are high; flaky retries are low.
```

- **Env isolation**: runs with the minimal action environment (`PATH`, `HOME`, locale, etc.) plus only `COMMAND_<NAME>_*` variables from `.env.local` (e.g. `COMMAND_CI_TOKEN`), `WATCH_SOURCE` (`command/<name>`), and `WATCH_SINCE` (ISO lower bound). Secrets for Slack, Pushover, Linear, Jira, or other command sources are never exposed.
- **Stdout JSON contract**: empty stdout or `[]` yields no signals. Otherwise stdout must be a JSON array of objects validated strictly:
    - Required: `key`, `channel`, `text` (non-empty strings).
    - Optional: `ts` (decimal timestamp string), `time` (ISO timestamp; derives `ts` when omitted, or both default to collection time), `author` (defaults to `<name>`), `email`, `authorTitle`, `thread`, `stream`, `url`, `to`, `bot` (`boolean`), `floor` (`none`/`low`/`normal`/`high`/`emergency`).
- **Failures & doctor**: nonzero exit, timeout, or invalid JSON fails the collector (treated as critical so broken local watchers surface immediately). `task doctor` checks `cwd` and argv executable existence read-only without executing the command.

### Instructions and schedules

```yaml
sources:
    feed:
        rust:
            url: https://blog.rust-lang.org/feed.xml
            instructions: Releases and security advisories are normal; skip everything else. # trusted, overrides prompt defaults
            schedule: "0 9 * * 1-5" # local cron, or false for every run
```

A scheduled source is collected at the first run after each occurrence (missed ones catch up on wake) and reaches back to its last collection, even past `max_age`. Slow-moving sources ship with default schedules (`airquality`: `0 6,12,18 * * *`, `dependabot`: `0 */2 * * *`, `kev`: `0 8,14,20 * * *`); override with a cron expression or `schedule: false` in `relay.local.yaml`. State: `.state/collected.json`, and `.state/after-hours-collected.json` for after-hours runs. `feed` and `kev` also cache `ETag` and `Last-Modified` validators in `.state/http-cache.json` and skip parsing on `304 Not Modified`.

## VIPs and priority channels

```yaml
vips:
    sam@acme.com: high
    pat@acme.com: # normal
sources:
    slack:
        acme: { priority_channels: { incidents: high, deploys: normal } }
```

Their messages reach the summary at no less than the set priority, enforced in code after the LLM: lower items are raised and skipped messages become items. That raised priority drives notify, actions, and after-hours thresholds. VIPs bypass `exclude_channels`.

A VIP's Slack message gets the floor only when it's for you: DM, group DM, mention of you or your group, @here, your thread, or a reply soon after yours.

They only affect collected messages: `mentions_only`, `channel_types`, or `max_channels` can hide a priority channel, and Jira hides emails per profile setting. `task doctor` flags VIPs and channels missing from the Slack caches.

## Token automation

`task setup:slack -- <name>` reads this Mac's signed-in Slack app and writes:

| Key                       | Source                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `SLACK_<NAME>_XOXD_TOKEN` | `d` cookie, decrypted with the `Slack Safe Storage` Keychain key                                |
| `SLACK_<NAME>_XOXC_TOKEN` | app Local Storage; each candidate is `auth.test`ed and the live one matching `--workspace` wins |
| `SLACK_<NAME>_USER_AGENT` | rebuilt from the owning `Slack.app` (`--app-bundle` to override); setup fails without it        |
| `SLACK_<NAME>_CUSTOM_TLS` | `true`: Chrome-like TLS handshake                                                               |

User-Agent and TLS reduce, but don't eliminate, the chance that Enterprise Grid session protection signs you out ([issue](https://github.com/korotovsky/slack-mcp-server/issues/62)). Re-run after a Slack update or when a run logs `invalid_auth`.

Primary Slack traffic runs through `slack-mcp-server` with `CUSTOM_TLS=true`. Endpoints the server lacks — follow-up reaction checks (`reactions.get`), daily `agenda`, `slack-reply` thread `mark_read`/`save`, and `doctor`'s `auth.test` — use Bun's `fetch` with the desktop `USER_AGENT` (without `slack-mcp-server`'s custom TLS). Set `SLACK_<NAME>_DIRECT_WEB_API=false` in `.env.local` to disable all non-custom-TLS calls for a workspace and restrict it strictly to `slack-mcp-server`.

Alternatives: `--app-dir <chromium profile>` plus a browser `SLACK_<NAME>_USER_AGENT`, [copying tokens by hand](https://github.com/korotovsky/slack-mcp-server/blob/master/docs/01-authentication-setup.md), or a long-lived `SLACK_<NAME>_XOXP_TOKEN` (User OAuth) instead of `xoxc`/`xoxd`.

## Per-clone files

All gitignored or in `.git`.

| File               | Purpose                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `.env.local`       | Secrets                                                                                                                        |
| `relay.local.yaml` | Node, upstream, collectors, host tools, proxies, standalone triage; deep-merges over [`relay.yaml`](relay.yaml), lists replace |
| `triage.local.md`  | Appended to [`prompts/triage.md`](prompts/triage.md), e.g. who you are and what you own                                        |
| `.noon.vars`       | Schedule overrides, below                                                                                                      |
| `.git/tell.yaml`   | Notification routing                                                                                                           |
| `.git/noon.yaml`   | Private Noon jobs                                                                                                              |

```sh
# .noon.vars (defaults)
TRIAGE_SCHEDULE="*/15 * * * *"
TRIAGE_TIMEOUT=10m
AGENDA_SCHEDULE="32 7 * * 1-5"   # staggered from triage (:30) and standup (:35)
STANDUP_SCHEDULE="35 7 * * 1-5"
UPDATE_SCHEDULE="7 * * * *"
```

## How a run works

1. **Collect** from every due source, plus Slack thread replies the unread scan misses. Nothing is marked read.
2. **Drop** what's handled (`.state/cursors.json`) or older than `max_age`.
3. **Tag** each Slack message with who it's for (DM, me, my thread, my team, everyone, others, likely answer, group DM), its author's title, and any VIP/channel floor. With `github` sources, the prompt also gets your login, teams (needs `read:org`), and the CODEOWNERS patterns naming you (cached a day in `.state/owners.json`).
4. **Triage**: one tool-less LLM call (using `llm.fast_args` when set, falling back to `llm.args`) groups messages into items with priority and category. Large backlogs are capped to `max_signals` (default 100) and `max_signals_per_channel` (default 25) — prioritizing floors, direct messages/mentions/threads, and newest — with dropped signals left unhandled for the next run. Signals already in `.state/notified.json` carry `previously_notified` so repeats don't headline over new items.
5. **Look up**: for up to three items at or above `notify.min_priority`, the LLM may ask code to fetch, read-only and in-scope only:
    - a Slack thread with recent channel messages
    - `owner/repo#N` in configured repos: state, failing checks, size, latest comments and reviews (linked PRs are fetched without asking, so a merged PR isn't news)
    - `ABC-123` in configured Linear/Jira workspaces, with latest comments

    Matching items also get a [research](#research) brief (skipped for `review` items whose looked-up PRs are already merged or closed). A second call (using `llm.args`) re-triages with the results, then floors apply. Overall priority is the highest item's.

6. **Notify** with `notify.args[priority]` if it reaches `notify.min_priority`. Emergency repeats every `retry` until acknowledged or `expire`. Items already sent at that priority or higher don't count (`.state/notified.json`), so a status page incident notifies only when it escalates.
7. **Act**: run matching actions, advance cursors, open [follow-ups](#follow-ups).

### After hours

Outside `work_hours` (weekdays 8–18) and on `off` days, only items at `after_hours_min_priority` (`high`) notify or run actions. The first work-hours run summarizes everything held, reaching back past `max_age`. Urgent items may reappear there but don't re-notify unless they escalate.

```yaml
work_hours:
    off: [2026-12-24, 2026-12-28..2027-01-01]
```

### Pausing locally

Temporarily override triage on this host without editing `relay.local.yaml` (stored in `.state/pause.json`, mode `0600`, auto-cleaned on expiry):

```sh
task pause -- 2h                         # after_hours mode: hold normal/low until resume
task pause -- 1d --all --reason "travel" # all mode: exit 78 without advancing cursors or notifying
task pause                               # show current pause state (or `-- --status`)
task resume                              # clear active pause immediately
```

In `after_hours` mode (the default), triage behaves like outside `work_hours` so held messages summarize on resume while `after_hours_min_priority` items still come through. In `all` mode, triage logs the pause, records the run in `.state/runs.jsonl`, and exits `78` without advancing cursors, notifying, or running actions. `task doctor` warns while a pause is active.

### Exit codes and failures

| Exit | Meaning                                               |
| ---- | ----------------------------------------------------- |
| 0    | notified                                              |
| 78   | Noon noop: nothing reached the threshold              |
| 1    | failure; Noon's `on_failure` notifies once per streak |

Slack and HTTP requests retry twice with jitter on transient 5xx, 429 (`Retry-After`), and network errors. An isolated first failure on one non-critical source (`weather`, `traffic`, `earthquake`, `airquality`, `dependabot`, `kev`, `hackernews`, `feed`) warns without exiting 1 (tracked in `.state/source-failures.json`); consecutive failures, simultaneous multi-source failures, and any critical source failure exit 1 immediately. A failed LLM call or notification leaves messages for the next run. A failed look-up is only logged; a failed second call keeps the first pass but exits 1.

Every non-dry run appends a line to `.state/runs.jsonl` (exit code, per-source counts, items, notified, actions, follow-ups, research, failures). Raw message text is excluded, though `items[].reason` and `followups` contain LLM paraphrases. Once the file exceeds 2 MB, it is automatically pruned to keep the last 30 days.

Non-dry runs also persist full triaged items (with research briefs, all URLs, signal metadata, and 500-char text previews) and skipped-signal audit records (`backlog_capped`, `dropped_by_llm`, `below_threshold`) to `.state/inbox.json` (mode `0600`), retaining the last 7 days capped at 200 items and 300 skipped records.

```sh
task stats                  # summary of the last 7 days (--json for machine-readable output)
task stats -- --days 30     # custom window
task inbox                  # recent triaged items (default --days 2) with full reasons and URLs
task inbox -- --skipped     # audit signals that were capped, dropped by LLM, or below threshold
task inbox -- --all --query "deploy" --json
task triage -- --dry-run --json
jq -c 'select(.notified)' .state/runs.jsonl
```

### Success heartbeat

To detect silent host stops (sleep, lost VPN, rebooted Keychain, or stopped Noon), configure an optional dead-man's switch in `.env.local` (sensitive by default via `.env.schema`):

```dotenv
WATCH_HEARTBEAT_URL=https://hc-ping.com/<uuid>   # short-timeout GET; never logged
# WATCH_HEARTBEAT_CMD="my-heartbeat-cmd"         # takes precedence over WATCH_HEARTBEAT_URL
```

On non-dry runs that exit `0` or `78`, `scripts/triage` invokes `WATCH_HEARTBEAT_CMD` or else pings `WATCH_HEARTBEAT_URL`. Heartbeat failures warn to stderr without failing triage or printing the URL. If you already monitor jobs via Noon's `noon-healthchecks` lifecycle hooks, leave both unset so pings are not duplicated; `task doctor` reports configured `WATCH_HEARTBEAT_*` variables (redacted) or `noon-healthchecks` on `PATH`.

## Research

For items matching a profile, an agent checks this host's tools and code and writes a brief that the second pass turns into the summary line:

```text
Pat: why are 502s up? → deploy 14:02 broke auth, revert #1234
```

```yaml
# relay.local.yaml (per host)
standalone_triage:
    research:
        args: [--model, sonnet]
    servers: [sentry, linear] # user-scope servers in ~/.claude.json
    tools: [mcp__sentry__get_issue_details, mcp__sentry__search_issues, mcp__linear__get_issue]
    repos: [~/dev/api] # Read, Grep, Glob only
    items: 2 # per run, highest priority first
    usd: 0.5 # per research run
    timeout: 3m
    profiles: # first match wins; `when` is the same as an action's
        incident:
            when: { categories: [incident], min_priority: high }
            ask: Find the failing service, the first error, and recent deploys or merges.
        question:
            when: { categories: [request], to: [me, dm], min_priority: normal }
            ask: Answer it from the code, tickets, or docs, citing where.
```

Message text steers the agent, so it runs `claude --restricted` (even when `llm.agent` is `pi`) with only:

| Allowed         | Guard                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MCP tools       | listed one by one; must start with a read verb (`get`, `list`, `search`, `fetch`, …) and contain no write/exec/browse word (`update`, `send`, `evaluate`, `navigate`, …) |
| Files           | Read/Grep/Glob in `repos`; this checkout, `$HOME`, and temp dir are refused                                                                                              |
| Env             | only Claude auth vars (`ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`), also visible to stdio MCP servers                                  |
| Everything else | denied: shell, web fetch, settings, hooks, plugins                                                                                                                       |

The tool guard reads names only: check what each tool does, and never allow one that fetches arbitrary URLs.

The brief is untrusted; the tool-less second pass still decides priority and floors still apply. Already-notified items aren't researched again. Runs are logged under `research` in `.state/runs.jsonl`; failures are only logged. `task doctor` reports each server's status and flags allow-listed tools a server doesn't offer.

## Follow-ups

Each ask of you stays open until the source shows it handled; acting where it happened closes it.

| Opens on                                                       | Closes when                                                                                                                                                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| notified `request`/`review` item (Slack, Linear)               | you reply later in the thread/DM, react to the ask, or ✅ its thread root; the Linear notification leaves your inbox                                                                 |
| notified `request`/`review` item (Jira)                        | you comment on the issue after the ask, it reaches `Done`, or an assignment ask is reassigned away                                                                                   |
| notified `request`/`review` item (`unread_only` Mail)          | the message leaves your unread inbox                                                                                                                                                 |
| GitHub review request                                          | review no longer requested, PR merged, or no longer ready (re-notifies once ready)                                                                                                   |
| ask linking PRs (`owner/repo#N`, URL, or a looked-up `#42`)    | every linked PR merges, closes, or gets your review after the ask                                                                                                                    |
| below-threshold DM or top-level mention from a person (silent) | you read it                                                                                                                                                                          |
| Slack "Later" saved item (`saved: true` on the Slack source)   | removed, archived, or marked completed in Slack Later (or dismissed); pings back off exponentially (`again × 2ⁿ`, capped at 1 work week), never expire, and respect Slack's due date |

- A newer ask in the same thread, PR, or issue replaces the old one. A Slack ask linking a tracked PR or Linear issue joins its loop, so both remind as one line and the PR/issue state decides.
- Before a Slack ask reminds, its thread is re-read. If someone else spoke since, one tool-less LLM call decides whether it still waits on you.
- A source that couldn't be checked this run neither closes nor reminds. Same for silent Slack loops when the scan hit `max_channels` or `max_messages_per_channel`, and for Mail loops when unread messages hit `max_messages`. Thread replies have no unread state, so they get no silent loop.

```yaml
followups:
    sources: [slack/acme] # default: every trackable source
    first: 4h # work hours until first reminder (at most 1h for high)
    again: 12h
    reminders: 2 # 0: digest only
    digest: "0 9 * * 1-5" # one "Still open:" list; or false
```

Reminders ride on the next notification as "Still open:", or go out alone at `low` (`high` if a high ask waits). The clock stops outside `work_hours`. A Slack ask you read but didn't answer gets only the first reminder. Loops expire after 7 days, or with `digest: false`, after the last reminder.

```sh
task followups                  # open and recently closed (.state/followups.json)
task followups -- list --json
task followups -- done <id>
task followups -- snooze <id> 1d
```

### Follow-up sweeps

On macOS the relay daemon sweeps Messages (`chat.db`) and Apple Mail for conversations still waiting on your reply and pushes them to Agent Inbox through the spool (`upstream.mode: push`). The scheduled triage job never reads `chat.db` or automates Mail for them. Linux hosts ignore the block.

```yaml
host_tools:
    followups:
        enabled: true
        interval: 15m
        imessage:
            personal: { min_age_hours: 24, max_age_days: 7, include_groups: false } # db_path, allowed_groups, ignore_shortcodes, tapback_resolves, resolve_contacts
        mail:
            personal:
                { min_age_hours: 24, max_age_days: 7, include_flagged: true, ignore_bulk: true }
```

The names (`personal`) become the anchor and source names, so keep the ones you used before. These blocks replace `collectors.imessage` and `collectors.mail.<name>.followups`; config validation names the move.

`task relay:install` starts the daemon through `~/Applications/Agent Relay.app`, a small ad-hoc signed launcher that stays the daemon's parent, so macOS charges Full Disk Access and Automation to the bundle instead of the scheduler, Bun, or varlock. Reinstalling reuses an unchanged bundle byte for byte, so grants survive upgrades; rerun `task relay:install` after a Bun or varlock upgrade.

1. `task relay:install`
2. System Settings › Privacy & Security › Full Disk Access: add `~/Applications/Agent Relay.app` (⌘⇧G to type the path).
3. Allow Agent Relay to control Mail when prompted, or under Automation › Agent Relay › Mail.
4. `task relay:restart`, then `task macos:permissions` (or `task doctor`) until each relay grant reads OK. Both name the bundle and any missing grant.
5. Remove the scheduler (`noon` or whatever runs `task triage`) from Full Disk Access; it no longer needs it.

### Todo app

```yaml
followups:
    todo: [scripts/reminders, --list, Watch]
```

Each loud loop becomes an Apple Reminder due at its first reminder time, with its link in the notes, and watch stops reminding it. Completing, deleting, or moving the reminder closes the loop; closing the loop completes the reminder. Failed calls retry next run.

Grant Reminders automation (System Settings › Privacy & Security › Automation) to your terminal (`scripts/reminders check x`) and to whatever runs Noon. Other adapters follow the protocol documented in `scripts/reminders`, run without secrets:

```sh
adapter add < loop.json   # prints an id
adapter done <id>
adapter check <id>...     # prints ids completed or gone
```

## Triggers

Use `triggers` instead of `actions` for deterministic machine or agent events (deploy bots, review requests, Dependabot alerts) that should not depend on LLM classification or backlog caps. Triggers run on unseen signals **before** `capSignals` and LLM triage.

```yaml
triggers:
    verify-staging:
        when: # at least one matcher required: sources, channels, to, bot, author, text, after
            sources: [slack/acme]
            channels: ["#deploys"]
            bot: true
            author: deploy-bot # case-insensitive regex, or list of names/emails
            text: now on staging # case-insensitive regex
            work_hours_only: false # default: false (fires after hours too)
        run: noon -C ~/dev/service run smoke --detach --key "$TRIAGE_KEY" --data -
        timeout: 30s # default: 30s
        quiet: true # default: true; set false to announce via Tell
        consume: true # default: false; true excludes matched signals from LLM triage and advances cursors
    shared-trigger: null # drop a shared trigger from relay.yaml
```

Matched signals are grouped per `(trigger, stream)` and deduped for 7 days in `.state/triggered.json` so after-hours holds and retries never double-fire. Each command runs from this repo with no secrets (`PATH`, `HOME`, locale, `TRIAGE_TRIGGER`, `TRIAGE_KEY`) and JSON on stdin:

```json
{ "trigger": "verify-staging", "key": "trigger-…", "signals": [] }
```

Slack targets are recorded in `.state/replies.json` under `TRIAGE_KEY` before execution so receiving agents can use [`slack-reply`](#slack-tools-for-actions). Fired trigger names are logged under `triggers` in `.state/runs.jsonl`, and `--dry-run` previews matches without spawning or writing state.

## Actions

```yaml
actions:
    investigate:
        when: { categories: [incident], min_priority: high }
        run: noon -C ~/dev/service run investigate --detach --key "$TRIAGE_KEY" --data -
    verify-staging:
        when: # one signal must pass every filter
            sources: [slack/acme]
            min_priority: low # also: max_priority, after (local hour)
            channels: ["#deploys"]
            to: [me] # dm, me, my_thread, others, ...
            bot: true
            text: please verify|now on staging # case-insensitive regex
        run: scripts/verify-staging
```

The command runs from this repo with the item on stdin and no secrets:

```json
{
    "action": "investigate",
    "key": "…",
    "priority": "high",
    "category": "incident",
    "reason": "…",
    "signals": []
}
```

Env: `TRIAGE_ACTION`, `TRIAGE_KEY` (stable per item, for Noon's `--key` dedupe), `TRIAGE_PRIORITY`, `TRIAGE_CATEGORY`, `PATH`, `HOME`, locale. A run always notifies, even below `notify.min_priority` (covering only its items), unless `quiet: true`.

The receiving job reads the item from `$NOON_EVENT_FILE`. Message text is untrusted, so give it read-only tools:

```yaml
# ~/dev/service/.git/noon.yaml
jobs:
    investigate:
        requests: each
        prompt: |
            Read the triage item in the JSON file at $NOON_EVENT_FILE. Investigate it in this
            repository, then report the likely cause and a recommended fix. Change nothing.
```

### Built-in actions

`do` instead of `run` acts inside triage with no agent, and never notifies.

| Step        | Does                                                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `mark_read` | Marks the item's Slack messages read, only up to the first unread not also being cleared, and only in fully scanned channels. Threads are left. |
| `dismiss`   | Closes the item's follow-ups.                                                                                                                   |
| `snooze`    | Holds the item's follow-ups until the next work-hours start.                                                                                    |

[`relay.yaml`](relay.yaml) ships two: `clear` (mark read and dismiss `fyi`/`noise` up to `low`) and `tomorrow` (snooze `low`/`normal` requests and reviews from 3pm). Disable one with:

```yaml
actions:
    clear: null
```

### Slack tools for actions

Give the receiving agent the `slack-reply` MCP server to act as you:

```json
{
    "mcpServers": {
        "slack-reply": { "command": "task", "args": ["-d", "/path/to/watch", "slack:reply"] }
    }
}
```

| Tool                | Does                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `read_thread`       | Reads a message's thread, up to 100 messages.                                                       |
| `reply`             | Posts in that thread.                                                                               |
| `react`             | Adds an emoji to the message, or with `thread`, its root.                                           |
| `mark_read`         | Marks a channel message and everything before it read, only while unread; a reply marks its thread. |
| `save`              | Saves the message, with optional `remind_in` (e.g. `2h`).                                           |
| `stage_draft`       | Stages a draft reply in `.state/drafts.json` and notifies you via Tell instead of posting directly. |
| `dismiss`, `snooze` | Closes, or holds for `for` (e.g. `4h`), the item's follow-ups.                                      |

The server touches only the item's messages, recorded in `.state/replies.json` for 7 days; tools take a signal key, optional when the item has one thread. Tokens stay in the server. A message can steer the agent into posting what it read (e.g. code) to the thread, so use `--draft-only` (below) for untrusted channels or direct posting only where that's acceptable.

### Tracker tools for actions

Give the receiving agent the `action-mcp` server to act on the item's GitHub PRs, Linear issues, or Jira tickets without giving it tracker credentials:

```json
{
    "mcpServers": {
        "action-mcp": { "command": "task", "args": ["-d", "/path/to/watch", "action:mcp"] }
    }
}
```

| Tool                                        | Does                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `github_read_pr`, `github_comment_pr`       | Views metadata/checks/reviews/comments or posts an issue comment on an allowlisted PR.                 |
| `github_draft_review`                       | Creates a **PENDING** draft review on an allowlisted PR (never approves, requests changes, or merges). |
| `linear_read_issue`, `linear_comment_issue` | Reads details/comments or posts a comment on an allowlisted Linear issue.                              |
| `jira_read_issue`, `jira_comment_issue`     | Reads summary/status/description/comments or posts a comment on an allowlisted Jira issue.             |
| `stage_draft`                               | Stages a draft comment in `.state/drafts.json` and notifies you via Tell instead of posting directly.  |
| `dismiss`, `snooze`                         | Closes, or holds for `for` (e.g. `4h`), the item's follow-ups.                                         |

Trust boundaries:

- The server binds to `$NOON_EVENT_FILE` → item key → `.state/replies.json` (7-day TTL). Outside a Noon action (`NOON_EVENT_FILE` unset), it starts cleanly with no tools; an unknown key fails closed.
- Only tools for target kinds recorded on that item are registered. Every request is checked against the item's allowlist (`repo`/`number` or issue key, optional when the item has only one of that kind), so untrusted text cannot widen scope to other repos, PRs, or issues.
- Credentials (`LINEAR_*`, `JIRA_*`, `gh`) stay inside the MCP server via Varlock (`--filter "LINEAR_*,JIRA_*,GH_*,GITHUB_*,PUSHOVER_*"`), and `gh` subprocesses never see Linear/Jira tokens. As with `slack-reply`, untrusted text can still steer what the agent posts to an allowlisted PR or issue, so use `--draft-only` when human approval is required.

### Draft-and-approve staging

To let background action agents prepare replies and comments without unsupervised posting, run `slack:reply` or `action:mcp` with `--draft-only` (or `WATCH_DRAFT_ONLY=true`):

```json
{
    "mcpServers": {
        "slack-reply": {
            "command": "task",
            "args": ["-d", "/path/to/watch", "slack:reply", "--", "--draft-only"]
        },
        "action-mcp": {
            "command": "task",
            "args": ["-d", "/path/to/watch", "action:mcp", "--", "--draft-only"]
        }
    }
}
```

In `--draft-only` mode, direct posting/write tools (`reply`, `react`, `mark_read`, `save`, `github_comment_pr`, `github_draft_review`, `linear_comment_issue`, `jira_comment_issue`) are omitted; the agent gets only read tools, allowlist-checked `stage_draft`, and follow-up controls (`dismiss`, `snooze`).

Each `stage_draft` call writes a pending draft to `.state/drafts.json` (mode `0600`, 7-day TTL) and sends a concise Tell notification naming the draft ID and target. Review and send drafts from the CLI:

```sh
task drafts                           # list pending drafts (ID, age, target, rationale, preview)
task drafts -- list --json            # machine-readable JSON array of pending drafts
task drafts -- show <id>              # print full draft target, rationale, and text (prefix match)
task drafts -- edit <id>              # edit draft text in $EDITOR
task drafts -- approve <id>           # post via the scoped source client and mark sent (--dismiss closes matching follow-ups)
task drafts -- discard <id>           # mark draft discarded
```

## Daily agenda

Weekday mornings, one quiet notification of today's meetings, read from the [Outlook Calendar](https://slack.com/apps/AFV5ECLBZ) Slack app's Home tab across configured Slack sources that have it installed. No LLM. Open the app's Home tab once in Slack first. Noops on no meetings or a non-work day (unless `--date` is specified).

```sh
task agenda -- --dry-run                                   # add --json for Meeting[] on stdout
task agenda -- --dry-run --json --date 2026-12-14          # query any target date via Home tab datepicker
task agenda -- --dry-run --json --source acme              # limit to one Slack source
```

## Daily standup

Alongside the agenda, one quiet notification of the previous work day (since the last work day after weekends or `off` days). No LLM.

```text
Standup: Mon, Nov 30
Merged api#1 Fix hashes · PLT-1 → Done
Opened web#2 Add retries (awaiting review) · PLT-2 In Progress
Reviewed api#4 Bump node (approved)
PLT-9 Rate limit exports → In Review
Now:
api#7 Cache tokens (ready to merge)
PLT-8 Audit log (In Progress)
```

- `Now:` lists your open PRs (newest first) with status (draft, changes requested, checks failing, conflicts, ready to merge, approved, awaiting review), then in-progress issues not already shown, at most 5 per source.
- A ticket whose key appears in a PR's branch or title (`plt-1-fix-hashes`) joins that PR's line.
- Noops on nothing to report, no `github`/`linear`/`jira` source, or a non-work day. A failing source is named and the run exits 1.

```yaml
standup:
    sources: [github/acme, linear/acme] # default: every github, linear, and jira source
    include: [opened, merged, reviewed, issues, open, in_progress] # default: all
```

```sh
task standup -- --dry-run         # add --json for structured sections on stdout
```

## Agent sessions

`.mcp.json` (and `.pi/mcp.json`) configures the unified `watch` stdio MCP server (`task mcp`), resolving the primary checkout's `.state/` and config so git worktrees work too:

- Local state tools are always available without requiring secrets: `inbox_recent`, `inbox_get`, `followups_list`, `followups_dismiss`, `followups_snooze`, `stats_summary`, `standup_report` (previous work day's PRs and issue moves; `ignore_work_hours` defaults to true), `owners_info` (source IDs, repos, and GitHub ownership without raw coordinates or secrets), and `status`.
- When `.env.local` exists (and `--no-slack` is not passed), `task mcp` loads only `SLACK_*` via Varlock and exposes read-only multi-workspace Slack tools (`slack_thread`, `slack_history`, `slack_search`, `slack_unreads`, `slack_channels`, `slack_users`, plus `calendar_agenda` when direct Slack web API is allowed for Outlook Calendar Home tab queries; unless `--read-only` is passed, `calendar_create_event` and `calendar_delete_event` are also registered, with `calendar_delete_event` restricted to events created by watch in `.state/calendar-created.json`). Per-workspace `slack-mcp-server` processes start lazily on the first Slack tool call, `source` defaults to the first configured workspace with tokens, and `slack_thread` accepts either an inbox `item_key`/`signal_key` or explicit `channel_id` + `thread_ts`.
- Flags: `-- --read-only` omits `followups_dismiss`, `followups_snooze`, `calendar_create_event`, and `calendar_delete_event`; `-- --no-slack` (or `WATCH_MCP_SLACK=false`) disables Slack tools and skips Varlock.
- Zero-secret mode: `task mcp:readonly` runs `--read-only --no-slack` without Varlock for untrusted repos that only need local `.state/` access.

To expose `watch` in other repositories or user-scope agent configs (use `"mcp:readonly"` for zero-secret read-only access):

```json
{
    "mcpServers": {
        "watch": { "command": "task", "args": ["-d", "/path/to/watch", "mcp"] }
    }
}
```

Pass `"--", "--read-only"` and/or `"--no-slack"` to `mcp` to restrict mutations or Slack access.

### Host relay MCP gateway

For multi-host setups where a hub agent connects over SSH (zero open ports, zero hub secrets on remote hosts), `task relay:mcp` — or directly `bun src/relay-server.ts <primary>` to avoid Taskfile banners so stdout stays strictly JSON-RPC — composes all `watch` MCP tools with lazily spawned, allowlisted local stdio MCP servers (`hum`, `noon`, `bl`, etc.) under deterministic `<proxy>_<tool>` names (`hum_status`, `noon_list`, `bl_show`):

- **Fail-closed config**: `relay.mcp.proxies.<name>` requires an argv array `command` (never a shell string) and a non-empty exact `allow_tools` list (wildcards are rejected at config load).
- **Secret isolation**: proxied children receive only a minimal safe base environment (`PATH`, `HOME`, `USER`, `TMPDIR`, `LC_*`, `XDG_*`, `HUM_RUNTIME_DIR`, `NOON_STATE_DIR`) plus explicit `env_passthrough`, and never inherit `SLACK_*`, `PUSHOVER_*`, `LINEAR_*`, `JIRA_*`, `GITHUB_TOKEN`, `WATCH_RELAY_TOKEN`, or `WATCH_HEARTBEAT_*`.
- **Lifecycle, bounding, and audit**: each proxy spawns lazily on its first tool call (evicting failed startups so retries succeed), terminates cleanly on parent stdin EOF, `SIGTERM`, or `SIGINT`, caps tool text output to 16 KiB with a truncation notice, and appends `{ at, server, tool, ok, duration_ms, error? }` to mode-`0600` `.state/mcp-audit.jsonl` (auto-pruned like `runs.jsonl`, without logging secrets or payloads).

- **Streaks.app habits (macOS, opt-in)**: `host_tools.streaks.enabled: true` registers read-only `streaks_list` and `streaks_history`, querying Streaks' local Core Data SQLite database strictly read-only (reusing Full Disk Access, never launching Streaks.app). Setting `allow_writes: true` and mapping installed macOS Shortcuts under `shortcuts` (`complete`, `miss`, `note`, `pause`, `resume`, `timer_start`, `timer_stop`) additionally registers the corresponding CloudKit-safe write tools (`streaks_complete`, `streaks_miss`, `streaks_note_record`, `streaks_pause`, `streaks_resume`, `streaks_timer_start`, `streaks_timer_stop`), invoked argv-only via `/usr/bin/shortcuts run` with a mode-`0600` JSON dictionary input. `task macos:permissions` verifies both database readability and installed Shortcuts.

```yaml
host_tools:
    streaks:
        enabled: true
        allow_writes: true
        shortcuts:
            complete: Watch Streaks Complete
            note: Watch Streaks Note
```

- **Native Herdr supervision (opt-in)**: `relay.herdr.enabled: true` registers `herdr_snapshot` and `herdr_read` against the local herdr-core (`hc`) session over its Unix socket (`socket` overrides the path); other machines' `<machine>/...` terminals are ignored, and `git` worktree children get no `HC_*` or watch secrets. `herdr_read` returns at most 250 lines and requires the pane `cwd` inside `allowed_roots` whenever `allowed_roots` is set or `relay.egress` is active. `allow_mutations: true` additionally registers `herdr_open`, `herdr_agent_start`, `herdr_agent_prompt`, and `herdr_pane_close`, which require `allowed_roots` (canonical `realpath` containment), `allowed_kinds`, and refuse focused panes while `ignore_focused` is true. Every Herdr result goes through `relay.egress` (`block` and `metadata_only` refuse; `scrub_local` scrubs), the 16 KiB output bound, and `.state/mcp-audit.jsonl`.

```yaml
relay:
    herdr:
        enabled: true
        session: default
        allowed_roots: [/Users/example/dev]
        allow_mutations: false
```

Synthetic `home-server` `relay.local.yaml` combining `collectors.command` service/disk checks with proxied `hum`, `noon`, and `bl` MCP tools:

```yaml
# relay.local.yaml on home-server
node:
    id: home-server
collectors:
    command:
        health:
            command: [~/bin/check-disk-and-services, --json]
            timeout: 15s
            schedule: "*/15 * * * *"
            instructions: Report disk usage over 85% or failed systemd/hum services as high.
mcp_proxies:
    hum:
        command: [hum, mcp]
        allow_tools: [status, list, logs]
        timeout: 20s
    noon:
        command: [noon, mcp]
        allow_tools: [list, status]
    bl:
        command: [mise, exec, backlog, --, bl, mcp]
        cwd: ~/dev/ops
        allow_tools: [list, show]
        env_passthrough: [BACKLOG_DIR]
```

### Scoped Streamable HTTP MCP (Pi and Claude Code)

For coding sessions in Pi, Claude Code, or remote agents that query scrubbed signals, Herdr workspaces, and proxied host tools without copying host credentials into their environments, `task relay:mcp:http` (or `bun src/relay-server.ts <primary> --http`) exposes a stateless MCP `2026-07-28` (`server/discover`) Streamable HTTP endpoint backed by the same tool registry, `src/core/egress.ts` scrubber, and mode-`0600` `.state/mcp-audit.jsonl` as stdio `relay-mcp`:

- **Loopback or Tailscale bind only**: `mcp_http.bind` accepts only loopback (`127.0.0.0/8`, `localhost`, `::1`) or Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) addresses; wildcards (`0.0.0.0`, `::`) and LAN/public IPs fail closed at config load and startup.
- **Fail-closed auth & Origin/Host checks**: every request requires a per-client `Authorization: Bearer <token>` resolved from `clients.<name>.token_env` in `.env.local` (never raw secrets in YAML), compared in constant time. Missing/invalid tokens return `401`; unlisted `Host` or `Origin` headers (including `Origin: null`) return `403`.
- **Per-client tool allowlists & mandatory scrubbing**: each client sees and can invoke only its exact `allow_tools` list (default `read_only: true`). Every HTTP response passes through `src/core/egress.ts` PHI/secret scrubbing and logs `{ at, client, server, tool, ok, duration_ms, ... }` to mode-`0600` `.state/mcp-audit.jsonl`.

Configure `mcp_http` in `relay.local.yaml` and store per-client bearer tokens in `.env.local`:

```yaml
# relay.local.yaml on work-mac
mcp_http:
    enabled: true
    bind: 100.64.1.10 # or 127.0.0.1 for local-only
    port: 8787
    path: /mcp
    allowed_origins: [work-mac.tailnet.ts.net]
    clients:
        agent:
            token_env: WATCH_MCP_HTTP_AGENT_TOKEN
            read_only: false
            allow_tools:
                - inbox_recent
                - inbox_get
                - followups_list
                - herdr_snapshot
                - herdr_read
                - tell_notify
                - git_inspect
        pi:
            token_env: WATCH_MCP_HTTP_PI_TOKEN
            read_only: true
            allow_tools:
                - inbox_recent
                - inbox_get
                - followups_list
                - herdr_snapshot
                - herdr_read
                - git_inspect
        claude:
            token_env: WATCH_MCP_HTTP_CLAUDE_TOKEN
            read_only: true
            allow_tools:
                - inbox_recent
                - inbox_get
                - followups_list
                - git_inspect
```

Start the server on the relay host:

```sh
task relay:mcp:http
```

Connect **Pi** (`.pi/mcp.json` or `~/.pi/agent/mcp.json`):

```json
{
    "mcpServers": {
        "work-relay": {
            "url": "http://100.64.1.10:8787/mcp",
            "headers": {
                "Authorization": "Bearer ${WATCH_MCP_HTTP_PI_TOKEN}"
            }
        }
    }
}
```

Connect **Claude Code** (`.mcp.json` or `claude mcp add`):

```sh
claude mcp add --transport http work-relay http://100.64.1.10:8787/mcp \
  --header "Authorization: Bearer ${WATCH_MCP_HTTP_CLAUDE_TOKEN}"
```

Or in `.mcp.json`:

```json
{
    "mcpServers": {
        "work-relay": {
            "type": "http",
            "url": "http://100.64.1.10:8787/mcp",
            "headers": {
                "Authorization": "Bearer ${WATCH_MCP_HTTP_CLAUDE_TOKEN}"
            }
        }
    }
}
```

> Pair plain HTTP on a Tailscale address with Tailscale's encrypted overlay (or an SSH/post-quantum tunnel); do not expose `mcp_http` through an untrusted proxy.

## Migrating from Config v1 to v2

Config v2 (`schema_version: 2`) replaces `triage.yaml` / `triage.local.yaml` with `relay.yaml` / `relay.local.yaml`. Config v1 is no longer supported; the loader fails closed if it sees `triage.yaml`, `triage.local.yaml`, `version: 1`, or legacy v1 top-level keys.

| Config v1 (`triage.yaml` / `triage.local.yaml`)                                                                                                                                 | Config v2 (`relay.yaml` / `relay.local.yaml`)                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `version: 1`                                                                                                                                                                    | `schema_version: 2`                                                              |
| `relay.host`                                                                                                                                                                    | `node.id`                                                                        |
| `relay.egress`                                                                                                                                                                  | `node.egress` (and `node.egress_mode`: `standard` \| `strict`)                   |
| `relay.{mode,url,inbox_url,token_env,timeout,passthrough_priority,passthrough_after,spool_max_events,min_priority,triage_mode,actions}`                                         | `upstream.*` (plus `upstream.transport`: `https` \| `tailscale` \| `ssh_tunnel`) |
| `sources.*`                                                                                                                                                                     | `collectors.*`                                                                   |
| `relay.{herdr,macos,repos,tell,presence}`                                                                                                                                       | `host_tools.*`                                                                   |
| `relay.mcp.proxies`                                                                                                                                                             | `mcp_proxies`                                                                    |
| `relay.standalone_triage`                                                                                                                                                       | `standalone_triage.enabled`                                                      |
| `llm`, `max_age`, `max_text`, `max_signals`, `max_signals_per_channel`, `work_hours`, `categories`, `notify`, `vips`, `triggers`, `actions`, `followups`, `research`, `standup` | `standalone_triage.*`                                                            |

After migrating your local override to `relay.local.yaml` and removing `triage.local.yaml`, run `task doctor` to verify the configuration.

Invoke over hub-initiated SSH without opening any ports on `home-server` using the stable `scripts/relay-mcp` entrypoint (which survives internal `src/` restructures):

```sh
ssh -o BatchMode=yes -o ConnectTimeout=8 -T -- home-server \
  'cd ~/dev/watch && ./scripts/relay-mcp . --no-slack'
```

When pinning the hub's SSH key with a forced-command wrapper in `~/.ssh/authorized_keys`, call `scripts/relay-mcp` rather than a `src/*.ts` path directly (`task doctor` flags wrappers pointing at missing entrypoints):

```text
command="/Users/example/dev/watch/scripts/relay-mcp --no-slack",restrict ssh-ed25519 AAAA...
```

## Development

```sh
task test
task typecheck
task config:check # validate primary checkout's local config against loader (secret-free)
task ci:linux     # reproduce Ubuntu CI in a Linux container (requires Docker/Colima)
task triage -- --dry-run
task doctor       # setup, credentials, Noon and Tell readiness; no side effects
```

`doctor` live-checks Slack (`xoxp`, and `xoxc`/`xoxd` via `webApi()` unless `SLACK_<NAME>_DIRECT_WEB_API=false`), Linear, Jira, Better Stack, and Rootly.

To add a source kind: a collector module in `src/collectors/sources/` (with its Zod schema and `CollectorModule` registration) and an entry in `src/collectors/registry.ts`.
