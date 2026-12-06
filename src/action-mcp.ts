/**
 * MCP server for an action's agent, limited to one triaged item: it can read and comment on the
 * item's allowlisted GitHub PRs (including creating PENDING draft reviews, never approving or
 * merging), Linear issues, and Jira issues, and dismiss or snooze the item's follow-ups, and
 * nothing else. The item's key comes from Noon's $NOON_EVENT_FILE; what it may touch comes from
 * watch's own record in .state/replies.json, so an agent steered by untrusted text can't widen it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ghEnv,
  githubTarget,
  jiraTarget,
  linearTarget,
  type Replies,
  type ReplyRecord,
} from "./actions";
import { type Config, Duration, loadConfig } from "./config";
import { formatDraftTarget, isDraftOnly, stageDraft } from "./drafts";
import { type Followups, ledgerPath, settleKeys } from "./followups";
import type { notify } from "./notify";
import { readState, writeState } from "./signal";
import { gh } from "./sources/github";
import { jiraAuth, jiraGet } from "./sources/jira";
import { linearKey, linearQuery } from "./sources/linear";

export { ghEnv };

const PR_VIEW_FIELDS =
  "number,title,body,url,state,isDraft,author,baseRefName,headRefName,updatedAt,reviewDecision,reviewRequests,latestReviews,statusCheckRollup,additions,deletions,changedFiles,comments,reviews";

const MAX_COMMENTS = 20;

const LINEAR_READ_QUERY = `query ($id: String!) {
  issue(id: $id) {
    id identifier title description url updatedAt priorityLabel
    state { name }
    assignee { name }
    creator { name }
    comments(first: ${MAX_COMMENTS}, orderBy: createdAt) {
      nodes { id body createdAt url user { name } }
    }
  }
}`;

const LINEAR_ID_QUERY = `query ($id: String!) {
  issue(id: $id) { id identifier }
}`;

const LINEAR_COMMENT_MUTATION = `mutation ($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) {
    success
    comment { id url }
  }
}`;

/**
 * Loads the item key and allowlisted target record for `$NOON_EVENT_FILE` from `.state/replies.json`.
 * Returns `undefined` when `eventFile` is unset (outside a Noon action), and throws when set
 * to an event whose key has no recorded entry.
 */
export function loadActionContext(
  stateDir: string,
  eventFile?: string,
): { itemKey: string; record: ReplyRecord } | undefined {
  if (!eventFile) return undefined;
  const { key } = JSON.parse(readFileSync(eventFile, "utf8")) as { key?: string };
  const record = key ? readState<Replies>(join(stateDir, "replies.json"))[key] : undefined;
  if (!key || !record) {
    throw new Error(`no record of triage item ${key ?? "(no key)"}; did its action run?`);
  }
  return { itemKey: key, record };
}

/**
 * Loads the allowlisted target record for `$NOON_EVENT_FILE` from `.state/replies.json`.
 * Returns `undefined` when `eventFile` is unset (outside a Noon action), and throws when set
 * to an event whose key has no recorded entry.
 */
export function loadActionRecord(stateDir: string, eventFile?: string): ReplyRecord | undefined {
  return loadActionContext(stateDir, eventFile)?.record;
}

async function run(act: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await act() }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: String(e) }], isError: true };
  }
}

function duration(s: string): number {
  const d = Duration.safeParse(s);
  if (!d.success) throw new Error(d.error.issues[0]!.message);
  return d.data;
}

type PrViewData = {
  comments?: { isMinimized?: boolean; [k: string]: unknown }[];
  reviews?: unknown[];
  [k: string]: unknown;
};

type JiraIssueData = {
  key: string;
  fields: {
    summary: string;
    description?: string | null;
    status?: { name: string };
    priority?: { name: string } | null;
    assignee?: { displayName: string } | null;
    reporter?: { displayName: string } | null;
    updated?: string;
    comment?: {
      comments?: {
        id: string;
        author?: { displayName?: string };
        created: string;
        body: string;
      }[];
    };
  };
};

export type ActionServerOpts = {
  primary: string;
  record: ReplyRecord | undefined;
  itemKey?: string;
  draftOnly?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => number;
  loadConfig?: (root: string) => Config;
  runGh?: typeof gh;
  runLinear?: typeof linearQuery;
  runJira?: typeof jiraGet;
  sendNotify?: typeof notify;
};

