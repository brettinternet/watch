# 2027 Edge Relay & Collector Architecture

This document defines the evolution of `watch` from a single-process 15-minute triage script
(`src/main.ts` 48 KB, `src/config.ts` 36 KB) into a modular **Host Edge Relay & Collector Runtime**
that projects machine-scoped tools and signals into `../agent`, `pi`, and `claude` while preserving
strict per-host secret isolation and egress scrubbing.

It resolves `BL-33` by keeping the `watch` repository (preserving Git history, clones, and Noon
schedules) while reorganizing internals into four clean Bun workspace packages with an optional
`relay` CLI entrypoint.

## 1. Problems Solved

1. **Duplicate Host Bridges:** `../agent/src/mcp/host-bridge.ts` (1,266 LOC) and
   `watch/src/relay-mcp.ts` + `relay-herdr*.ts` both run on hosts, expose MCP tools, and forward
   Herdr events to Agent Inbox. Consolidating host-native tools (`macos`, `presence`, `repos`,
   `tell`, `herdr`) into `watch` lets every machine run **one** audited edge daemon.
2. **Double-LLM Triage Cost & Drift:** Today `watch/src/llm.ts` runs 2-pass LLM triage and then
   `../agent/src/inbox/triage.ts` runs Layer-1 triage on the same deltas. When feeding `agent`,
   `watch` should run purely deterministic collection + dedupe + egress scrubbing and push straight
   to Agent Inbox.
3. **Monolithic Source & Config Wiring:** Adding a new signal source or host tool currently edits
   `src/config.ts`, `src/main.ts`, `src/doctor.ts`, and MCP handlers. Moving to self-registering
   `Collector` and `HostTool` modules cuts boilerplate and enforces uniform secret isolation.
4. **Roaming Laptop Fragility:** LAN SSH pulls and unspooled HTTP pushes drop events during laptop
   sleep or off-LAN transitions. A local SQLite spool + post-quantum signed HTTPS push fixes both.

## 2. Bun Workspace Package Topology

```text
watch/
  packages/
    relay-core/     # Zero-LLM trust kernel: egress/PHI scrub, MCP gateway, SQLite spool,
                    # Inbox client, leases, secret-free actions, ML-DSA-65 envelope signing
    collectors/     # Uniform Collector<TConfig> SDK + all signal sources + cursor store
    host-tools/     # Opt-in host capabilities: herdr, macos (JXA), presence, repos, tell
    triage/         # Optional standalone 2-pass LLM triage, followups, agenda, standup, Tell
```

### Strict Dependency Direction

```text
  triage ─────┐
              ▼
  collectors ─┴─▶ relay-core ◀─ host-tools
```

- `packages/relay-core` has **zero LLM dependencies** and **zero macOS-specific assumptions** so it
  runs identically on a work Mac, personal Mac, Linux workstation, or home server.
- A host that only needs MCP proxying, Herdr forwarding, or desk presence runs `relay-core` +
  `host-tools` with zero collector or triage overhead.

## 3. Uniform `Collector<TConfig>` Plugin Interface (`packages/collectors`)

Every source currently under `src/sources/` (`slack`, `github`, `linear`, `jira`, `betterstack`,
`rootly`, `mail`, `usps`, `weather`, `traffic`, `earthquake`, `airquality`, `hackernews`, `feed`,
`kev`, `dependabot`, `command`) implements one declarative module:

```ts
export interface NormalizedSignal {
    readonly id: string; // stable source-unique key for dedupe & cursors
    readonly sourceKind: string; // e.g. "slack", "github", "linear", "traffic"
    readonly instance: string; // named config instance, e.g. "acme"
    readonly timestamp: string; // ISO-8601 UTC
    readonly title: string;
    readonly body: string;
    readonly url?: string;
    readonly author?: string;
    readonly channel?: string;
    readonly urgencyHint?: "low" | "normal" | "high" | "emergency";
    /** Provenance taint for downstream PolicyGate information-flow checks. */
    readonly taint?: "untrusted_external" | "system_local";
    /** Deterministic event tags for reactive triggers (e.g. "pr_ci_passed", "herdr_done"). */
    readonly triggerTags?: readonly string[];
    readonly metadata?: Record<string, string | number | boolean>;
}

export interface CollectorModule<TConfig = unknown> {
    readonly kind: string;
    readonly configSchema: z.ZodType<TConfig>;
    /** Explicit env prefix allowlist (e.g. "SLACK_", "LINEAR_"). Undefined = zero secrets passed. */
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

- Secret isolation stays fail-closed: each collector instance receives _only_ `PREFIX_<INSTANCE>_*`
  variables from Varlock, never the full process environment.
- Deterministic prefiltering, cursor advancement, and egress/PHI scrubbing run uniformly in
  `relay-core` before any signal enters the spool or standalone triage.

## 4. Consolidated Host Capabilities (`packages/host-tools`)

Absorbs `../agent/src/mcp/host-bridge.ts` and unifies it with `watch`'s existing `relay-herdr*` and
`relay-mcp.ts` under one mode-0600 audit log (`.state/mcp-audit.jsonl`) and egress scrubber:

| Module     | Capability                                                                                    | Trust / Platform Gate                              |
| ---------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `herdr`    | Workspace snapshots, pane read/control, blocked + long-running completion forwarder (`BL-37`) | macOS / Linux; explicit allowlist                  |
| `macos`    | Argv-only JXA tools (Calendar, Reminders, Notes, Mail, Contacts, iMessage) + TCC check        | macOS only; opt-in per tool group                  |
| `presence` | Desk idle heartbeat (`ioreg` on macOS, `loginctl` on Linux) pushed to Agent Inbox             | Opt-in; sends only `active \| away` + idle seconds |
| `repos`    | Read-only `git_inspect` with strict sensitive-path denylist                                   | Explicit allowlisted repo roots only               |
| `tell`     | Local notification escalation bridge (`tell --json notify`)                                   | Opt-in                                             |

## 5. Config v2 Redesign (`relay.yaml` / `relay.local.yaml`)

Replaces the monolithic 36 KB `src/config.ts` and `triage.yaml` with `schema_version: 2`, where each
collector and host-tool validates its own sub-schema:

```yaml
schema_version: 2

