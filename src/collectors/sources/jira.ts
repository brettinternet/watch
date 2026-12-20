import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { credentials, fetchJson } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";
import type { Resolver } from "../resolver";

export const jiraConfigSchema = z
  .object({
    url: z.url(), // Jira Cloud site, e.g. https://acme.atlassian.net
    ...CommonSourceFields,
  })
  .strict();
export type JiraSource = z.infer<typeof jiraConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    jira: JiraSource;
  }
}

/** emailAddress is present only when the user's profile visibility allows it. */
type User = { accountId: string; displayName: string; accountType: string; emailAddress?: string };

export type Issue = {
  key: string;
  fields: {
    summary: string;
    assignee: { accountId: string } | null;
    reporter: { accountId: string } | null;
    comment?: { comments: { id: string; author: User; body: string; created: string }[] };
  };
  changelog?: {
    histories: {
      id: string;
      author?: User;
      created: string;
      items: { field: string; to: string | null }[];
    }[];
  };
};

/** Jira Cloud basic auth from `JIRA_<NAME>_EMAIL` and `JIRA_<NAME>_API_TOKEN`. */
export function jiraAuth(name: string, env: Record<string, string | undefined>): string {
  const [email, token] = credentials(env, `JIRA_${name.toUpperCase()}_`, ["EMAIL", "API_TOKEN"]);
  return `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
}

export const jiraGet = <T>(
  source: JiraSource,
  auth: string,
  path: string,
  init: RequestInit = {},
) =>
  fetchJson<T>(`${source.url.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      Authorization: auth,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
  });

const myselfCache = new Map<string, Promise<User>>();

/** Current Jira user, cached per workspace per process; transient failures are not cached. */
export function jiraMyself(
  name: string,
  source: JiraSource,
  auth: string,
  get: typeof jiraGet = jiraGet,
): Promise<User> {
  const key = `${name}:${source.url.replace(/\/$/, "")}`;
  let pending = myselfCache.get(key);
  if (!pending) {
    pending = get<User>(source, auth, "/rest/api/2/myself").catch((e) => {
      myselfCache.delete(key);
      throw e;
    });
    myselfCache.set(key, pending);
  }
  return pending;
}

/** Comments and assignments from people on issues I'm assigned, reported, or watch. */
export async function collectJira(
  name: string,
  source: JiraSource,
  ctx: CollectCtx,
): Promise<Signal[]> {
  const auth = jiraAuth(name, ctx.env);
  const mePromise = jiraMyself(name, source, auth);
  mePromise.catch(() => {});
  // Relative JQL dates avoid the profile time zone that absolute ones are read in.
  const minutes = Math.ceil((Date.now() - Date.parse(ctx.since)) / 60_000) + 1;
  const jql = `updated >= -${minutes}m AND (assignee = currentUser() OR reporter = currentUser() OR watcher = currentUser())`;
  const issues: Issue[] = [];
  let nextPageToken: string | undefined;
  do {
    const page = await jiraGet<{ issues: Issue[]; nextPageToken?: string }>(
      source,
      auth,
      "/rest/api/2/search/jql",
      {
        method: "POST",
        body: JSON.stringify({
          jql,
          fields: ["summary", "assignee", "reporter", "comment"],
          expand: "changelog",
          maxResults: 50,
          nextPageToken,
        }),
      },
    );
    issues.push(...page.issues);
    nextPageToken = page.nextPageToken;
  } while (nextPageToken);
  const me = await mePromise;
  return issuesToSignals(name, source.url, me.accountId, issues, ctx.since);
}

/** Comment markup with mentions of me as @me and anyone else as @someone. */
const mentions = (body: string, me: string) =>
  body.replaceAll(`[~accountid:${me}]`, "@me").replace(/\[~accountid:[^\]]+\]/g, "@someone");

/**
 * Keeps comments that mention me or land on my issues, and assignments to me, made by people
 * since `since`. App users (Automation, GitHub for Jira) and my own activity are dropped.
 */
export function issuesToSignals(
  name: string,
  url: string,
  me: string,
  issues: Issue[],
  since: string,
): Signal[] {
  const from = Date.parse(since);
  const base = url.replace(/\/$/, "");
  const byPerson = (u: User | undefined, at: string): u is User =>
    !!u && u.accountType === "atlassian" && u.accountId !== me && Date.parse(at) >= from;
  const signal = (
    issue: Issue,
    id: string,
    author: User,
    at: string,
    text: string,
    link: string,
  ): Signal => ({
    key: `${name}:${issue.key}:${id}`,
    source: name,
    kind: "jira",
    channel: issue.key,
    ts: (Date.parse(at) / 1000).toFixed(3),
    time: new Date(Date.parse(at)).toISOString(),
    author: author.displayName,
    ...(author.emailAddress ? { email: author.emailAddress } : {}),
    text,
    url: link,
  });
  return issues.flatMap((issue) => {
    const { summary, assignee, reporter } = issue.fields;
    const mine = assignee?.accountId === me || reporter?.accountId === me;
    const browse = `${base}/browse/${issue.key}`;
    const comments = (issue.fields.comment?.comments ?? [])
      .filter((c) => byPerson(c.author, c.created))
      .filter((c) => mine || c.body.includes(`[~accountid:${me}]`))
      .map((c) =>
        signal(
          issue,
          `c${c.id}`,
          c.author,
          c.created,
          `comment: ${summary} — ${mentions(c.body, me)}`,
          `${browse}?focusedCommentId=${c.id}`,
        ),
      );
    const assigned = (issue.changelog?.histories ?? [])
      .filter(
        (h) =>
          byPerson(h.author, h.created) &&
          h.items.some((i) => i.field === "assignee" && i.to === me),
      )
      .map((h) =>
        signal(issue, `a${h.id}`, h.author!, h.created, `assigned to me: ${summary}`, browse),
      );
    return [...comments, ...assigned];
  });
}

