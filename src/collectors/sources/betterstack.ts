import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { credentials, fetchJson, type RetryOptions } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const betterstackConfigSchema = z
  .object({
    teams: z.array(z.string().min(1)).min(1).optional(),
    apps: z.array(z.string().min(1)).min(1).optional(),
    include_resolved: z.boolean().default(false),
    ...CommonSourceFields,
  })
  .strict();
export type BetterstackSource = z.infer<typeof betterstackConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    betterstack: BetterstackSource;
  }
}

export const BETTERSTACK_API = "https://incidents.betterstack.com/api/v8/incidents";
const MAX_PAGES = 10;
const TEAM_ID_RE = /^t[1-9]\d*$/;

type Actor = string | { name?: string | null; email?: string | null } | null | undefined;

export type BetterstackIncident = {
  id: string;
  type?: string;
  attributes: {
    name: string;
    cause?: string | null;
    status: string;
    url?: string | null;
    origin_url?: string | null;
    web_url?: string | null;
    team_id?: string | null;
    team_name?: string | null;
    started_at: string;
    acknowledged_at?: string | null;
    acknowledged_by?: Actor;
    resolved_at?: string | null;
    resolved_by?: Actor;
    metadata?: Record<string, unknown> | null;
  };
  relationships?: {
    monitor?: { data: { id: string; type?: string } | null };
    heartbeat?: { data: { id: string; type?: string } | null };
  };
};

export type BetterstackPage = {
  data: BetterstackIncident[];
  pagination?: {
    next?: string | null;
    total_count?: number;
  };
};

export const betterstackToken = (name: string, env: Record<string, string | undefined>): string =>
  credentials(env, `BETTERSTACK_${name.toUpperCase()}_`, ["API_TOKEN"])[0]!;

export const betterstackGet = <T>(url: string, token: string, opts?: RetryOptions): Promise<T> =>
  fetchJson<T>(
    url,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    },
    opts,
  );

function actorName(actor: Actor): string | undefined {
  if (!actor) return undefined;
  if (typeof actor === "string") return actor.trim() || undefined;
  return actor.name?.trim() || actor.email?.trim() || undefined;
}

function metadataStrings(metadata: Record<string, unknown> | null | undefined): string[] {
  if (!metadata) return [];
  const out: string[] = [];
  const pushItem = (item: unknown) => {
    if (typeof item === "string") {
      out.push(item);
    } else if (item && typeof item === "object") {
      const obj = item as { value?: unknown; name?: unknown };
      if (typeof obj.value === "string") out.push(obj.value);
      if (typeof obj.name === "string") out.push(obj.name);
    }
  };
  for (const val of Object.values(metadata)) {
    if (Array.isArray(val)) {
      for (const item of val) pushItem(item);
    } else {
      pushItem(val);
    }
  }
  return out;
}

function latestIso(inc: BetterstackIncident): string {
  const candidates = [
    inc.attributes.resolved_at,
    inc.attributes.acknowledged_at,
    inc.attributes.started_at,
  ].filter((t): t is string => Boolean(t) && Number.isFinite(Date.parse(t!)));
  if (!candidates.length) return inc.attributes.started_at;
  return candidates.reduce((best, cur) => (Date.parse(cur) > Date.parse(best) ? cur : best));
}

function matchesTeams(inc: BetterstackIncident, wanted: readonly string[]): boolean {
  const teamId = inc.attributes.team_id?.toLowerCase();
  const teamName = inc.attributes.team_name?.toLowerCase();
  return wanted.some(
    (w) => (teamId !== undefined && teamId === w) || (teamName !== undefined && teamName === w),
  );
}

function matchesApps(inc: BetterstackIncident, wanted: readonly string[]): boolean {
  const monitorId = inc.relationships?.monitor?.data?.id?.toLowerCase();
  const heartbeatId = inc.relationships?.heartbeat?.data?.id?.toLowerCase();
  const name = inc.attributes.name.toLowerCase();
  const url = inc.attributes.url?.toLowerCase() ?? "";
  const originUrl = inc.attributes.origin_url?.toLowerCase() ?? "";
  const meta = metadataStrings(inc.attributes.metadata).map((s) => s.toLowerCase());
  return wanted.some(
    (w) =>
      (monitorId !== undefined && monitorId === w) ||
      (heartbeatId !== undefined && heartbeatId === w) ||
      name.includes(w) ||
      url.includes(w) ||
      originUrl.includes(w) ||
      meta.some((m) => m === w),
  );
}