node:
    id: work-mac
    trust_profile: restricted # standard | restricted
    egress_mode: strict # strict (PHI/secret scrub + field allowlist) | standard

upstream:
    mode: push # standalone | push | pull
    inbox_url: https://agent.example.ts.net/v1/events
    transport: https_signed # ssh_pq | https_signed
    passthrough_priority: emergency
    spool_max_events: 5000

collectors:
    slack:
        acme: { url: https://acme.slack.com, mentions_only: true }
    github:
        acme: { repos: [acme/web], events: [review, ci_failed, merged] }
    linear:
        acme: {}
    traffic:
        home: { url: https://511.example.gov, areas: [{ lat: 0.0, lon: 0.0, km: 10 }] }

host_tools:
    herdr:
        enabled: true
        forward_blocked: true
        forward_long_completions: true
        long_run_min_seconds: 120
    macos:
        enabled: false
        groups: [calendar, reminders, notes]
    presence:
        enabled: true
        interval_seconds: 60
        idle_threshold_seconds: 300
    repos:
        enabled: true
        roots: [~/dev/acme]

mcp_proxies:
    bl: { command: [mise, exec, backlog, --, bl, mcp], read_only: true }
    noon: { command: [mise, exec, noon, --, noon, mcp], read_only: true }

# Only evaluated when upstream.mode == "standalone" (or emergency fallback):
standalone_triage:
    enabled: false
    llm: { agent: pi, args: [--model, sonnet], fast_args: [--model, haiku] }
    notify: { min_priority: normal }
```

- Ship `task config:migrate` (`scripts/migrate-config-v2.ts`) to convert `triage.local.yaml` into
  `relay.local.yaml` with a diff preview. Runtime fails closed on v1 configs with migration guidance.

## 6. Direct Collector Push, Durable Offline Spool & PQ-Safe Transport

### 6.1 Eliminating Double-LLM Triage

- When `upstream.mode` is `push` (or `pull` with an active `agent` lease), `packages/collectors`
  collects, dedupes, prefilters, scrubs via `egress.ts`, attaches explicit provenance metadata
  (`trust_profile`, `taint`, and deterministic `trigger_tags`), and writes normalized Inbox events
  straight to `.state/spool.sqlite`. `packages/triage` is **never invoked**, saving 100% of
  duplicate watch LLM calls and keeping all priority, reactive trigger, quiet-hours, and feedback
  calibration in `agent`'s single inbox router.
- If `agent` is unreachable beyond a configurable failover window and `passthrough_priority` matches
  (e.g., `emergency`), the relay may trigger a zero-LLM deterministic Tell fallback alert.

### 6.2 SQLite Spool (`.state/spool.sqlite`)

- Mode `0600` SQLite WAL table (`outbound_events`: `seq`, `idempotency_key`, `event_json`,
  `created_at_ms`, `attempts`, `next_retry_ms`, `delivered_at_ms`).
- Survives laptop sleep, Wi-Fi drops, and `agent` container restarts; replays strictly in-order with
  idempotency keys so Agent Inbox deduplicates cleanly.

### 6.3 Post-Quantum Authenticated Transport

- **SSH tier (`ssh_pq`):** Continues requiring post-quantum hybrid key exchange
  (`mlkem768x25519-sha256` with `sntrup761x25519-sha512@openssh.com` fallback where OpenSSH
  requires it).
- **HTTPS tier (`https_signed`):** For roaming laptops over Tailscale/LAN, each Edge Relay node
  holds a per-host **ML-DSA-65** signing keypair (mode `0600` in `.state/node-key.json`) whose
  public key is pinned in `agent`'s `policy.hosts.<node_id>`. Every `POST /v1/events` batch is
  signed over `SHA-256(node_id || 0x00 || monotonic_seq || 0x00 || timestamp_ms || 0x00 || JCS(body))`
  and verified by `agent` with monotonic sequence and 5-minute clock-skew anti-replay checks.
- **Transport constraint note:** If an external HTTPS reverse proxy or TLS runtime only supports
  classical TLS key exchange, document the constraint explicitly and require either Tailscale
  overlay encryption + ML-DSA-65 authentication or an ML-KEM-768 hybrid tunnel (`ssh_pq` / PQ TLS
  1.3) rather than silently relying on classical TLS alone.

## 7. Universal MCP Surface (`agent`, `pi`, and `claude`)

- `packages/relay-core` serves the exact same egress-scrubbed, mode-0600 audited tool surface over:
    1. **Stdio MCP** (existing, for SSH tunnels and local subprocess clients).
    2. **Optional Streamable HTTP MCP** (loopback or Tailscale-only, token/ML-DSA-authenticated,
       per-client tool allowlists) so daily coding sessions in both **Pi** and **Claude Code** can
       safely query scrubbed work/home collectors, Herdr workspaces, and proxied tools without
       duplicating credentials into coding-agent environments.
