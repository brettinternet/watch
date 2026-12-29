# 2027 Edge Relay & Collector Architecture

This document defines the evolution of `watch` from a single-process triage script into a modular
**host relay and collector runtime**: one audited daemon per machine that projects that machine's
signals, tools, and (later) skills into `../agent`, Pi, and Claude Code, while keeping per-host
secret isolation and egress scrubbing. It is the design reference for the `edge-relay-2027` backlog
milestone, and the counterpart of `../agent/docs/harness-2027.md`.

It resolves `BL-33` by keeping the `watch` repository and its name (history, clones, and Noon
schedules are preserved) and reorganizing `src/` into four modules with enforced boundaries.

## 1. Problems Solved

1. **Double model triage.** `src/llm.ts` runs two triage passes and then `../agent` runs Layer-1
   triage on the same deltas. When the agent is the consumer, the relay should collect, dedupe,
   scrub, and push, with no model call.
2. **Lost events on roaming laptops.** LAN SSH pulls and unspooled HTTP pushes drop events across
   sleep and network changes. A local SQLite spool fixes this.
3. **Duplicate host bridges.** `../agent/src/mcp/host-bridge.ts` and `src/relay-mcp.ts` with
   `src/relay-herdr*.ts` both run on hosts, expose MCP tools, and forward Herdr events. Each machine
   should run one audited daemon.
4. **Per-source wiring.** Adding a source or host tool edits `src/config.ts`, `src/main.ts`,
   `src/doctor.ts`, and MCP handlers. Self-registering modules remove that and make secret isolation
   uniform.

The order of work follows the order of value: the spool and push mode first (`BL-41`), on today's
code, then the restructure.

## 2. Module Topology (`BL-38`)

```text
watch/src/
  core/         # Zero-LLM trust kernel: egress scrub, MCP gateway, spool, Inbox client,
                # leases, secret-free actions, audit log
  collectors/   # Collector contract, all signal sources, cursor store, prefiltering
  host-tools/   # Opt-in host capabilities: herdr, macos (JXA), presence, repos, tell
  triage/       # Optional standalone model triage, followups, agenda, standup, Tell delivery
```

```text
  triage ─────┐
              ▼
  collectors ─┴─▶ core ◀─ host-tools
```

- The direction is enforced by an import-boundary test: `core` cannot import a model client,
  `triage`, or `collectors`. That gives the security property without four `package.json` files,
  four tsconfigs, and workspace linking.
- A module becomes a workspace package only when something outside this repository consumes it.
- `core` has no macOS-specific assumptions, so it runs the same on a work Mac, a personal Mac, a
  Linux workstation, or a home server. A host that needs only MCP proxying, Herdr forwarding, or
  presence enables only `core` and `host-tools` in configuration.

## 3. Collector Contract (`BL-39`)

Every source under `src/sources/` implements one declarative module:

```ts
export interface NormalizedSignal {
    readonly id: string; // stable source-unique key for dedupe and cursors
    readonly sourceKind: string; // e.g. "slack", "github", "linear", "traffic"
    readonly instance: string; // named config instance, e.g. "acme"
    readonly timestamp: string; // ISO-8601 UTC
    readonly title: string;
    readonly body: string;
    readonly url?: string;
    readonly author?: string;
    readonly channel?: string;
    readonly urgencyHint?: "low" | "normal" | "high" | "emergency";
    /** Deterministic event tags for hub-side rules (e.g. "pr_ci_passed", "agent_done"). */
    readonly tags?: readonly string[];
    readonly metadata?: Record<string, string | number | boolean>;
}

export interface CollectorModule<TConfig = unknown> {
    readonly kind: string;
    readonly configSchema: z.ZodType<TConfig>;
    /** Explicit env prefix allowlist (e.g. "SLACK_", "LINEAR_"). Undefined = no secrets passed. */
    readonly secretEnvPrefix?: string;
    readonly defaultSchedule?: string | false;
    readonly collect: (ctx: CollectorContext<TConfig>) => Promise<CollectorResult>;
    readonly prefilter?: (
        signals: readonly NormalizedSignal[],
        config: TConfig,
    ) => NormalizedSignal[];
    readonly doctorChecks?: (ctx: CollectorDoctorContext<TConfig>) => Promise<DoctorCheck[]>;
}
```

