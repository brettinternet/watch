/**
 * Optional triage and collector tool registration for the host relay MCP server.
 * Dynamically imported by `src/relay-server.ts` only when triage tools are enabled so a
 * core + host-tools relay never loads `src/triage/*` or `src/collectors/*`.
 */
import "../collectors/registry";
import type { gh } from "../collectors/sources/github";
import { gh as defaultGh } from "../collectors/sources/github";
import type { jiraGet } from "../collectors/sources/jira";
import { jiraGet as defaultJiraGet } from "../collectors/sources/jira";
import type { linearQuery } from "../collectors/sources/linear";
import { linearQuery as defaultLinearQuery } from "../collectors/sources/linear";
import { connectServer, type webApi } from "../collectors/sources/slack";
import {
  type RelayActionsDeps,
  registerRelayActionTools,
  type SlackConnector,
} from "../core/relay-actions";
import type { RelayToolRegistrationContext } from "../core/relay-mcp";
import type { ToolResult } from "../core/types";
import {
  loadReplyRecord,
  REPLIES_TTL_MS,
  resolveGithubTarget,
  resolveJiraTarget,
  resolveLinearTarget,
  resolveSlackTarget,
} from "./actions";
import {
  type AgendaResult,
  type CreateCalendarEventOptions,
  type CreatedCalendarEvent,
  createCalendarEvent,
  type DeleteCalendarEventOptions,
  deleteCalendarEvent,
  type FetchAgendaOptions,
  fetchAgenda,
} from "./agenda";
import {
  approveDraft,
  discardDraft,
  draftsPath,
  findDraft,
  formatDraftTarget,
  pruneDrafts,
  readDrafts,
  stageDraft,
} from "./drafts";
import { ledgerPath, settle, settleKeys } from "./followups";
import { inboxPath, readInbox } from "./inbox";
import { type FetchStandupOptions, fetchStandup, type StandupJson } from "./standup";
import {
  addSlackReaction,
  createGithubPendingReview,
  markSlackRead,
  postGithubComment,
  postJiraComment,
  postLinearComment,
  postSlackReply,
} from "./target-actions";
import { registerSlackTools, registerStateTools, type WatchMcpContext } from "./watch-mcp";

export type RelayTriageOptions = {
  connectSlack?: SlackConnector;
  connectSlackActions?: SlackConnector;
  fetchAgenda?: (opts: FetchAgendaOptions) => Promise<AgendaResult>;
  createCalendarEvent?: (opts: CreateCalendarEventOptions) => Promise<CreatedCalendarEvent>;
  deleteCalendarEvent?: (
    opts: DeleteCalendarEventOptions,
  ) => Promise<{ deleted: true; event: CreatedCalendarEvent }>;
  fetchStandup?: (opts: FetchStandupOptions) => Promise<StandupJson>;
  webApi?: typeof webApi;
  runGh?: typeof gh;
  runLinear?: typeof linearQuery;
  runJira?: typeof jiraGet;
  sendNotify?: (argv: string[]) => Promise<{ delivered: boolean; detail: string }>;
};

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

/** Registers `watch-mcp` state/Slack tools and `relay-actions` tools on the relay server. */
export function registerRelayTriageTools(
  rctx: RelayToolRegistrationContext,
  opts: RelayTriageOptions = {},
): void {
  const watchCtx: WatchMcpContext = {
    primary: rctx.primary,
    stateDir: rctx.stateDir,
    readOnly: rctx.readOnly,
    noSlack: rctx.noSlack,
    env: rctx.env,
    now: rctx.now,
    connectSlack: opts.connectSlack ?? connectServer,
    fetchAgenda: opts.fetchAgenda ?? fetchAgenda,
    createCalendarEvent: opts.createCalendarEvent ?? createCalendarEvent,
    deleteCalendarEvent: opts.deleteCalendarEvent ?? deleteCalendarEvent,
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
}
