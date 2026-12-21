/**
 * Staged draft ledger and human review CLI for agent-generated replies and comments.
 * Drafts are persisted to `.state/drafts.json` (mode 0o600, atomic write, 7-day TTL).
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import "../collectors/registry";
import { type Config, loadConfig } from "../core/config";
import { readLease } from "../core/lease";
import { buildBriefingInboxEvent, isSpoolPushActive } from "../core/relay";
import { spoolAndDrainEvent } from "../core/spool";
import { type Followups, ledgerPath, settleKeys } from "./followups";
import { clip } from "./llm";
import { notify, tellArgv } from "./notify";
import { readState, writeState } from "../collectors/signal";
import { agentCacheDir, connectServer, serverEnv } from "../collectors/sources/slack";
import {
  postGithubComment,
  postJiraComment,
  postLinearComment,
  postSlackReply,
} from "./target-actions";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const DRAFTS_TTL_MS = 7 * DAY_MS;

export type DraftKind = "slack" | "github" | "linear" | "jira";
export type DraftStatus = "pending" | "sent" | "discarded";

export type SlackDraftTarget = {
  channel: string;
  thread: string;
  ts?: string;
  message?: string;
};

export type GithubDraftTarget = {
  repo: string;
  number: number;
};

export type LinearDraftTarget = {
  id: string;
};

export type JiraDraftTarget = {
  key: string;
};

export type DraftTarget =
  SlackDraftTarget | GithubDraftTarget | LinearDraftTarget | JiraDraftTarget;

type DraftBase = {
  id: string;
  at: string;
  itemKey: string;
  source: string;
  text: string;
  rationale?: string;
  url?: string;
  status: DraftStatus;
  sentAt?: string;
  keys?: string[];
};

export type Draft =
  | (DraftBase & { kind: "slack"; target: SlackDraftTarget })
  | (DraftBase & { kind: "github"; target: GithubDraftTarget })
  | (DraftBase & { kind: "linear"; target: LinearDraftTarget })
  | (DraftBase & { kind: "jira"; target: JiraDraftTarget });

export type Drafts = Record<string, Draft>;

export const draftsPath = (root: string): string => join(root, ".state", "drafts.json");

/** Returns true when `--draft-only` is passed or `WATCH_DRAFT_ONLY` is truthy. */
export function isDraftOnly(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (argv.includes("--draft-only")) return true;
  const v = env.WATCH_DRAFT_ONLY?.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export function formatDraftTarget(d: Draft): string {
  switch (d.kind) {
    case "slack":
      return `slack/${d.source} ${d.target.channel} (thread ${d.target.thread})`;
    case "github":
      return `${d.target.repo}#${d.target.number}`;
    case "linear":
      return `linear/${d.source} ${d.target.id}`;
    case "jira":
      return `jira/${d.source} ${d.target.key}`;
  }
}

export function readDrafts(path: string): Drafts {
  return readState<Drafts>(path);
}

export function writeDrafts(path: string, ledger: Drafts): void {
  mkdirSync(dirname(path), { recursive: true });
  writeState(path, ledger);
}

export function pruneDrafts(ledger: Drafts, now: number, ttlMs = DRAFTS_TTL_MS): Drafts {
  const next: Drafts = {};
  for (const [id, d] of Object.entries(ledger)) {
    const at = Date.parse(d.at);
    if (Number.isFinite(at) && now - at < ttlMs) next[id] = d;
  }
  return next;
}

function generateDraftId(existing: Drafts): string {
  for (let i = 0; i < 16; i++) {
    const id = randomBytes(4).toString("hex");
    if (!existing[id]) return id;
  }
  return randomBytes(6).toString("hex");
}

export function findDraft(ledger: Drafts, prefix: string, opts?: { status?: DraftStatus }): Draft {
  const all = Object.values(ledger).filter((d) => d.id.startsWith(prefix));
  const matches = opts?.status ? all.filter((d) => d.status === opts.status) : all;
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`${prefix} matches ${matches.map((d) => d.id).join(", ")}`);
  }
  if (opts?.status && all.length === 1) {
    throw new Error(`draft ${all[0]!.id} is ${all[0]!.status}, not ${opts.status}`);
  }
  if (opts?.status && all.length > 1) {
    throw new Error(
      `${prefix} matches ${all.map((d) => `${d.id} (${d.status})`).join(", ")}; none ${opts.status}`,
    );
  }
  throw new Error(opts?.status ? `no ${opts.status} draft ${prefix}` : `no draft ${prefix}`);
}