/** Builds the item-scoped action MCP server. Registers no tools when `record` is undefined. */
export function createActionServer(opts: ActionServerOpts): McpServer {
  const {
    primary,
    record,
    itemKey = "unknown",
    draftOnly = false,
    env = process.env,
    now = Date.now,
    loadConfig: getConfig = loadConfig,
    runGh = gh,
    runLinear = linearQuery,
    runJira = jiraGet,
    sendNotify,
  } = opts;
  const server = new McpServer({ name: "action-mcp", version: "1" });
  if (!record) return server;

  const githubTargets = record.github ?? [];
  const linearTargets = record.linear ?? [];
  const jiraTargets = record.jira ?? [];
  const keys = new Set(record.keys);

  const settleFollowups = (until?: number): string => {
    const path = ledgerPath(primary);
    const { ledger, asks } = settleKeys(readState<Followups>(path), keys, now(), until);
    if (!asks.length) return "No open follow-up for this item.";
    writeState(path, ledger);
    const done =
      until === undefined ? "Dismissed" : `Snoozed until ${new Date(until).toISOString()}`;
    return `${done}: ${asks.join("; ")}`;
  };

  if (githubTargets.length) {
    const repo = z
      .string()
      .optional()
      .describe("owner/repo; optional when the item has one GitHub PR");
    const number = z
      .number()
      .int()
      .positive()
      .optional()
      .describe("PR number; optional when the item has one GitHub PR");

    server.registerTool(
      "github_read_pr",
      {
        description:
          "View an allowlisted GitHub PR's metadata, checks, reviews, and recent comments.",
        inputSchema: { repo, number },
      },
      ({ repo, number }) =>
        run(async () => {
          const t = githubTarget(githubTargets, { repo, number });
          const raw = await runGh(
            ["pr", "view", String(t.number), "--repo", t.repo, "--json", PR_VIEW_FIELDS],
            ghEnv(env),
          );
          const data = JSON.parse(raw) as PrViewData;
          if (Array.isArray(data.comments)) {
            data.comments = data.comments.filter((c) => !c.isMinimized).slice(-MAX_COMMENTS);
          }
          if (Array.isArray(data.reviews)) {
            data.reviews = data.reviews.slice(-MAX_COMMENTS);
          }
          return JSON.stringify(data, null, 2);
        }),
    );

    if (!draftOnly) {
      server.registerTool(
        "github_comment_pr",
        {
          description: "Post an issue comment on an allowlisted GitHub PR.",
          inputSchema: {
            body: z.string().min(1).describe("Comment body (Markdown)"),
            repo,
            number,
          },
        },
        ({ body, repo, number }) =>
          run(async () => {
            const t = githubTarget(githubTargets, { repo, number });
            const raw = await runGh(
              ["api", `repos/${t.repo}/issues/${t.number}/comments`, "-X", "POST", "--input", "-"],
              ghEnv(env),
              { stdin: JSON.stringify({ body }) },
            );
            const res = JSON.parse(raw) as { html_url?: string };
            return `Posted comment on ${t.repo}#${t.number}${res.html_url ? `: ${res.html_url}` : "."}`;
          }),
      );

      server.registerTool(
        "github_draft_review",
        {
          description:
            "Create a PENDING draft PR review on an allowlisted GitHub PR (never approves, requests changes, or merges).",
          inputSchema: {
            body: z.string().optional().describe("Overall draft review body (Markdown)"),
            comments: z
              .array(
                z.object({
                  path: z.string().min(1).describe("Relative file path in the PR diff"),
                  line: z.number().int().positive().describe("Line number in the diff"),
                  side: z.enum(["LEFT", "RIGHT"]).optional().describe("Diff side (default RIGHT)"),
                  body: z.string().min(1).describe("Inline comment body (Markdown)"),
                }),
              )
              .optional()
              .describe("Optional inline review comments"),
            repo,
            number,
          },
        },
        ({ body, comments, repo, number }) =>
          run(async () => {
            const t = githubTarget(githubTargets, { repo, number });
            if (!body?.trim() && (!comments || comments.length === 0)) {
              throw new Error("provide body or at least one inline comment");
            }
            // Intentionally omit `event` so GitHub always creates a PENDING draft review.
            const payload = {
              ...(body ? { body } : {}),
              ...(comments?.length ? { comments } : {}),
            };
            const raw = await runGh(
              ["api", `repos/${t.repo}/pulls/${t.number}/reviews`, "-X", "POST", "--input", "-"],
              ghEnv(env),
              { stdin: JSON.stringify(payload) },
            );
            const res = JSON.parse(raw) as { id?: number; state?: string; html_url?: string };
            return `Created pending draft review on ${t.repo}#${t.number} (${res.state ?? "PENDING"})${res.html_url ? `: ${res.html_url}` : "."}`;
          }),
      );
    }
  }

  if (linearTargets.length) {
    const id = z
      .string()
      .optional()
      .describe("Linear issue identifier (e.g. ENG-123); optional when the item has one issue");

    server.registerTool(
      "linear_read_issue",
      {
        description: "Read an allowlisted Linear issue's details and recent comments.",
        inputSchema: { id },
      },
      ({ id }) =>
        run(async () => {
          const t = linearTarget(linearTargets, id);
          const data = await runLinear<{ issue: unknown }>(
            linearKey(t.source, env),
            LINEAR_READ_QUERY,
            { id: t.id },
          );
          if (!data.issue) throw new Error(`Linear issue ${t.id} not found`);
          return JSON.stringify(data.issue, null, 2);
        }),
    );

    if (!draftOnly) {
      server.registerTool(
        "linear_comment_issue",
        {
          description: "Post a comment on an allowlisted Linear issue.",
          inputSchema: {
            body: z.string().min(1).describe("Comment body (Markdown)"),
            id,
          },
        },
        ({ body, id }) =>
          run(async () => {
            const t = linearTarget(linearTargets, id);
            const apiKey = linearKey(t.source, env);
            const { issue } = await runLinear<{ issue: { id: string } | null }>(
              apiKey,
              LINEAR_ID_QUERY,
              { id: t.id },
            );
            if (!issue) throw new Error(`Linear issue ${t.id} not found`);
            const { commentCreate } = await runLinear<{
              commentCreate: { success: boolean; comment?: { id?: string; url?: string } };
            }>(apiKey, LINEAR_COMMENT_MUTATION, { issueId: issue.id, body });
            if (!commentCreate.success) throw new Error(`failed to post comment on ${t.id}`);
            const url = commentCreate.comment?.url;
            return `Posted comment on ${t.id}${url ? `: ${url}` : "."}`;
          }),
      );
    }
  }

  if (jiraTargets.length) {
    const key = z
      .string()
      .optional()
      .describe("Jira issue key (e.g. ENG-123); optional when the item has one issue");

    const jiraSource = (sourceName: string) => {
      const source = getConfig(primary).sources.jira[sourceName];
      if (!source) throw new Error(`Jira source ${sourceName} is not configured`);
      return source;
    };

    server.registerTool(
      "jira_read_issue",
      {
        description:
          "Read an allowlisted Jira issue's summary, status, description, and recent comments.",
        inputSchema: { key },
      },
      ({ key }) =>
        run(async () => {
          const t = jiraTarget(jiraTargets, key);
          const source = jiraSource(t.source);
          const issue = await runJira<JiraIssueData>(
            source,
            jiraAuth(t.source, env),
            `/rest/api/2/issue/${encodeURIComponent(t.key)}?fields=summary,description,status,priority,assignee,reporter,updated,comment`,
          );
          const base = source.url.replace(/\/$/, "");
          const out = {
            key: issue.key,
            url: `${base}/browse/${issue.key}`,
            summary: issue.fields.summary,
            status: issue.fields.status?.name,
            priority: issue.fields.priority?.name ?? null,
            assignee: issue.fields.assignee?.displayName ?? null,
            reporter: issue.fields.reporter?.displayName ?? null,
            updated: issue.fields.updated,
            description: issue.fields.description ?? null,
            comments: (issue.fields.comment?.comments ?? []).slice(-MAX_COMMENTS).map((c) => ({
              id: c.id,
              author: c.author?.displayName ?? "unknown",
              created: c.created,
              body: c.body,
            })),
          };
          return JSON.stringify(out, null, 2);
        }),
    );

    if (!draftOnly) {
      server.registerTool(
        "jira_comment_issue",
        {
          description: "Post a comment on an allowlisted Jira issue.",
          inputSchema: {
            body: z.string().min(1).describe("Comment body"),
            key,
          },
        },
        ({ body, key }) =>
          run(async () => {
            const t = jiraTarget(jiraTargets, key);
            const source = jiraSource(t.source);
            const res = await runJira<{ id?: string }>(
              source,
              jiraAuth(t.source, env),
              `/rest/api/2/issue/${encodeURIComponent(t.key)}/comment`,
              { method: "POST", body: JSON.stringify({ body }) },
            );
            const base = source.url.replace(/\/$/, "");
            const url = `${base}/browse/${t.key}${res.id ? `?focusedCommentId=${res.id}` : ""}`;
            return `Posted comment on ${t.key}: ${url}`;
          }),
      );
    }
  }

  const availableKinds: ("github" | "linear" | "jira")[] = [
    ...(githubTargets.length ? (["github"] as const) : []),
    ...(linearTargets.length ? (["linear"] as const) : []),
    ...(jiraTargets.length ? (["jira"] as const) : []),
  ];
  if (availableKinds.length) {
    server.registerTool(
      "stage_draft",
      {
        description:
          "Stage a draft comment for human approval instead of posting directly. Validates the target against the item's allowlist.",
        inputSchema: {
          kind: z
            .enum(["github", "linear", "jira"])
            .optional()
            .describe("Target kind; optional when the item has targets of only one kind"),
          text: z.string().min(1).describe("Draft comment body (Markdown)"),
          rationale: z
            .string()
            .optional()
            .describe("Brief explanation of why this comment is suggested"),
          repo: z.string().optional().describe("GitHub owner/repo (for kind=github)"),
          number: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("GitHub PR number (for kind=github)"),
          id: z.string().optional().describe("Linear issue identifier (for kind=linear)"),
          key: z.string().optional().describe("Jira issue key (for kind=jira)"),
        },
      },
      ({ kind, text, rationale, repo, number, id, key }) =>
        run(async () => {
          let resolvedKind = kind;
          if (!resolvedKind) {
            if (availableKinds.length === 1) {
              resolvedKind = availableKinds[0]!;
            } else {
              const inferred: ("github" | "linear" | "jira")[] = [];
              if (repo !== undefined || number !== undefined) inferred.push("github");
              if (id !== undefined) inferred.push("linear");
              if (key !== undefined) inferred.push("jira");
              if (inferred.length === 1) resolvedKind = inferred[0]!;
              else throw new Error(`specify kind, one of: ${availableKinds.join(", ")}`);
            }
          }

          const common = {
            primary,
            itemKey,
            text,
            ...(rationale ? { rationale } : {}),
            keys: [...keys],
            now,
            loadConfig: getConfig,
            ...(sendNotify ? { sendNotify } : {}),
          };

          let staged;
          switch (resolvedKind) {
            case "github": {
              const t = githubTarget(githubTargets, { repo, number });
              staged = await stageDraft({
                ...common,
                kind: "github",
                source: t.source,
                target: { repo: t.repo, number: t.number },
                url: `https://github.com/${t.repo}/pull/${t.number}`,
              });
              break;
            }
            case "linear": {
              const t = linearTarget(linearTargets, id);
              staged = await stageDraft({
                ...common,
                kind: "linear",
                source: t.source,
                target: { id: t.id },
              });
              break;
            }
            case "jira": {
              const t = jiraTarget(jiraTargets, key);
              let url: string | undefined;
              try {
                const src = getConfig(primary).sources.jira[t.source];
                if (src) url = `${src.url.replace(/\/$/, "")}/browse/${t.key}`;
              } catch {
                // Best-effort URL lookup
              }
              staged = await stageDraft({
                ...common,
                kind: "jira",
                source: t.source,
                target: { key: t.key },
                ...(url ? { url } : {}),
              });
              break;
            }
          }

          return `Staged draft ${staged.draft.id} for ${formatDraftTarget(staged.draft)}. Run: task drafts -- approve ${staged.draft.id}`;
        }),
    );
  }

  server.registerTool(
    "dismiss",
    {
      description: "Close the triage item's follow-ups so they stop reminding me.",
      inputSchema: {},
    },
    () => run(async () => settleFollowups()),
  );

  server.registerTool(
    "snooze",
    {
      description: "Hold off the triage item's follow-up reminders for a while.",
      inputSchema: { for: z.string().describe("How long, e.g. 4h or 2d") },
    },
    ({ for: d }) => run(async () => settleFollowups(now() + duration(d))),
  );

  return server;
}

if (import.meta.main) {
  const primary = process.argv[2]!;
  const stateDir = join(primary, ".state");
  const ctx = loadActionContext(stateDir, process.env.NOON_EVENT_FILE);
  const server = createActionServer({
    primary,
    record: ctx?.record,
    itemKey: ctx?.itemKey,
    draftOnly: isDraftOnly(process.argv.slice(2), process.env),
  });
  await server.connect(new StdioServerTransport());
}