/** Collects Better Stack Uptime/Incidents filtered by configured teams and apps. */
export async function collectBetterstack(
  name: string,
  source: BetterstackSource,
  ctx: CollectCtx,
  get: typeof betterstackGet = betterstackGet,
): Promise<Signal[]> {
  const token = betterstackToken(name, ctx.env);
  const query = new URLSearchParams({ per_page: "50", sort: "-started_at" });
  if (!source.include_resolved) {
    query.set("resolved", "false");
  } else {
    // Better Stack `from` uses UTC day boundaries; step back 1 day so recent incidents aren't clipped.
    const fromMs = Date.parse(ctx.since) - 86_400_000;
    if (Number.isFinite(fromMs)) query.set("from", new Date(fromMs).toISOString().slice(0, 10));
  }
  if (source.teams?.length === 1 && TEAM_ID_RE.test(source.teams[0]!)) {
    query.set("team_id", source.teams[0]!);
  }

  const incidents: BetterstackIncident[] = [];
  let nextUrl: string | null = `${BETTERSTACK_API}?${query}`;
  const sinceMs = Date.parse(ctx.since);

  for (let pageNum = 0; nextUrl && pageNum < MAX_PAGES; pageNum++) {
    const page: BetterstackPage = await get<BetterstackPage>(nextUrl, token);
    incidents.push(...page.data);
    if (
      source.include_resolved &&
      Number.isFinite(sinceMs) &&
      page.data.length > 0 &&
      page.data.every((inc) => Date.parse(latestIso(inc)) < sinceMs)
    ) {
      break;
    }
    nextUrl = page.pagination?.next ?? null;
  }

  return incidentsToSignals(name, source, incidents);
}

/** Filters Better Stack incidents by team/app/status and converts them into Signals. */
export function incidentsToSignals(
  name: string,
  source: Pick<BetterstackSource, "teams" | "apps" | "include_resolved">,
  incidents: readonly BetterstackIncident[],
): Signal[] {
  const wantedTeams = source.teams?.map((t) => t.toLowerCase());
  const wantedApps = source.apps?.map((a) => a.toLowerCase());

  return incidents.flatMap((inc) => {
    const status = inc.attributes.status;
    const statusLower = status.toLowerCase();
    if (statusLower === "unconfirmed") return [];
    if (!source.include_resolved && statusLower === "resolved") return [];
    if (wantedTeams && !matchesTeams(inc, wantedTeams)) return [];
    if (wantedApps && !matchesApps(inc, wantedApps)) return [];

    const at = latestIso(inc);
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return [];

    const parts: string[] = [`[${status}] ${inc.attributes.name}`];
    if (inc.attributes.cause) parts[0] += `: ${inc.attributes.cause}`;
    if (inc.attributes.team_name) parts.push(`team ${inc.attributes.team_name}`);
    if (inc.attributes.url) parts.push(inc.attributes.url);
    const ack = actorName(inc.attributes.acknowledged_by);
    if (ack && statusLower === "acknowledged") parts.push(`ack by ${ack}`);
    const res = actorName(inc.attributes.resolved_by);
    if (res && statusLower === "resolved") parts.push(`resolved by ${res}`);

    const link =
      inc.attributes.web_url ?? inc.attributes.origin_url ?? inc.attributes.url ?? undefined;

    return [
      {
        key: `${name}:${inc.id}:${statusLower}`,
        source: name,
        kind: "betterstack",
        channel: inc.attributes.team_name || inc.attributes.name || name,
        stream: inc.id,
        ts: (ms / 1000).toFixed(3),
        time: new Date(ms).toISOString(),
        author: "BetterStack",
        text: parts.join(" · "),
        ...(link ? { url: link } : {}),
      },
    ];
  });
}

export const betterstackCollector: CollectorModule<BetterstackSource> = {
  kind: "betterstack",
  configSchema: betterstackConfigSchema,
  secretEnvPrefix: "BETTERSTACK_",
  async collect(ctx) {
    const signals = await collectBetterstack(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `betterstack/${ctx.instance}`;
    try {
      const token = betterstackToken(ctx.instance, ctx.env);
      const query = new URLSearchParams({ per_page: "1" });
      if (ctx.config.teams?.length === 1 && TEAM_ID_RE.test(ctx.config.teams[0]!))
        query.set("team_id", ctx.config.teams[0]!);
      const page = await betterstackGet<BetterstackPage>(`${BETTERSTACK_API}?${query}`, token);
      const count = page.pagination?.total_count ?? page.data.length;
      return [{ status: "ok", name, detail: `authenticated (${count} incidents)` }];
    } catch (e) {
      return [{ status: "fail", name, detail: (e as Error).message }];
    }
  },
};

collectorRegistry.register(betterstackCollector);