export type StageDraftInput = {
  primary: string;
  itemKey: string;
  source: string;
  text: string;
  rationale?: string;
  url?: string;
  keys?: string[];
  now?: () => number;
  env?: Record<string, string | undefined>;
  loadConfig?: (root: string) => Config;
  sendNotify?: (argv: string[]) => Promise<{ delivered: boolean; detail: string }>;
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
} & (
  | { kind: "slack"; target: SlackDraftTarget }
  | { kind: "github"; target: GithubDraftTarget }
  | { kind: "linear"; target: LinearDraftTarget }
  | { kind: "jira"; target: JiraDraftTarget }
);

export type StageDraftResult = {
  draft: Draft;
  notified: boolean;
  notifyError?: string;
};

/**
 * Persists a pending draft to `.state/drafts.json` (pruning expired entries) and sends a concise
 * best-effort Tell notification naming the draft ID and target.
 */
export async function stageDraft(input: StageDraftInput): Promise<StageDraftResult> {
  if (!input.text.trim()) throw new Error("draft text cannot be empty");
  const now = (input.now ?? Date.now)();
  const path = draftsPath(input.primary);
  const ledger = pruneDrafts(readDrafts(path), now);
  const id = generateDraftId(ledger);
  const base: DraftBase = {
    id,
    at: new Date(now).toISOString(),
    itemKey: input.itemKey,
    source: input.source,
    text: input.text,
    ...(input.rationale ? { rationale: input.rationale } : {}),
    ...(input.url ? { url: input.url } : {}),
    ...(input.keys?.length ? { keys: input.keys } : {}),
    status: "pending",
  };
  let draft: Draft;
  switch (input.kind) {
    case "slack":
      draft = { ...base, kind: "slack", target: input.target };
      break;
    case "github":
      draft = { ...base, kind: "github", target: input.target };
      break;
    case "linear":
      draft = { ...base, kind: "linear", target: input.target };
      break;
    case "jira":
      draft = { ...base, kind: "jira", target: input.target };
      break;
  }
  ledger[id] = draft;
  writeDrafts(path, ledger);

  const getConfig = input.loadConfig ?? loadConfig;
  const sendNotify = input.sendNotify ?? notify;
  const targetLabel = formatDraftTarget(draft);
  const title = clip(`Draft ${id}: ${targetLabel}`, 100);
  const body = `Draft ${id} ready: ${targetLabel} — run: task drafts -- approve ${id}`;

  let notified = false;
  let notifyError: string | undefined;
  try {
    const cfg = getConfig(input.primary);
    const lease = readLease(input.primary, now);
    if (isSpoolPushActive(cfg.upstream, lease)) {
      const event = buildBriefingInboxEvent({
        node: cfg.node,
        kind: "draft",
        dateKey: id,
        title,
        body: draft.url ? `${body}\n${draft.url}` : body,
        tags: ["watch", "draft", draft.kind],
      });
      const res = await spoolAndDrainEvent({
        root: input.primary,
        upstream: cfg.upstream,
        event,
        env: input.env ?? process.env,
        now,
        ...(input.fetchFn ? { fetchImpl: input.fetchFn } : {}),
      });
      if (res.missingToken) {
        notifyError = `missing bearer token in env ${res.missingToken}`;
      } else if (res.failed && res.error) {
        notifyError = `${res.error} (spooled for retry)`;
      } else {
        notified = true;
      }
    } else if (lease) {
      notified = false;
    } else {
      const res = await sendNotify(
        tellArgv(input.primary, cfg.standalone_triage.notify, "low", title, body, draft.url),
      );
      notified = res.delivered;
      if (!res.delivered) notifyError = res.detail;
    }
  } catch (e) {
    notifyError = String(e);
  }

  return { draft, notified, ...(notifyError ? { notifyError } : {}) };
}