export type JiraOutcome = {
  assigneeAccountId: string | null;
  assignedToMe: boolean;
  statusCategory: string | null;
  myLatestCommentAt: string | null;
};

type OutcomeIssue = {
  key: string;
  fields: {
    assignee: { accountId: string } | null;
    status?: { name?: string; statusCategory?: { key?: string; name?: string } };
    comment?: { comments: { id: string; author?: User; created: string }[] };
  };
};

/** Lightweight issue state for closing open Jira follow-up loops. */
export async function jiraOutcome(
  name: string,
  source: JiraSource,
  issueKey: string,
  env: Record<string, string | undefined>,
  get: typeof jiraGet = jiraGet,
): Promise<JiraOutcome> {
  const auth = jiraAuth(name, env);
  const [me, issue] = await Promise.all([
    jiraMyself(name, source, auth, get),
    get<OutcomeIssue>(
      source,
      auth,
      `/rest/api/2/issue/${encodeURIComponent(issueKey)}?fields=assignee,status,comment`,
    ),
  ]);
  const assigneeAccountId = issue.fields.assignee?.accountId ?? null;
  const myLatestCommentAt =
    (issue.fields.comment?.comments ?? [])
      .filter((c) => c.author?.accountId === me.accountId && !Number.isNaN(Date.parse(c.created)))
      .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
      .at(-1)?.created ?? null;
  return {
    assigneeAccountId,
    assignedToMe: assigneeAccountId === me.accountId,
    statusCategory: issue.fields.status?.statusCategory?.name ?? null,
    myLatestCommentAt,
  };
}

type IssueState = {
  key: string;
  fields: {
    summary: string;
    updated: string;
    status: { name: string };
    priority: { name: string } | null;
    assignee: User | null;
    reporter: User | null;
    comment: { comments: { id: string; author: User; body: string; created: string }[] };
  };
};

const COMMENTS = 3; // latest comments looked up with an issue

/** An issue asked for as "ABC-123", tried on each configured Jira site: its state and latest comments. */
export const resolveJiraIssue: Resolver = (want, item, cfg) =>
  /^[A-Z][A-Z0-9]*-\d+$/.test(want)
    ? Object.entries(cfg.collectors.jira).map(([name, source]) => ({
        for: item.ids[0]!,
        label: want,
        fetch: async ({ env }) => {
          const auth = jiraAuth(name, env);
          const [me, issue] = await Promise.all([
            jiraMyself(name, source, auth),
            jiraGet<IssueState>(
              source,
              auth,
              `/rest/api/2/issue/${want}?fields=summary,updated,status,priority,assignee,reporter,comment`,
            ),
          ]);
          return issueStateToSignals(name, source.url, me.accountId, issue);
        },
      }))
    : [];

export function issueStateToSignals(
  name: string,
  url: string,
  me: string,
  issue: IssueState,
): Signal[] {
  const { summary, updated, status, priority, assignee, reporter, comment } = issue.fields;
  const browse = `${url.replace(/\/$/, "")}/browse/${issue.key}`;
  const at = (iso: string) => ({
    ts: (Date.parse(iso) / 1000).toFixed(3),
    time: new Date(Date.parse(iso)).toISOString(),
  });
  const state: Signal = {
    key: `${name}:${issue.key}:state`,
    source: name,
    kind: "jira",
    channel: issue.key,
    ...at(updated),
    author: reporter?.displayName ?? "unknown",
    text: `${issue.key} "${summary}": ${status.name} · ${assignee ? `assigned to ${assignee.accountId === me ? "me" : assignee.displayName}` : "unassigned"}${priority ? ` · ${priority.name} priority` : ""} — ${browse}`,
    url: browse,
  };
  // People's comments only; automation and app users add noise, not context.
  const comments = comment.comments
    .filter((c) => c.author.accountType === "atlassian")
    .slice(-COMMENTS)
    .map((c): Signal => ({
      key: `${name}:${issue.key}:c${c.id}`,
      source: name,
      kind: "jira",
      channel: issue.key,
      ...at(c.created),
      author: c.author.displayName,
      ...(c.author.accountId === me ? { fromMe: true as const } : {}),
      text: `comment: ${summary} — ${mentions(c.body, me)}`,
      url: `${browse}?focusedCommentId=${c.id}`,
    }));
  return [state, ...comments];
}

export const jiraCollector: CollectorModule<JiraSource> = {
  kind: "jira",
  configSchema: jiraConfigSchema,
  secretEnvPrefix: "JIRA_",
  async collect(ctx) {
    const signals = await collectJira(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `jira/${ctx.instance}`;
    try {
      const auth = jiraAuth(ctx.instance, ctx.env);
      const me = await jiraGet<{ displayName: string }>(ctx.config, auth, "/rest/api/2/myself");
      return [{ status: "ok", name, detail: `${me.displayName} @ ${ctx.config.url}` }];
    } catch (e) {
      return [{ status: "fail", name, detail: (e as Error).message }];
    }
  },
};

collectorRegistry.register(jiraCollector);
