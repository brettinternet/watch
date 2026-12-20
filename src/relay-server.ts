/**
 * Composition root for the unified host relay stdio MCP server (`task relay:mcp`).
 * Wires the zero-LLM `core` MCP proxy gateway and action tools with `host-tools` (Herdr),
 * `collectors` (source connectors), and `triage` (watch state, drafts, follow-ups, agenda, standup).
 */
import { resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import "./collectors/registry";
import "./host-tools/registry";
import { loadConfig } from "./core/config";
import type { gh } from "./collectors/sources/github";
import { gh as defaultGh } from "./collectors/sources/github";
import type { jiraGet } from "./collectors/sources/jira";
import { jiraGet as defaultJiraGet } from "./collectors/sources/jira";
import type { linearQuery } from "./collectors/sources/linear";
import { linearQuery as defaultLinearQuery } from "./collectors/sources/linear";
import { connectServer, type webApi } from "./collectors/sources/slack";
import {
  type RelayActionsDeps,
  registerRelayActionTools,
  type SlackConnector,
} from "./core/relay-actions";
import {
  createCoreRelayServer,
  parseRelayMcpArgs,
  type ProxyConnector,
  type RelayServerHandle,
} from "./core/relay-mcp";
import type { ToolResult } from "./core/types";
import { type HerdrRunner, registerRelayHerdrTools } from "./host-tools/herdr";
import { registerMacosTools } from "./host-tools/macos";
import { registerRepoTools } from "./host-tools/repos";
import type { CommandRunner } from "./host-tools/runner";
import { registerTellTools } from "./host-tools/tell";
import {
  loadReplyRecord,
  REPLIES_TTL_MS,
  resolveGithubTarget,
  resolveJiraTarget,
  resolveLinearTarget,
  resolveSlackTarget,
} from "./triage/actions";
import { type AgendaResult, type FetchAgendaOptions, fetchAgenda } from "./triage/agenda";
import {
  approveDraft,
  discardDraft,
  draftsPath,
  findDraft,
  formatDraftTarget,
  pruneDrafts,
  readDrafts,
  stageDraft,
} from "./triage/drafts";
import { ledgerPath, settle, settleKeys } from "./triage/followups";
import { inboxPath, readInbox } from "./triage/inbox";
import { type FetchStandupOptions, fetchStandup, type StandupJson } from "./triage/standup";
import {
  addSlackReaction,
  createGithubPendingReview,
  markSlackRead,
  postGithubComment,
  postJiraComment,
  postLinearComment,
  postSlackReply,
} from "./triage/target-actions";
import { registerSlackTools, registerStateTools, type WatchMcpContext } from "./triage/watch-mcp";

const defaultActionDeps: RelayActionsDeps = {
  repliesTtlMs: REPLIES_TTL_MS,
  loadReplyRecord,
  resolveSlackTarget: (targets, selector) =>
    resolveSlackTarget(targets, selector as Parameters<typeof resolveSlackTarget>[1]),
  resolveGithubTarget: (targets, selector) =>
    resolveGithubTarget(targets, selector as Parameters<typeof resolveGithubTarget>[1]),
  resolveLinearTarget: (targets, selector) =>
    resolveLinearTarget(targets, selector as Parameters<typeof resolveLinearTarget>[1]),
  resolveJiraTarget: (targets, selector) =>
    resolveJiraTarget(targets, selector as Parameters<typeof resolveJiraTarget>[1]),
  inboxPath,
  readInbox,
  ledgerPath,
  settle,
  settleKeys,
  draftsPath,
  readDrafts: (p) => readDrafts(p) as ReturnType<RelayActionsDeps["readDrafts"]>,
  pruneDrafts: (l, n) =>
    pruneDrafts(l as Parameters<typeof pruneDrafts>[0], n) as ReturnType<
      RelayActionsDeps["pruneDrafts"]
    >,
  findDraft: (l, p) =>
    findDraft(l as Parameters<typeof findDraft>[0], p) as ReturnType<RelayActionsDeps["findDraft"]>,
  formatDraftTarget: (d) => formatDraftTarget(d as Parameters<typeof formatDraftTarget>[0]),
  stageDraft: (o) =>
    stageDraft(o as Parameters<typeof stageDraft>[0]) as ReturnType<RelayActionsDeps["stageDraft"]>,
  discardDraft: (primary, prefix, now) =>
    discardDraft(primary, prefix, now) as ReturnType<RelayActionsDeps["discardDraft"]>,
  approveDraft: (o) =>
    approveDraft(o as Parameters<typeof approveDraft>[0]) as ReturnType<
      RelayActionsDeps["approveDraft"]
    >,
  postSlackReply,
  addSlackReaction,
  markSlackRead: (target, opts) =>
    markSlackRead(target, opts as Parameters<typeof markSlackRead>[1]),
  postGithubComment: (target, text, env, runGh) =>
    postGithubComment(target, text, env, runGh as typeof defaultGh),
  createGithubPendingReview: (target, opts, env, runGh) =>
    createGithubPendingReview(
      target,
      opts as Parameters<typeof createGithubPendingReview>[1],
      env,
      runGh as typeof defaultGh,
    ),
  postLinearComment: (target, text, env, runLinear) =>
    postLinearComment(target, text, env, runLinear as typeof defaultLinearQuery),
  postJiraComment: (target, text, jiraSrc, env, runJira) =>
    postJiraComment(target, text, jiraSrc, env, runJira as typeof defaultJiraGet),
  defaultRunGh: defaultGh,
  defaultRunLinear: defaultLinearQuery,
  defaultRunJira: defaultJiraGet,
};

/**
 * Creates the unified host relay MCP server composing `watch-mcp` tools, relay action tools,
 * Herdr host tools, and lazily spawned allowlisted local MCP proxies configured under
 * `relay.mcp.proxies`.
 */
export function createRelayServer(opts: {
  primary: string;
  readOnly?: boolean;
  noSlack?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => number;
  maxOutputBytes?: number;
  auditMaxBytes?: number;
  connectSlack?: SlackConnector;
  connectSlackActions?: SlackConnector;
  connectProxy?: ProxyConnector;
  fetchAgenda?: (opts: FetchAgendaOptions) => Promise<AgendaResult>;
  fetchStandup?: (opts: FetchStandupOptions) => Promise<StandupJson>;
  webApi?: typeof webApi;
  runGh?: typeof gh;
  runLinear?: typeof linearQuery;
  runJira?: typeof jiraGet;
  sendNotify?: (argv: string[]) => Promise<{ delivered: boolean; detail: string }>;
  runHerdr?: HerdrRunner;
  hostRunner?: CommandRunner;
  platform?: NodeJS.Platform;
}): RelayServerHandle {
  return createCoreRelayServer({
    primary: opts.primary,
    ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    ...(opts.noSlack !== undefined ? { noSlack: opts.noSlack } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
    ...(opts.auditMaxBytes !== undefined ? { auditMaxBytes: opts.auditMaxBytes } : {}),
    ...(opts.connectProxy !== undefined ? { connectProxy: opts.connectProxy } : {}),
    registerTools: (rctx) => {
      const watchCtx: WatchMcpContext = {
        primary: rctx.primary,
        stateDir: rctx.stateDir,
        readOnly: rctx.readOnly,
        noSlack: rctx.noSlack,
        env: rctx.env,
        now: rctx.now,
        connectSlack: opts.connectSlack ?? connectServer,
        fetchAgenda: opts.fetchAgenda ?? fetchAgenda,
        fetchStandup: opts.fetchStandup ?? fetchStandup,
        ...(rctx.egress ? { egress: rctx.egress } : {}),
        afterTool: (tool, result, durationMs, meta): ToolResult => {
          const bounded = rctx.boundResult(result);
          const isErr = Boolean(bounded.isError);
          rctx.recordAudit(
            "watch",
            tool,
            !isErr,
            durationMs,
            isErr ? rctx.summarizeError(bounded) : undefined,
            meta
              ? {
                  ...(meta.egressMode ? { egress_mode: meta.egressMode } : {}),
                  ...(meta.redactions ? { redactions: meta.redactions } : {}),
                }
              : undefined,
          );
          return bounded;
        },
        onClose: rctx.onClose,
      };

      registerStateTools(rctx.server, watchCtx);
      registerSlackTools(rctx.server, watchCtx);
      registerRelayActionTools(rctx.server, {
        primary: rctx.primary,
        stateDir: rctx.stateDir,
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        noSlack: rctx.noSlack,
        env: rctx.env,
        now: rctx.now,
        boundResult: rctx.boundResult,
        connectSlack: opts.connectSlackActions ?? opts.connectSlack ?? connectServer,
        deps: defaultActionDeps,
        ...(opts.webApi ? { webApiFn: opts.webApi } : {}),
        ...(opts.runGh ? { runGh: opts.runGh } : {}),
        ...(opts.runLinear ? { runLinear: opts.runLinear } : {}),
        ...(opts.runJira ? { runJira: opts.runJira } : {}),
        ...(opts.sendNotify ? { sendNotify: opts.sendNotify } : {}),
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("watch", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
        onClose: rctx.onClose,
      });

      registerRelayHerdrTools(rctx.server, {
        cfg: rctx.cfg,
        env: rctx.env,
        ...(opts.runHerdr ? { run: opts.runHerdr } : {}),
        tasks: rctx.tasks,
        taskStore: rctx.taskStore,
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("herdr", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerMacosTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("macos", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerRepoTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("repos", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });

      registerTellTools(rctx.server, {
        cfg: rctx.cfg,
        readOnly: rctx.readOnly,
        env: rctx.env,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.hostRunner ? { runner: opts.hostRunner } : {}),
        boundResult: rctx.boundResult,
        recordAudit: (tool, ok, durationMs, meta, error) =>
          rctx.recordAudit("tell", tool, ok, durationMs, error, meta),
        redactError: rctx.redactError,
      });
    },
  });
}

if (import.meta.main) {
  const parsed = parseRelayMcpArgs(process.argv.slice(2), resolve(import.meta.dir, ".."));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  try {
    loadConfig(parsed.primary);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  const handles = new Set<RelayServerHandle>();
  const stdio = serveStdio(() => {
    const handle = createRelayServer(parsed);
    handles.add(handle);
    return handle.server;
  });

  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled([stdio.close(), ...[...handles].map((h) => h.close())]).finally(() => {
      process.exit(code);
    });
  };

  process.stdin.once("end", () => shutdown(0));
  process.stdin.once("close", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));
  process.once("SIGINT", () => shutdown(0));
}
