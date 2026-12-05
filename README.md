# watch

Watch noisy stuff and only get summaries about the important things.

A [Noon](https://github.com/brettinternet/noon) job collects signals from each configured source — unread Slack messages through [slack-mcp-server](https://github.com/korotovsky/slack-mcp-server), recently merged or ready-to-merge GitHub PRs through `gh`, Linear and Jira asks from teammates, severe weather and traffic near you, and top news — then Claude or Pi groups and prioritizes them, [Tell](https://github.com/brettinternet/tell) sends one Pushover notification at the matching priority, and optional actions run for matching items, such as starting an agent to investigate an incident.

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

Each clone is configured separately:

1. Run `task init` to install tools and dependencies, create `.env.local` and `triage.local.yaml`, and install hooks.
2. Add each Slack workspace's tokens. From the signed-in macOS desktop app, `task setup:slack -- acme` extracts the stealth `xoxc`/`xoxd` tokens into `.env.local` (`acme` sets the `SLACK_ACME_` prefix and picks the signed-in workspace whose team name or URL contains it; pass `--workspace <name>` when it doesn't match). It may ask once for Keychain access. See [token automation](#token-automation) for how it works. Then add your Pushover credentials:

    ```dotenv
    PUSHOVER_TOKEN=...
    PUSHOVER_USER=...
    ```

    For a `linear` or `jira` source, add its API credentials under the same per-source prefix: `LINEAR_<NAME>_API_KEY` (a [personal API key](https://linear.app/settings/account/security)), or `JIRA_<NAME>_EMAIL` and `JIRA_<NAME>_API_TOKEN` (an [Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens)).

    Any `SLACK_ACME_*` key reaches only that workspace's server, remapped to `SLACK_MCP_*`.

3. Edit `triage.local.yaml` (scaffolded from [`triage.example.yaml`](triage.example.yaml)) to list your sources:

    ```yaml
    llm:
        agent: pi # default: claude
        args: [--model, sonnet]
    sources:
        slack:
            acme: {}
            side: { channel_types: dm, mentions_only: true }
        github:
            acme: { repos: [acme/api, acme/web] }
        linear:
            acme: {}
        jira:
            acme: { url: https://acme.atlassian.net }
    ```

4. Run `task setup:tell` to route this clone's notifications to Pushover in `.git/tell.yaml`.
5. Run `task triage -- --dry-run` to preview a run without notifying, running actions, or recording anything. The first run against a large workspace is slow while the user and channel caches sync.
6. Run `noon enable` to schedule triage, the weekday [`agenda`](#daily-agenda) and [`standup`](#daily-standup), and the hourly `update` job, which fast-forwards this checkout, installs dependencies, and notifies when `noon.yaml` changed and needs `noon enable` again. Both jobs notify once when they start failing. The Noon service's `PATH` must include `mise`, the agent CLI, and `gh`.

## Sources

Sources are grouped by kind, then keyed by a name such as the workspace's. The name sets the source's env prefix (`SLACK_<NAME>_`, `LINEAR_<NAME>_`, `JIRA_<NAME>_`), so keep it to lowercase letters and digits. Names are unique per kind, and elsewhere a source is `kind/name`, e.g. `slack/acme` in `actions.<name>.when.sources`.

| Kind         | Fields                                                                                                                                                                                                                                             | Produces                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `slack`      | `url` (workspace URL, enables message links), `channel_types` (`all`/`dm`/`group_dm`/`partner`/`internal`), `mentions_only`, `thread_mentions` (default true), `max_channels`, `max_messages_per_channel`, `exclude_channels`, `priority_channels` | unread messages, thread replies that mention you or are in your threads                                                             |
| `github`     | `repos: [owner/repo, …]`, `author` (default `@me`), `events` (`merged`, `ready`, `review`; default `[merged]`)                                                                                                                                     | PRs merged within `max_age`, open PRs whose required checks and reviews all pass, and PRs requesting your review directly, via `gh` |
| `linear`     | none                                                                                                                                                                                                                                               | unread inbox assignments, mentions, and comments                                                                                    |
| `jira`       | `url` (Jira Cloud site)                                                                                                                                                                                                                            | comments and assignments on issues you follow                                                                                       |
| `mail`       | `client` (`apple` or `outlook`), `unread_only` (default true), `max_messages` (default 30); `outlook` also takes `url` (signed-in tab) and `cdp` (DevTools endpoint)                                                                               | inbox messages: `apple` from Mail.app's accounts locally, `outlook` from the inbox open in a signed-in Chrome                       |
| `weather`    | `lat`, `lon`                                                                                                                                                                                                                                       | NWS warnings at that point that are severe or extreme, observed or likely, and happening now or expected (US only)                  |
| `traffic`    | `url` (a 511 site with the IBI developer API), `areas: [{ lat, lon, km }]` (`km` default 10)                                                                                                                                                       | crashes, incidents, and closures that have started, block every lane or are rated Major, and touch an area; no roadwork             |
| `earthquake` | `lat`, `lon`, `km` (default 150), `min_magnitude` (default 4)                                                                                                                                                                                      | USGS earthquakes within `km`                                                                                                        |
| `airquality` | `lat`, `lon`                                                                                                                                                                                                                                       | each local day, today or tomorrow, whose Open-Meteo US AQI forecast reaches unhealthy (151), once                                   |
| `dependabot` | `owners: [login, …]` (users or orgs)                                                                                                                                                                                                               | new critical and high Dependabot alerts on their active, non-fork repos, via `gh`                                                   |
| `kev`        | `match: [text, …]`                                                                                                                                                                                                                                 | CISA Known Exploited Vulnerabilities whose vendor or product contains a match                                                       |
| `hackernews` | `min_points` (default 1000)                                                                                                                                                                                                                        | stories posted within `max_age` with at least that many points                                                                      |
| `feed`       | `url` (RSS or Atom)                                                                                                                                                                                                                                | new items; the LLM keeps only major news                                                                                            |

Location sources hold coordinates, so configure them only in `triage.local.yaml`. A `traffic` source reads `TRAFFIC_<NAME>_API_KEY`, a developer key from the 511 site. Each story, traffic event, earthquake, alert, and vulnerability has its own cursor, so one that crosses the threshold late still arrives, once; cursors older than the collection window are pruned.

Linear and Jira keep only what a teammate asked of you, so tracker traffic that mirrors GitHub or Slack, which you watch directly, stays out:

- `linear` reads your [inbox](https://linear.app/docs/inbox) and keeps unread, unsnoozed notifications in the assignments, mentions, and comments categories. It drops any caused by an integration, bot, or synced external user, so GitHub PR, review, and status events and synced GitHub or Slack comments never reach triage.
- `jira` searches issues updated since the last run that you're assigned, reported, or watch. It keeps comments that mention you or land on an issue you're assigned or reported, plus assignments to you. App users (Automation, GitHub for Jira) and your own activity are dropped. Mentions on issues you don't watch are missed, since Jira has no public notifications API.

A `mail` source reads your inbox through one of two clients, so each host watches whichever mail it already has signed in. No credentials are stored for either; both read what you're already logged into.

- `client: apple` reads Mail.app's unified inbox (all accounts) locally through `scripts/mail-apple`, a read-only JXA script, the way `scripts/reminders` drives Reminders. The sender's address becomes the signal's email, so `vips` match. The first run may prompt once for Mail automation access.
- `client: outlook` reads the inbox rendered in a Chrome already signed in to Outlook on the web. It finds the open Outlook tab (the configured `url`, or any Outlook web host — `outlook.office.com` redirects to `outlook.cloud.microsoft` once signed in) over the DevTools protocol at `cdp` and reads the visible rows, so it handles no credentials; when that tab isn't open it collects nothing. Start Chrome with the endpoint exposed and keep Outlook open there:

    ```sh
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
      --remote-debugging-port=9222 --user-data-dir="$HOME/.watch-chrome"
    ```

    Because it reads the on-screen list, the Outlook client has limits the others don't: it sees only rows currently rendered (roughly the visible inbox, capped at `max_messages`), it can't read the sender's address so `vips` can't match it, and it depends on Outlook's DOM, so a web redesign can require tuning the reader in `src/sources/mail.ts`. Message times come from the row labels; one that can't be parsed falls back to the collection time and may notify twice. It won't run unattended unless that Chrome stays open and signed in.

### Instructions and schedules

Every source also accepts `instructions` and `schedule`:

```yaml
# triage.local.yaml
sources:
    feed:
        rust:
            url: https://blog.rust-lang.org/feed.xml
            instructions: Releases and security advisories are normal; skip everything else.
            schedule: "0 9 * * 1-5"
```

`instructions` tells the LLM what to look for in that source's signals and overrides the prompt's defaults for them. They come from your config, so they are trusted, unlike message text.

`schedule` is a cron expression in local time. Without one, a source is collected every triage run. With one, it is collected at the first triage run after each occurrence, so precision is limited by `TRIAGE_SCHEDULE`, and a missed occurrence catches up on wake. A scheduled source reaches back to its last collection even past `max_age`, so a daily or weekly digest misses nothing. Collection times live in `.state/collected.json`; after-hours runs track theirs separately in `.state/after-hours-collected.json`, so the next work-hours run still collects anything held overnight.

## VIPs and priority channels

```yaml
# triage.local.yaml
vips:
    sam@acme.com: high
    pat@acme.com: # empty means normal
sources:
    slack:
        acme: { priority_channels: { incidents: high, deploys: normal } }
```

A message from a VIP, matched by email in any source, or in a priority channel always reaches the summary at no less than the set priority (`low`, `normal`, or `high`). The code enforces this after the LLM, which is also told about it: an item rated lower is raised, and a message the LLM skipped becomes its own item. Raised items count toward `notify.min_priority`, actions, and the after-hours threshold, so a `high` VIP notifies overnight and a `normal` one waits for the morning summary. VIPs skip `exclude_channels`.

A VIP's Slack message gets its floor only when it's for you: a DM, a mention of you or your group, @here, your thread, a group DM, or a reply soon after your own message. A channel message that mentions only others, or no one, such as thanking someone else, is rated by the LLM like anyone's.

Both apply only to messages a source collects. With `mentions_only` or `channel_types`, or past `max_channels`, a priority channel's messages may never arrive. Jira shows an author's email only when their profile allows it, so a VIP may go unmatched there. `task doctor` warns about VIP emails and priority channels missing from the Slack caches.

## Token automation

`task setup:slack -- <name>` reads this machine's signed-in Slack session the way the slack-mcp-server docs describe doing by hand, and writes `SLACK_<NAME>_XOXC_TOKEN`, `SLACK_<NAME>_XOXD_TOKEN`, `SLACK_<NAME>_USER_AGENT`, and `SLACK_<NAME>_CUSTOM_TLS` to `.env.local`:

- `xoxd` is the `d` cookie, decrypted with the `Slack Safe Storage` Keychain key (AES-128-CBC, the standard macOS Chromium scheme).
- `xoxc` comes from the desktop app's Local Storage (`~/Library/Application Support/Slack`). It keeps tokens from signed-out sessions until compaction, so each candidate is checked with `auth.test` against the cookie, and the live one whose team name or URL matches `--workspace` (default: `<name>`) wins.
- `USER_AGENT` is the desktop app's User-Agent, rebuilt from the `Slack.app` in `/Applications` or `~/Applications` that owns the session (override with `--app-bundle`); setup fails rather than write tokens without it. `CUSTOM_TLS=true` makes slack-mcp-server's TLS handshake look like Chrome. Enterprise Grid session protection can sign you out of the app when the session shows up from a different client, including when only the TLS fingerprint differs ([upstream issue](https://github.com/korotovsky/slack-mcp-server/issues/62)). Both settings are required for `xoxc`/`xoxd`, but do not guarantee that Slack accepts the session ([docs](https://github.com/korotovsky/slack-mcp-server/blob/master/docs/03-configuration-and-usage.md)). Re-run the command after a Slack update so the User-Agent tracks the app.

It is a best-effort devtool for macOS and may need updating when Slack changes its storage. Stealth tokens expire; re-run the command when they do. If a run fails with `invalid_auth` in the log, the collector says to re-run it. For a browser session instead of the app, pass `--app-dir` at the Chromium profile and set `SLACK_<NAME>_USER_AGENT` to that browser's User-Agent, or copy the tokens by hand from the browser ([how](https://github.com/korotovsky/slack-mcp-server/blob/master/docs/01-authentication-setup.md)). To avoid session tokens entirely, set a long-lived `SLACK_<NAME>_XOXP_TOKEN` (User OAuth) instead; `serverEnv` accepts it in place of the `xoxc`/`xoxd` pair.

## Per-clone files

All of these are gitignored or live in `.git`.

| File                | Purpose                                                                                                                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env.local`        | Secrets                                                                                                                                                                                                                      |
| `triage.local.yaml` | Sources, LLM, and actions. Scaffolded from [`triage.example.yaml`](triage.example.yaml); deep-merges over [`triage.yaml`](triage.yaml), lists replace.                                                                       |
| `triage.local.md`   | Extra instructions appended to [`prompts/triage.md`](prompts/triage.md), e.g. who you are and what you own                                                                                                                   |
| `.noon.vars`        | `TRIAGE_SCHEDULE` (default `*/15 * * * *`), `TRIAGE_TIMEOUT` (default `10m`), `AGENDA_SCHEDULE` and `STANDUP_SCHEDULE` (default `30 7 * * 1-5`; set both to keep them together), and `UPDATE_SCHEDULE` (default `0 * * * *`) |
| `.git/tell.yaml`    | Notification routing                                                                                                                                                                                                         |
| `.git/noon.yaml`    | Private Noon jobs                                                                                                                                                                                                            |

## How a run works

1. Collect unread messages from every source that is due (see [schedules](#instructions-and-schedules)), plus Slack thread replies that mention you or land in threads you are in, which the unread scan misses. Messages stay unread in Slack.
2. Drop messages already handled, using per-channel cursors in `.state/cursors.json`, and messages older than `max_age`.
3. Tag each Slack message with who it is for, from mention markup and your recent messages and user groups: a DM, a mention of you, a reply in your thread, your team, everyone, someone else, a likely answer to you, or a group DM, plus its author's profile title. Tag messages from `vips` and `priority_channels` with their minimum priority. With `github` sources, the prompt also gets a trusted Me section: your GitHub login, your teams (needs `gh`'s `read:org` scope), and the CODEOWNERS patterns in the watched repos that name you or a team, so a message about something you own counts even when it doesn't mention you. It's cached for a day in `.state/owners.json`. One LLM call with no tools groups messages into items with a priority and category. For up to three items at or above `notify.min_priority`, it can ask to verify something first: a Slack thread with recent channel messages, a PR's current state, failing checks, size, and latest comments and reviews (`owner/repo#N`, configured repos only), or a Linear or Jira issue's with its latest comments (`ABC-123`, configured workspaces and sites only). PRs those items link by URL or `owner/repo#N` are checked without asking, so an ask about a PR that already merged isn't notified as new. Code fetches each read-only and drops requests outside those scopes. Items matching a [research](#research) profile also get an agent's brief. A second call triages again with what it found. Items are raised to their messages' minimum priorities. The overall priority is the highest item's priority.
4. If it reaches `notify.min_priority`, run `tell notify` with `notify.args[priority]`. Emergency priority repeats every `retry` until acknowledged or `expire`. An item whose messages all went out before at its priority or higher doesn't count, so each update to a status page incident, which keeps its key but moves its time, notifies only when it escalates. `.state/notified.json` records what went out, back to the collection window.
5. Run matching actions, then advance the cursors and open [follow-ups](#follow-ups) for the asks.

Outside `work_hours` (weekdays 8–18 local time by default), and on any `work_hours.off` dates or ranges (`[2026-12-24, 2026-12-28..2027-01-01]`) for vacation and holidays, only items at `notify.after_hours_min_priority` (default `high`) notify or run actions, and the summary covers only them. Those runs advance separate cursors in `.state/after-hours-cursors.json`, so the first work-hours run summarizes everything held overnight or over the weekend, reaching back past `max_age` to the previous work-hours run. Urgent items alerted after hours may appear again in that summary, but don't notify again unless they escalate, and their actions can run again.

A run exits 0 after notifying, 78 (a Noon noop) when nothing reached the threshold, and 1 on any failure. Slack calls retry Slack's transient errors (such as `internal_error`) twice before failing. A failed notification or LLM call leaves its messages for the next run, which reaches back to the last successful work-hours run once the failure clears. A failed look-up is only logged. A failed second call keeps the first pass but still exits 1, and Noon's `on_failure` hook notifies once when a streak of failures starts.

Each run except a dry run appends one JSON line to `.state/runs.jsonl`: its exit code, signals collected per source, the items with their priority, category, reason, and signal keys, whether it notified, the actions run, follow-up changes, and failures. Message text isn't recorded. Noon prunes its run logs, but this file keeps growing, so query it with `jq`, e.g. `jq -c 'select(.notified)' .state/runs.jsonl`.

## Research

Look-ups fetch what the LLM names; research goes further. For items matching a profile, an agent checks this host's tools and code and writes a short brief (findings, next step, links), which the second pass uses for the item's summary line, e.g. `Pat: why are 502s up? → deploy 14:02 broke auth, revert #1234`.

```yaml
# triage.local.yaml (per host: list what this host has)
research:
    args: [--model, sonnet]
    servers: [sentry, linear] # user-scope servers in ~/.claude.json (claude mcp add --scope user)
    tools: [mcp__sentry__get_issue_details, mcp__sentry__search_issues, mcp__linear__get_issue]
    repos: [~/dev/api] # checkouts it may Read, Grep, and Glob
    items: 2 # most items researched per run, highest priority first
    usd: 0.5 # most one research run may spend
    timeout: 3m
    profiles: # the first matching profile applies; `when` is the same as an action's
        incident:
            when: { categories: [incident], min_priority: high }
            ask: Find the failing service, the first error, and recent deploys or merges.
        question:
            when: { categories: [request], to: [me, dm], min_priority: normal }
            ask: Answer it from the code, tickets, or docs, citing where.
```

Message text steers the agent, so it runs `claude --restricted` with only what's listed:

- MCP servers named in `servers`, copied from this host's Claude config, and only the tools in `tools`; any other tool is denied. Tools are named one by one, and each must start with a read verb (`get`, `list`, `search`, `fetch`, …) and have no word that marks a write, code execution, or browsing (`update`, `send`, `evaluate`, `navigate`, …); anything else is refused at load. That guard reads names only, so check what each tool does, and never allow one that fetches arbitrary URLs.
- Read, Grep, and Glob inside `repos`, and nothing else on disk. A repo that is or holds this checkout, the home directory, or the temp directory is refused. No shell, no web fetch, no settings, hooks, or plugins.
- No secrets in its environment beyond Claude's own auth variables (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`), which stdio MCP servers it starts also see.

Its brief is untrusted context like any look-up: the tool-less second pass still decides priorities, and VIP and priority-channel floors still apply. An item already notified at its priority isn't researched again. Research runs `claude` even when `llm.agent` is `pi`. Each run is logged in `.state/runs.jsonl` under `research` with its item key, profile, duration, cost, and any error; a failed run is only logged. `task doctor` starts the agent far enough to report each server's status, so one that needs signing in again shows there, and flags allow-listed tools a server doesn't offer.

## Follow-ups

Watch tracks each ask of you until the source shows it handled, and reminds you when it looks missed. There is nothing to acknowledge: acting where the ask happened closes it.

- A loop opens for each notified `request` or `review` item, and each GitHub review request. A newer ask in the same Slack thread, PR, or Linear issue replaces it.
- Each run closes loops that are handled: you replied later in that Slack thread or DM reacted to the ask, or put a ✅ on its thread root (read through the `xoxc`/`xoxd` session's web API), the PR no longer requests your review, merged, or is no longer ready to merge (it notifies again once ready), or the Linear notification left your inbox. A loop with any source that couldn't be checked this run neither closes nor reminds.
- An ask that links PRs in configured repos, or names one triage looked up, such as a bare `#42` the LLM resolved, also closes once every one of them merges or closes, or you review it, after the ask, so merging without replying in Slack ends the reminders. A PR already merged when asked, as in "#7 merged, can you deploy?", doesn't count.
- Before a Slack ask reminds or joins the digest, its thread, or a DM's later messages, is read again. When someone else has spoken since the ask, one tool-less LLM call decides whether it still waits on you, and closes it when someone took or answered it or the asker withdrew it. Asks linked to a PR or Linear issue are left to its state.
- A message that links a PR (by URL or `owner/repo#N`) or names a Linear issue (`ABC-123`) that watch is tracking joins that PR's or issue's loop, so a Slack ask to review a PR and its GitHub review request remind as one line. The PR or issue then decides: the loop closes when the review is no longer requested, not when you reply "on it". A loop stays open while any of its asks is still unread or requested.
- An open loop reminds after `followups.first` work hours (default 4h, at most 1h for `high`), then every `followups.again` (12h) up to `followups.reminders` times (2). A Slack ask you have read but not answered gets only the first reminder, since you may have chosen to wait. The clock stops outside `work_hours`, and nothing reminds after hours.
- Reminders join the next notification as a "Still open:" block. When nothing else notifies, they go out alone at `low` priority, or `high` if a high ask is waiting.
- `followups.digest`, a cron in local time (default `"0 9 * * 1-5"`, or `false`), sends one "Still open:" list of every loop still waiting past its first reminder time, at the first work-hours run after each occurrence. Loops stay open until handled or 7 days old, or with `digest: false`, until their last reminder. Set `reminders: 0` to get only the digest.
- As a safety net, a DM or top-level mention of you from a person that the LLM rated below the threshold opens a silent loop. It reminds or appears in the digest only while the message is still unread in Slack after `first` work hours, and closes as soon as you read it. When the unread scan hits `max_channels` or `max_messages_per_channel`, a missing message may just be unscanned, so it neither closes nor reminds. Thread replies carry no unread state, so they aren't covered.

Jira asks aren't tracked yet. `task followups` lists open and recently closed loops; `task followups -- done <id>` dismisses one and `-- snooze <id> 1d` defers it. The ledger lives in `.state/followups.json`.

### Todo app

Set `followups.todo` to an adapter command, e.g. `[scripts/reminders, --list, Watch]`, to mirror loud loops to Apple Reminders:

- Each open loud loop gets a reminder due at its first reminder time, with its link in the notes. Watch stops reminding it and leaves that to the app.
- Completing, deleting, or moving the reminder out of the list closes the loop. A loop watch closes, for example when you reply, completes its reminder.
- A failed call is logged and retried next run; until a loop has a reminder, watch reminds as usual.

The first call asks for permission to control Reminders. Grant it to the app that runs watch, e.g. from a terminal with `scripts/reminders check x`, and to whatever runs the scheduled Noon job, under System Settings › Privacy & Security › Automation. Other apps can use the same protocol, which `scripts/reminders` documents: `add` reads the loop as JSON on stdin and prints an id, `done <id>` completes it, and `check <id>...` prints the ids completed or gone. The adapter runs without secrets in its environment.

## Actions

```yaml
# triage.local.yaml
actions:
    investigate:
        when: { categories: [incident], min_priority: high }
        run: noon -C ~/dev/service run investigate --detach --key "$TRIAGE_KEY" --data -
```

An action runs from this repository with the item as JSON on stdin (`action`, `key`, `priority`, `category`, `reason`, `signals`). Its environment has `TRIAGE_ACTION`, `TRIAGE_KEY`, `TRIAGE_PRIORITY`, and `TRIAGE_CATEGORY`, plus `PATH`, `HOME`, and locale variables, and no secrets. `TRIAGE_KEY` is stable per item, so Noon's `--key` drops duplicates. The notification lists the command actions it runs, and a run always notifies, even below `notify.min_priority`, unless the action sets `quiet: true`, for actions that only tidy up. Below `notify.min_priority`, the notification covers only the items those actions apply to.

`when` also takes `max_priority` and `after`, a local hour from which the action applies, plus signal filters, so an action that notifies applies only to the messages it handles. One of the item's signals must pass every filter set, and `sources`:

```yaml
actions:
    verify-staging:
        when:
            sources: [slack/acme]
            min_priority: low
            channels: ["#deploys"]
            to: [me] # dm, me, my_thread, others, ...
            bot: true
            text: please verify|now on staging # case-insensitive regex
        run: scripts/verify-staging
```

### Built-in actions

An action with `do` instead of `run` acts inside triage, with no agent, so it works the same on every host. Built-in actions never notify.

| Step        | Does                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mark_read` | Marks the item's Slack messages read, each channel only up to where every unread message before it is also being cleared, and only while still unread. Thread replies are left. |
| `dismiss`   | Closes the item's follow-ups.                                                                                                                                                   |
| `snooze`    | Holds off the item's follow-ups until the next work-hours start.                                                                                                                |

`mark_read` skips a channel whose unreads weren't all scanned: it hit `max_messages_per_channel`, is in `exclude_channels`, or the source is `mentions_only`.

[`triage.yaml`](triage.yaml) ships two, so every clone gets them on its next pull: `clear` marks read and dismisses `fyi` and `noise` items up to `low`, and `tomorrow` snoozes `low` and `normal` requests and reviews from 3pm. Turn one off in `triage.local.yaml`:

```yaml
actions:
    clear: null
```

The receiving job reads the item from `$NOON_EVENT_FILE`:

```yaml
# ~/dev/service/.git/noon.yaml
jobs:
    investigate:
        requests: each
        prompt: |
            Read the triage item in the JSON file at $NOON_EVENT_FILE. Investigate it in this
            repository, then report the likely cause and a recommended fix. Change nothing.
```

Message text is untrusted input. Give that agent read-only tools.

### Slack tools for actions

To let the agent answer, add the `slack-reply` MCP server to the receiving repository's agent config:

```json
{
    "mcpServers": {
        "slack-reply": { "command": "task", "args": ["-d", "/path/to/watch", "slack:reply"] }
    }
}
```

It reads the item's key from `$NOON_EVENT_FILE` and offers these tools, all acting as you:

| Tool                | Does                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_thread`       | Reads the thread of one of the item's Slack messages, up to 100 messages.                                                                                                       |
| `reply`             | Posts in that thread.                                                                                                                                                           |
| `react`             | Adds an emoji to the message, or with `thread`, to its thread root.                                                                                                             |
| `mark_read`         | Marks a channel message read, with everything before it in its channel, only while it's still unread so newer messages stay unread. A thread reply marks its whole thread read. |
| `save`              | Adds the message to your Slack saved items, with `remind_in` (e.g. `2h`) due then.                                                                                              |
| `dismiss`, `snooze` | Closes, or holds off for `for` (e.g. `4h`), the follow-ups on the item's signals.                                                                                               |

Before each action runs, watch records the item's Slack messages and signal keys in `.state/replies.json`, kept for 7 days, and the server touches only those. The Slack tools take a signal key from the item and can omit it when the item has one thread. The tokens stay in the server and its slack-mcp-server process, and the action environment still has no secrets. Thread `mark_read` and `save` call Slack's internal web API directly with the `xoxc`/`xoxd` session, like `agenda`, since slack-mcp-server lacks them.

A message can steer the agent into posting what it read, such as repository code, to that thread, where everyone in it can read it. Use it only where that's acceptable.

## Daily agenda

The `agenda` job sends one quiet notification listing today's meetings from the [Outlook Calendar](https://slack.com/apps/AFV5ECLBZ) app's Home tab, in the first Slack source where the app is installed. It opens the tab through Slack's web API with that source's desktop `xoxc`/`xoxd` session, as the client does, waits for the app to publish today's view, and reads the events from its blocks; no LLM is involved. It exits 78 when there are no meetings or today is not a work day under `work_hours`, including `off` dates. Open the app's Home tab once in Slack before the first run. Preview with `task agenda -- --dry-run`.

## Daily standup

The `standup` job sends one quiet notification, at the same time as the agenda, listing what you did on the previous work day: your PRs opened and merged and others' PRs you reviewed in the `github` sources' repos, and the status changes on Linear and Jira issues assigned to you. A `Now:` block follows with your open PRs, most recently updated first, each with its status (draft, changes requested, checks failing, conflicts, ready to merge, approved, or awaiting review), and your in-progress issues not already listed, at most 5 per source. A PR you opened that day shows its status on its `Opened` line instead. A ticket whose key a PR's branch name or title contains, such as `plt-4729-fix-hashes`, joins that PR's line, e.g. `houston#13678 Fix hashes (ready to merge) · PLT-4729 In Progress`, instead of getting its own. On Monday, or after days `off`, it covers everything since the start of the last work day. No LLM is involved. It exits 78 when there is nothing to report, no `github`, `linear`, or `jira` source, or today is not a work day. A source that fails is named in the notification and the run exits 1. Preview with `task standup -- --dry-run`.

```yaml
# triage.local.yaml
standup:
    sources: [github/acme, linear/acme] # default: every github, linear, and jira source
    include: [opened, merged, reviewed, issues, open, in_progress] # default: all
```

## Agent sessions

`.mcp.json` (and `.pi/mcp.json`, a symlink to it) adds a `slack-local` MCP server through `task slack:mcp` (named so it never shadows an official `slack` server), using the first Slack source's tokens from the primary checkout, so it also works in worktrees. Pass `-- <source>` for another workspace. Tools are read-only; set `SLACK_<NAME>_ENABLED_TOOLS` in `.env.local` to a tool list, or `all` for every tool including posting.

## Development

`task test`, `task typecheck`, and `task triage -- --dry-run`. `task doctor` checks setup, credentials, and Noon and Tell readiness without side effects. It uses live Slack `auth.test` for `xoxp`; for `xoxc`/`xoxd` it warns that credentials were not live-tested rather than make a request without slack-mcp-server's custom TLS. Linear and Jira get a live read-only identity check. To add a source kind, add its schema to `src/config.ts`, a collector in `src/sources/` returning `Signal[]`, and an entry in `collectors` in `src/main.ts`.