- Secret isolation stays fail-closed: each collector instance receives only its own
  `PREFIX_<INSTANCE>_*` variables from Varlock, never the full process environment.
- Prefiltering, cursor advancement, and egress scrubbing run uniformly in the collector runner
  before a signal enters the spool or standalone triage.
- **A signal carries no trust or taint field.** A sender must not be able to declare its own content
  trusted. The hub maps the authenticated node to a trust profile and labels
  (`../agent/docs/harness-2027.md` §9). `tags` are facts about the event, not claims about trust.

## 4. Host Capabilities (`BL-42`)

Absorbs `../agent/src/mcp/host-bridge.ts` and unifies it with the existing `relay-herdr*` and
`relay-mcp.ts` under one mode-0600 audit log (`.state/mcp-audit.jsonl`) and one egress scrubber:

| Module      | Capability                                                                                    | Gate                                                         |
| ----------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `followups` | iMessage (`chat.db`) and Apple Mail stale follow-up sweeps pushed through the spool (`BL-52`) | macOS only; opt-in; grants belong to the signed relay bundle |
| `herdr`     | Workspace snapshots, pane read and control, blocked and long-running forwarder (`BL-37`)      | macOS or Linux; explicit allowlist                           |
| `macos`     | Argv-only JXA tools (Calendar, Reminders, Notes, Mail, Contacts, iMessage), TCC check         | macOS only; opt-in per tool group                            |
| `presence`  | Desk idle heartbeat (`ioreg` on macOS, `loginctl` on Linux) pushed through the spool          | Opt-in; sends only `active \| away` and idle seconds         |
| `repos`     | Read-only `git_inspect` with a sensitive-path denylist                                        | Allowlisted repository roots only                            |
| `streaks`   | Streaks.app habits: read-only SQLite + opt-in CloudKit-safe writes via macOS Shortcuts        | macOS only; opt-in; writes gated per configured Shortcut     |
| `tell`      | Local notification escalation (`tell --json notify`)                                          | Opt-in                                                       |

On macOS `task relay:install` starts the daemon through a small ad-hoc signed launcher app
(`src/host-tools/app-bundle.ts`, ported from `../agent`) that stays the daemon's parent, so Full
Disk Access and Automation attach to that stable bundle rather than the job scheduler.

Tests move with the code: the host bridge's unauthorized-path and unsafe-argument tests come with
each tool. Once this has soaked, `../agent` retires its host bridge (`../agent` `BL-66`).

## 5. Config v2 (`BL-40`)

After collectors own their schemas, `relay.yaml` and `relay.local.yaml` replace the monolithic
`src/config.ts` and `triage.yaml`:

```yaml
schema_version: 2

node:
    id: work-mac
    egress_mode: strict # strict (scrub + field allowlist) | standard

upstream:
    mode: push # standalone | push | pull
    inbox_url: https://agent.example.test/v1/events
    transport: https # https | ssh_pq
    passthrough_priority: emergency
    spool_max_events: 5000

collectors:
    slack:
        acme: { url: https://acme.slack.com, mentions_only: true }
    github:
        acme: { repos: [acme/web], events: [review, ci_failed, merged] }
    traffic:
        home: { url: https://511.example.gov, areas: [{ lat: 0.0, lon: 0.0, km: 10 }] }

host_tools:
    herdr:
        enabled: true
        forward_blocked: true
        forward_long_completions: true
    macos:
        enabled: false
        groups: [calendar, reminders, notes]
    presence:
        enabled: true
        interval_seconds: 60
    repos:
        enabled: true
        roots: [~/dev/acme]

mcp_proxies:
    bl: { command: [mise, exec, backlog, --, bl, mcp], read_only: true }

# Only evaluated when upstream.mode is "standalone" (or as the emergency fallback):
standalone_triage:
    enabled: false
```

- Each collector and host-tool block is validated by its module's schema.
- The loader fails closed on a v1 file with a message that points to a documented v1-to-v2 key
  mapping. No v1 code path remains.
- There is no shipped migration tool: a handful of local files across a few hosts are migrated once
  by hand and validated by `task doctor`.
- The node does not declare its own trust profile. `egress_mode` controls what the relay scrubs
  locally; the hub decides how far to trust what arrives.

