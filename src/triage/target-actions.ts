/**
 * Shared target-confined external write/mark-read helpers reused by Noon single-item MCP servers
 * (`slack-reply.ts`, `action-mcp.ts`), staged draft dispatch (`drafts.ts`), and the unified host
 * relay MCP (`relay-actions.ts`). Every helper operates strictly on a pre-validated target from
 * `.state/replies.json` and uses only that source's isolated credentials.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ghEnv, type ReplyTarget } from "./actions";
import type { JiraSource } from "../collectors/sources/jira";
import type { SlackSource } from "../collectors/sources/slack";
import { gh } from "../collectors/sources/github";
import { jiraAuth, jiraGet } from "../collectors/sources/jira";
import { linearKey, linearQuery } from "../collectors/sources/linear";
import { callText, lastRead, webApi } from "../collectors/sources/slack";

const LINEAR_ID_QUERY = `query ($id: String!) {
  issue(id: $id) { id identifier }
}`;

const LINEAR_COMMENT_MUTATION = `mutation ($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) {
    success
    comment { id url }
  }
}`;

export type GithubReviewComment = {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body: string;
};

/** Posts a reply in the target's Slack thread via a workspace-isolated `slack-mcp-server` client. */
export async function postSlackReply(
  client: Client,
  target: { channel: string; thread: string },
  text: string,
): Promise<string> {
  return callText(client, "conversations_add_message", {
    channel_id: target.channel,
    thread_ts: target.thread,
    text,
  });
}

/** Adds an emoji reaction to a recorded Slack message (or its thread root when `onThreadRoot`). */
export async function addSlackReaction(
  client: Client,
  target: { channel: string; ts: string; thread: string },
  emoji: string,
  onThreadRoot = false,
): Promise<string> {
  return callText(client, "reactions_add", {
    channel_id: target.channel,
    timestamp: onThreadRoot ? target.thread : target.ts,
    emoji,
  });
}

/**
 * Safely marks a recorded Slack target read without ever moving a channel's read marker backward.
 * Thread replies mark their thread read up to the latest reply; top-level messages check `lastRead`
 * first and skip when already read.
 */
export async function markSlackRead(
  target: ReplyTarget,
  opts: {
    getClient: (source: string) => Promise<Client>;
    env: Record<string, string | undefined>;
    slackSource?: SlackSource;
    webApiFn?: typeof webApi;
  },
): Promise<string> {
  if (target.ts !== target.thread) {
    const api = (opts.webApiFn ?? webApi)(target.source, opts.env);
    const { messages } = await api("conversations.replies", {
      channel: target.channel,
      ts: target.thread,
      limit: "1",
    });
    const latest: string = messages?.[0]?.latest_reply ?? target.ts;
    await api("subscriptions.thread.mark", {
      channel: target.channel,
      thread_ts: target.thread,
      ts: latest,
      read: "1",
    });
    return "Marked the thread read.";
  }
  const client = await opts.getClient(target.source);
  const read = await lastRead(client, opts.slackSource);
  const last = read.get(target.channel);
  if (last === undefined || last >= target.ts) return "Already read; left as is.";
  return callText(client, "conversations_mark", {
    channel_id: target.channel,
    ts: target.ts,
  });
}

/** Posts an issue/PR comment on a recorded GitHub PR using `ghEnv`-isolated credentials. */
export async function postGithubComment(
  target: { repo: string; number: number },
  body: string,
  env: Record<string, string | undefined>,
  runGh: typeof gh = gh,
): Promise<{ url?: string; message: string }> {
  const raw = await runGh(
    ["api", `repos/${target.repo}/issues/${target.number}/comments`, "-X", "POST", "--input", "-"],
    ghEnv(env),
    { stdin: JSON.stringify({ body }) },
  );
  const res = JSON.parse(raw) as { html_url?: string };
  const url = res.html_url;
  return {
    ...(url ? { url } : {}),
    message: `Posted comment on ${target.repo}#${target.number}${url ? `: ${url}` : "."}`,
  };
}

/**
 * Creates a PENDING draft review on a recorded GitHub PR. Intentionally omits `event` so GitHub
 * never approves, requests changes, or merges the PR.
 */
export async function createGithubPendingReview(
  target: { repo: string; number: number },
  opts: { body?: string; comments?: GithubReviewComment[] },
  env: Record<string, string | undefined>,
  runGh: typeof gh = gh,
): Promise<{ id?: number; state: string; url?: string; message: string }> {
  const { body, comments } = opts;
  if (!body?.trim() && (!comments || comments.length === 0)) {
    throw new Error("provide body or at least one inline comment");
  }
  // Intentionally omit `event` so GitHub always creates a PENDING draft review.
  const payload = {
    ...(body ? { body } : {}),
    ...(comments?.length ? { comments } : {}),
  };
  const raw = await runGh(
    ["api", `repos/${target.repo}/pulls/${target.number}/reviews`, "-X", "POST", "--input", "-"],
    ghEnv(env),
    { stdin: JSON.stringify(payload) },
  );
  const res = JSON.parse(raw) as { id?: number; state?: string; html_url?: string };
  const state = res.state ?? "PENDING";
  const url = res.html_url;
  return {
    ...(res.id !== undefined ? { id: res.id } : {}),
    state,
    ...(url ? { url } : {}),
    message: `Created pending draft review on ${target.repo}#${target.number} (${state})${url ? `: ${url}` : "."}`,
  };
}

/** Posts a comment on a recorded Linear issue using only that source's Linear API key. */
export async function postLinearComment(
  target: { id: string; source: string },
  body: string,
  env: Record<string, string | undefined>,
  runLinear: typeof linearQuery = linearQuery,
): Promise<{ url?: string; message: string }> {
  const apiKey = linearKey(target.source, env);
  const { issue } = await runLinear<{ issue: { id: string } | null }>(apiKey, LINEAR_ID_QUERY, {
    id: target.id,
  });
  if (!issue) throw new Error(`Linear issue ${target.id} not found`);
  const { commentCreate } = await runLinear<{
    commentCreate: { success: boolean; comment?: { id?: string; url?: string } };
  }>(apiKey, LINEAR_COMMENT_MUTATION, { issueId: issue.id, body });
  if (!commentCreate.success) throw new Error(`failed to post comment on ${target.id}`);
  const url = commentCreate.comment?.url;
  return {
    ...(url ? { url } : {}),
    message: `Posted comment on ${target.id}${url ? `: ${url}` : "."}`,
  };
}

/** Posts a comment on a recorded Jira issue using only that source's Jira credentials. */
export async function postJiraComment(
  target: { key: string; source: string },
  body: string,
  sourceCfg: JiraSource,
  env: Record<string, string | undefined>,
  runJira: typeof jiraGet = jiraGet,
): Promise<{ url: string; message: string }> {
  const res = await runJira<{ id?: string }>(
    sourceCfg,
    jiraAuth(target.source, env),
    `/rest/api/2/issue/${encodeURIComponent(target.key)}/comment`,
    { method: "POST", body: JSON.stringify({ body }) },
  );
  const base = sourceCfg.url.replace(/\/$/, "");
  const url = `${base}/browse/${target.key}${res.id ? `?focusedCommentId=${res.id}` : ""}`;
  return {
    url,
    message: `Posted comment on ${target.key}: ${url}`,
  };
}
