import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { credentials, fetchJson } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";
import type { Resolver } from "../resolver";

export const linearConfigSchema = z.object(CommonSourceFields).strict();
export type LinearSource = z.infer<typeof linearConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    linear: LinearSource;
  }
}

/** Inbox categories that are a direct ask. Status changes, subscriptions, reactions, PR
 * reviews, and the rest are dropped before triage. */
const CATEGORIES = new Set(["assignments", "mentions", "commentsAndReplies"]);

const COMMENT = "comment { body url externalUser { id } botActor { id } syncedWith { service } }";
const QUERY = `query ($since: DateTimeOrDuration!, $after: String) {
  notifications(first: 100, after: $after, filter: { createdAt: { gte: $since } }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id type category createdAt readAt snoozedUntilAt
      actor { name email } botActor { id } externalUserActor { id }
      ... on IssueNotification { issue { identifier title url } ${COMMENT} }
      ... on ProjectNotification { project { name url } ${COMMENT} }
    }
  }
}`;

type Comment = {
  body: string;
  url: string;
  externalUser: object | null;
  botActor: object | null;
  syncedWith: object[] | null;
};

export type Notification = {
  id: string;
  type: string;
  category: string;
  createdAt: string;
  readAt: string | null;
  snoozedUntilAt: string | null;
  actor: { name: string; email?: string } | null;
  botActor: object | null;
  externalUserActor: object | null;
  issue?: { identifier: string; title: string; url: string };
  project?: { name: string; url: string };
  comment?: Comment | null;
};

type Page = {
  notifications: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Notification[];
  };
};

export const linearKey = (name: string, env: Record<string, string | undefined>) =>
  credentials(env, `LINEAR_${name.toUpperCase()}_`, ["API_KEY"])[0]!;