export type ApproveSenders = {
  slack?: (draft: Extract<Draft, { kind: "slack" }>) => Promise<string | undefined>;
  github?: (draft: Extract<Draft, { kind: "github" }>) => Promise<string | undefined>;
  linear?: (draft: Extract<Draft, { kind: "linear" }>) => Promise<string | undefined>;
  jira?: (draft: Extract<Draft, { kind: "jira" }>) => Promise<string | undefined>;
};

export type ApproveDraftOpts = {
  primary: string;
  prefix: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  dismissFollowups?: boolean;
  loadConfig?: (root: string) => Config;
  senders?: ApproveSenders;
  validateDraft?: (draft: Draft) => void;
};

async function defaultSendSlack(
  primary: string,
  env: Record<string, string | undefined>,
  draft: Extract<Draft, { kind: "slack" }>,
): Promise<string | undefined> {
  const stateDir = join(primary, ".state");
  const client = await connectServer(draft.source, {
    ...serverEnv(draft.source, env, agentCacheDir(stateDir, draft.source)),
    SLACK_MCP_ENABLED_TOOLS: "conversations_add_message",
    SLACK_MCP_ADD_MESSAGE_TOOL: draft.target.channel,
  });
  try {
    await postSlackReply(client, draft.target, draft.text);
  } finally {
    await client.close().catch(() => {});
  }
  return draft.url;
}

async function defaultSendGithub(
  env: Record<string, string | undefined>,
  draft: Extract<Draft, { kind: "github" }>,
): Promise<string | undefined> {
  const res = await postGithubComment(draft.target, draft.text, env);
  return res.url ?? draft.url;
}

async function defaultSendLinear(
  env: Record<string, string | undefined>,
  draft: Extract<Draft, { kind: "linear" }>,
): Promise<string | undefined> {
  const res = await postLinearComment(
    { id: draft.target.id, source: draft.source },
    draft.text,
    env,
  );
  return res.url ?? draft.url;
}

async function defaultSendJira(
  primary: string,
  env: Record<string, string | undefined>,
  getConfig: (root: string) => Config,
  draft: Extract<Draft, { kind: "jira" }>,
): Promise<string | undefined> {
  const source = getConfig(primary).collectors.jira[draft.source];
  if (!source) throw new Error(`Jira source ${draft.source} is not configured`);
  const res = await postJiraComment(
    { key: draft.target.key, source: draft.source },
    draft.text,
    source,
    env,
  );
  return res.url;
}