## 6. Direct Push, Durable Spool & Transport

### 6.1 Ending Double Triage (`BL-41`, cutover gate `BL-47`)

- With `upstream.mode: push` (or `pull` with an active `agent` lease), collectors collect, dedupe,
  prefilter, scrub, attach the node id and deterministic `tags`, and write events to the spool. The
  triage model is not called; priority, rules, quiet hours, and feedback calibration live in the
  agent's Inbox router.
- **The switch is evidence-gated per host (`BL-47`).** `BL-41` supports running push alongside local
  triage so the rest of the refactor is not blocked by a soak; `BL-47` disables local triage for a
  host only after the agent's Layer-1 decisions are shown to be no worse on notify-versus-ignore
  (the `inbox-triage` eval in `../agent` `BL-60`, or a recorded week side by side).
- If the agent stays unreachable past a configured window and an event matches
  `passthrough_priority`, the relay may send a deterministic Tell alert with no model call.

### 6.2 SQLite Spool (`BL-41`)

- A mode-0600 SQLite WAL table (`outbound_events`: `seq`, `idempotency_key`, `event_json`,
  `created_at_ms`, `attempts`, `next_retry_ms`, `delivered_at_ms`) in `.state/spool.sqlite`.
- It survives sleep, network drops, and agent restarts, and replays in order with idempotency keys
  so the Inbox deduplicates.

### 6.3 Transport (`BL-43`, deferred)

- **Today:** per-client bearer tokens over an overlay network or LAN, or `ssh_pq` with post-quantum
  hybrid key exchange (`mlkem768x25519-sha256`, with `sntrup761x25519-sha512@openssh.com` where
  OpenSSH requires it). Bearer tokens authenticate the node and idempotency keys deduplicate
  replays.
- **Signed envelopes** add key pinning and resistance to a leaked hub-side token. They stay in
  draft until the spool has run daily and shown the existing scheme falls short. If built: a
  per-node ML-DSA-65 key (native in Bun 1.4 and later, no library) signs
  `SHA-256(node_id || 0x00 || monotonic_seq || 0x00 || timestamp_ms || 0x00 || JCS(body))`, and the
  agent verifies it with a monotonic sequence and a 5-minute skew bound (`../agent` `BL-74`).
  HMAC-SHA-256 over the existing per-client secret is the symmetric alternative.
- **Constraint to document:** an external TLS proxy that offers only classical key exchange must be
  paired with an overlay or a hybrid post-quantum tunnel, not trusted alone.

## 7. MCP Surface for `agent`, Pi, and Claude Code

- **Protocol revision (`BL-45`, after `BL-38`).** MCP `2026-07-28` is a breaking revision, final
  since July 2026: a stateless core without the `initialize` handshake or protocol sessions, a
  required `server/discover`, and Tasks and Skills as official extensions. TypeScript support for it
  lives only in the split v2 packages (`@modelcontextprotocol/server`, the stable line); the
  monolithic `@modelcontextprotocol/sdk` v1.x used here is a maintenance line that stops at
  `2025-11-25`, with fixes promised for at least six months after the v2 release of 2026-07-27.
  Nothing needs `2026-07-28` yet, so the migration waits for the module restructure and no longer:
  move `relay-mcp`, `watch-mcp`, and `action-mcp` to `@modelcontextprotocol/server` with dual legacy
  support, and move long-running Herdr tools to the Tasks extension where a client supports it.
  `../agent` `BL-79` is the client side.
- **Stdio (existing).** SSH tunnels and local subprocess clients, including local Pi and Claude Code
  sessions.
- **Streamable HTTP (`BL-44`, draft).** A loopback- or tailnet-only server for remote coding
  sessions, backed by the same tool registry, scrubber, and audit log, with per-client bearer
  authentication, strict `Origin` validation, and per-client tool allowlists.
- **Skills (`BL-46`, draft).** The Skills extension (`io.modelcontextprotocol/skills`) lets a relay
  serve host-scoped Agent Skills as `skill://` resources, so a host can ship the runbook for its own
  tools to every harness that connects. Consumers treat served skills as untrusted input: they never
  widen tool or filesystem permissions, and the allowlist stays on the consuming side.