export async function linearQuery<T>(key: string, query: string, variables = {}): Promise<T> {
  const body = await fetchJson<{ data?: T; errors?: { message: string }[] }>(
    "https://api.linear.app/graphql",
    {
      method: "POST",
      headers: { Authorization: key, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    },
  );
  if (body.errors?.length || !body.data)
    throw new Error(`linear: ${body.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
  return body.data;
}

/** How far back the inbox is read, so follow-ups can still see an old ask leave it. */
export const LINEAR_LOOKBACK_MS = 14 * 86_400_000;

/**
 * Unread Linear inbox notifications from people, back to `ctx.since` or LINEAR_LOOKBACK_MS,
 * whichever is earlier; cursors keep the older ones from triaging again.
 */
export async function collectLinear(name: string, ctx: CollectCtx): Promise<Signal[]> {
  const key = linearKey(name, ctx.env);
  const since = new Date(
    Math.min(Date.parse(ctx.since), Date.now() - LINEAR_LOOKBACK_MS),
  ).toISOString();
  const nodes: Notification[] = [];
  let after: string | null = null;
  do {
    const page: Page = await linearQuery(key, QUERY, {
      since,
      after,
    });
    nodes.push(...page.notifications.nodes);
    after = page.notifications.pageInfo.hasNextPage ? page.notifications.pageInfo.endCursor : null;
  } while (after);
  return notificationsToSignals(name, nodes, Date.now());
}

/** Keeps unread, unsnoozed asks from a teammate. Anything an integration, bot, or synced
 * external user (GitHub, Slack) caused is a mirror of a source watched elsewhere. */
export function notificationsToSignals(name: string, nodes: Notification[], now: number): Signal[] {
  return nodes.flatMap((n) => {
    const target = n.issue
      ? { channel: n.issue.identifier, title: n.issue.title, url: n.issue.url }
      : n.project
        ? { channel: n.project.name, title: n.project.name, url: n.project.url }
        : undefined;
    const c = n.comment;
    const mirrored =
      !n.actor ||
      n.botActor ||
      n.externalUserActor ||
      (c && (c.externalUser || c.botActor || c.syncedWith?.length));
    const snoozed = n.snoozedUntilAt && Date.parse(n.snoozedUntilAt) > now;
    if (!target || mirrored || n.readAt || snoozed || !CATEGORIES.has(n.category)) return [];
    return [
      {
        key: `${name}:${n.id}`,
        source: name,
        kind: "linear",
        channel: target.channel,
        ts: (Date.parse(n.createdAt) / 1000).toFixed(3),
        time: n.createdAt,
        author: n.actor!.name,
        ...(n.actor!.email ? { email: n.actor!.email } : {}),
        text: `${n.type}: ${target.title}${c ? ` — ${c.body}` : ""}`,
        url: c?.url ?? target.url,
      },
    ];
  });
}

type IssueComment = {
  id: string;
  body: string;
  createdAt: string;
  url: string;
  user: { id: string; name: string } | null;
  botActor: object | null;
  externalUser: object | null;
  syncedWith: object[] | null;
};

export type Issue = {
  identifier: string;
  title: string;
  url: string;
  updatedAt: string;
  priorityLabel: string;
  state: { name: string };
  assignee: { name: string } | null;
  creator: { name: string } | null;
  comments?: { nodes: IssueComment[] };
};

const COMMENTS = 3; // latest comments looked up with an issue

const ISSUE_QUERY = `query ($id: String!) {
  viewer { id }
  issue(id: $id) {
    identifier title url updatedAt priorityLabel
    state { name }
    assignee { name }
    creator { name }
    comments(first: 10, orderBy: createdAt) {
      nodes { id body createdAt url user { id name } botActor { id } externalUser { id } syncedWith { service } }
    }
  }
}`;

export function issueStateToSignals(name: string, viewerId: string, issue: Issue): Signal[] {
  const state: Signal = {
    key: `${name}:${issue.identifier}:state`,
    source: name,
    kind: "linear",
    channel: issue.identifier,
    ts: (Date.parse(issue.updatedAt) / 1000).toFixed(3),
    time: issue.updatedAt,
    author: issue.creator?.name ?? "unknown",
    text: `${issue.identifier} "${issue.title}": ${issue.state.name} · ${issue.assignee ? `assigned to ${issue.assignee.name}` : "unassigned"} · ${issue.priorityLabel} priority — ${issue.url}`,
    url: issue.url,
  };
  // People's comments only; bots, external users, and synced mirrors add noise, not context.
  const comments = (issue.comments?.nodes ?? [])
    .filter((c) => c.user && !c.botActor && !c.externalUser && !c.syncedWith?.length)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(-COMMENTS)
    .map((c): Signal => ({
      key: `${name}:${issue.identifier}:c${c.id}`,
      source: name,
      kind: "linear",
      channel: issue.identifier,
      ts: (Date.parse(c.createdAt) / 1000).toFixed(3),
      time: c.createdAt,
      author: c.user!.name,
      ...(viewerId && c.user!.id === viewerId ? { fromMe: true as const } : {}),
      text: `comment: ${issue.title} — ${c.body}`,
      url: c.url,
    }));
  return [state, ...comments];
}

/** A Linear issue's current state and latest comments for triage context, looked up on the LLM's request. */
export async function issueState(
  name: string,
  id: string,
  env: CollectCtx["env"],
): Promise<Signal[]> {
  const { viewer, issue } = await linearQuery<{ viewer: { id: string }; issue: Issue }>(
    linearKey(name, env),
    ISSUE_QUERY,
    { id },
  );
  return issueStateToSignals(name, viewer.id, issue);
}

/** An issue asked for as "ABC-123", which names no workspace, so each configured one is tried. */
export const resolveIssue: Resolver = (want, item, cfg) =>
  /^[A-Z][A-Z0-9]*-\d+$/.test(want)
    ? Object.keys(cfg.collectors.linear).map((name) => ({
        for: item.ids[0]!,
        label: want,
        fetch: ({ env }) => issueState(name, want, env),
      }))
    : [];

export const linearCollector: CollectorModule<LinearSource> = {
  kind: "linear",
  configSchema: linearConfigSchema,
  secretEnvPrefix: "LINEAR_",
  async collect(ctx) {
    const signals = await collectLinear(ctx.instance, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `linear/${ctx.instance}`;
    try {
      const { viewer } = await linearQuery<{ viewer: { name: string } }>(
        linearKey(ctx.instance, ctx.env),
        "{ viewer { name } }",
      );
      return [{ status: "ok", name, detail: viewer.name }];
    } catch (e) {
      return [{ status: "fail", name, detail: (e as Error).message }];
    }
  },
};

collectorRegistry.register(linearCollector);