export async function approveDraft(opts: ApproveDraftOpts): Promise<{
  draft: Draft;
  postedUrl?: string;
  dismissedAsks: string[];
}> {
  const now = (opts.now ?? Date.now)();
  const env = opts.env ?? process.env;
  const getConfig = opts.loadConfig ?? loadConfig;
  const path = draftsPath(opts.primary);
  const initialLedger = pruneDrafts(readDrafts(path), now);
  const initialDraft = findDraft(initialLedger, opts.prefix, { status: "pending" });

  if (!/^[A-Za-z0-9_-]+$/.test(initialDraft.id)) {
    throw new Error(`invalid draft id "${initialDraft.id}"`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = join(dirname(path), `.draft-${initialDraft.id}.lock`);
  try {
    writeFileSync(lockPath, `${process.pid}:${now}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`draft ${initialDraft.id} is already being sent`);
    }
    throw e;
  }

  try {
    // Re-read under lock so concurrent senders cannot double-send.
    const lockedLedger = pruneDrafts(readDrafts(path), now);
    const draft = findDraft(lockedLedger, initialDraft.id, { status: "pending" });
    opts.validateDraft?.(draft);

    let postedUrl: string | undefined;
    switch (draft.kind) {
      case "slack":
        postedUrl = opts.senders?.slack
          ? await opts.senders.slack(draft)
          : await defaultSendSlack(opts.primary, env, draft);
        break;
      case "github":
        postedUrl = opts.senders?.github
          ? await opts.senders.github(draft)
          : await defaultSendGithub(env, draft);
        break;
      case "linear":
        postedUrl = opts.senders?.linear
          ? await opts.senders.linear(draft)
          : await defaultSendLinear(env, draft);
        break;
      case "jira":
        postedUrl = opts.senders?.jira
          ? await opts.senders.jira(draft)
          : await defaultSendJira(opts.primary, env, getConfig, draft);
        break;
    }

    const updated: Draft = {
      ...draft,
      status: "sent",
      sentAt: new Date(now).toISOString(),
      ...(postedUrl ? { url: postedUrl } : {}),
    };
    const latestLedger = pruneDrafts(readDrafts(path), now);
    latestLedger[draft.id] = updated;
    writeDrafts(path, latestLedger);

    let dismissedAsks: string[] = [];
    if (opts.dismissFollowups && draft.keys?.length) {
      const fPath = ledgerPath(opts.primary);
      const { ledger: nextFollowups, asks } = settleKeys(
        readState<Followups>(fPath),
        new Set(draft.keys),
        now,
      );
      if (asks.length) {
        writeState(fPath, nextFollowups);
        dismissedAsks = asks;
      }
    }

    return { draft: updated, ...(postedUrl ? { postedUrl } : {}), dismissedAsks };
  } finally {
    rmSync(lockPath, { force: true });
  }
}

export function discardDraft(primary: string, prefix: string, now = Date.now()): Draft {
  const path = draftsPath(primary);
  const ledger = pruneDrafts(readDrafts(path), now);
  const draft = findDraft(ledger, prefix, { status: "pending" });
  const updated: Draft = { ...draft, status: "discarded" };
  ledger[draft.id] = updated;
  writeDrafts(path, ledger);
  return updated;
}

export function editDraftTextInEditor(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const editor = env.EDITOR || env.VISUAL || "vi";
  const dir = mkdtempSync(join(tmpdir(), "watch-draft-edit-"));
  const file = join(dir, "draft.md");
  try {
    writeFileSync(file, text, { mode: 0o600 });
    const proc = Bun.spawnSync(["/bin/sh", "-c", `${editor} "$1"`, "--", file], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`editor exited ${proc.exitCode}`);
    }
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function editDraft(
  primary: string,
  prefix: string,
  editFn: (text: string) => string = editDraftTextInEditor,
  now = Date.now(),
): Draft {
  const path = draftsPath(primary);
  const ledger = pruneDrafts(readDrafts(path), now);
  const draft = findDraft(ledger, prefix, { status: "pending" });
  const edited = editFn(draft.text).trim();
  if (!edited) throw new Error("draft text cannot be empty");
  const updated: Draft = { ...draft, text: edited };
  ledger[draft.id] = updated;
  writeDrafts(path, ledger);
  return updated;
}

function formatAge(iso: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(iso));
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(ms / HOUR_MS);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function formatDraftList(drafts: readonly Draft[], now: number): string {
  if (!drafts.length) return "no pending drafts";
  return drafts
    .map((d) => {
      const target = formatDraftTarget(d);
      const preview = clip(d.text.replace(/\s+/g, " ").trim(), 100);
      const statusTag = d.status !== "pending" ? ` [${d.status}]` : "";
      const lines = [`${d.id}  ${target} (${formatAge(d.at, now)})${statusTag}`];
      if (d.rationale) lines.push(`          rationale: ${clip(d.rationale, 100)}`);
      lines.push(`          ${preview}`);
      return lines.join("\n");
    })
    .join("\n");
}

export function formatDraftDetail(d: Draft): string {
  const lines = [
    `id:        ${d.id}`,
    `status:    ${d.status}`,
    `created:   ${d.at}`,
    ...(d.sentAt ? [`sent:      ${d.sentAt}`] : []),
    `target:    ${formatDraftTarget(d)}`,
    ...(d.url ? [`url:       ${d.url}`] : []),
    ...(d.rationale ? [`rationale: ${d.rationale}`] : []),
    "",
    d.text,
  ];
  return lines.join("\n");
}

export type CliOpts = {
  root?: string;
  now?: () => number;
  env?: Record<string, string | undefined>;
  loadConfig?: (root: string) => Config;
  senders?: ApproveSenders;
  editText?: (text: string) => string;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
};

const USAGE =
  "usage: task drafts [-- list [--json] [--all] | show <id> | edit <id> | approve <id> [--dismiss] | discard <id>]";

export async function cli(args: string[], opts: CliOpts = {}): Promise<number> {
  const out = opts.stdout ?? ((s: string) => console.log(s));
  const err = opts.stderr ?? ((s: string) => console.error(s));
  let root = opts.root ?? resolve(import.meta.dir, "../..");
  const nowFn = opts.now ?? Date.now;
  const now = nowFn();

  const positional: string[] = [];
  let json = false;
  let all = false;
  let dismiss = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--root") {
      const next = args[++i];
      if (!next) {
        err(USAGE);
        return 2;
      }
      root = next;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--all") {
      all = true;
    } else if (a === "--dismiss") {
      dismiss = true;
    } else if (a.startsWith("-")) {
      err(`unknown option: ${a}\n${USAGE}`);
      return 2;
    } else {
      positional.push(a);
    }
  }

  const [cmd = "list", id, extra] = positional;
  if (extra !== undefined) {
    err(USAGE);
    return 2;
  }

  try {
    switch (cmd) {
      case "list": {
        if (id !== undefined) {
          err(USAGE);
          return 2;
        }
        const ledger = pruneDrafts(readDrafts(draftsPath(root)), now);
        const drafts = Object.values(ledger)
          .filter((d) => all || d.status === "pending")
          .sort((a, b) => a.at.localeCompare(b.at));
        if (json) out(JSON.stringify(drafts, null, 2));
        else out(formatDraftList(drafts, now));
        return 0;
      }
      case "show": {
        if (!id) {
          err(USAGE);
          return 2;
        }
        const ledger = pruneDrafts(readDrafts(draftsPath(root)), now);
        const draft = findDraft(ledger, id);
        if (json) out(JSON.stringify(draft, null, 2));
        else out(formatDraftDetail(draft));
        return 0;
      }
      case "edit": {
        if (!id) {
          err(USAGE);
          return 2;
        }
        const editFn = opts.editText ?? ((t) => editDraftTextInEditor(t, opts.env ?? process.env));
        const draft = editDraft(root, id, editFn, now);
        out(`Updated draft ${draft.id} (${formatDraftTarget(draft)}).`);
        return 0;
      }
      case "approve": {
        if (!id) {
          err(USAGE);
          return 2;
        }
        const { draft, postedUrl, dismissedAsks } = await approveDraft({
          primary: root,
          prefix: id,
          env: opts.env,
          now: nowFn,
          dismissFollowups: dismiss,
          loadConfig: opts.loadConfig,
          senders: opts.senders,
        });
        const suffix = postedUrl ? `: ${postedUrl}` : ".";
        out(`Approved and sent draft ${draft.id} to ${formatDraftTarget(draft)}${suffix}`);
        if (dismissedAsks.length) out(`Dismissed follow-ups: ${dismissedAsks.join("; ")}`);
        return 0;
      }
      case "discard": {
        if (!id) {
          err(USAGE);
          return 2;
        }
        const draft = discardDraft(root, id, now);
        out(`Discarded draft ${draft.id} (${formatDraftTarget(draft)}).`);
        return 0;
      }
      default:
        err(USAGE);
        return 2;
    }
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await cli(process.argv.slice(2)));
}
