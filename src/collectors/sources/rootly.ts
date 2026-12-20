import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { credentials, fetchJson, type RetryOptions } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const rootlyConfigSchema = z
  .object({
    teams: z.array(z.string().min(1)).min(1).optional(),
    services: z.array(z.string().min(1)).min(1).optional(),
    environments: z.array(z.string().min(1)).min(1).optional(),
    include_resolved: z.boolean().default(false),
    ...CommonSourceFields,
  })
  .strict();
export type RootlySource = z.infer<typeof rootlyConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    rootly: RootlySource;
  }
}

export const ROOTLY_API = "https://api.rootly.com/v1/incidents";
const MAX_PAGES = 10;
const RESOLVED_STATUSES = new Set(["resolved", "cancelled"]);

export type RootlyResource = {
  id: string;
  type: string;
  attributes?: {
    name?: string | null;
    slug?: string | null;
  };
};

type InlineResource = {
  data?: RootlyResource | null;
};

type RelationshipRef = {
  id: string;
  type: string;
};

export type RootlyIncident = {
  id: string;
  type?: string;
  attributes: {
    sequential_id?: number | null;
    title: string;
    summary?: string | null;
    status: string;
    url?: string | null;
    short_url?: string | null;
    created_at?: string | null;
    started_at?: string | null;
    updated_at?: string | null;
    resolved_at?: string | null;
    severity?: {
      data?: {
        id?: string;
        attributes?: {
          name?: string | null;
          slug?: string | null;
          severity?: string | null;
        };
      } | null;
    } | null;
    user?: {
      data?: {
        attributes?: {
          full_name?: string | null;
          email?: string | null;
        };
      } | null;
    } | null;
    groups?: InlineResource[] | null;
    services?: InlineResource[] | null;
    environments?: InlineResource[] | null;
  };
  relationships?: {
    groups?: { data?: RelationshipRef[] | null };
    services?: { data?: RelationshipRef[] | null };
    environments?: { data?: RelationshipRef[] | null };
  };
};

export type RootlyPage = {
  data: RootlyIncident[];
  included?: RootlyResource[];
  links?: {
    next?: string | null;
  };
  meta?: {
    next_cursor?: string | null;
  };
};

export const rootlyKey = (name: string, env: Record<string, string | undefined>): string =>
  credentials(env, `ROOTLY_${name.toUpperCase()}_`, ["API_KEY"])[0]!;

export const rootlyGet = <T>(url: string, key: string, opts?: RetryOptions): Promise<T> =>
  fetchJson<T>(
    url,
    {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/vnd.api+json",
      },
    },
    opts,
  );

type NamedRef = { id: string; name?: string; slug?: string };

function resolveRefs(
  inline: InlineResource[] | null | undefined,
  rel: { data?: RelationshipRef[] | null } | undefined,
  includedByKey: ReadonlyMap<string, RootlyResource>,
): NamedRef[] {
  const seen = new Map<string, NamedRef>();
  for (const item of inline ?? []) {
    const d = item?.data;
    if (!d?.id) continue;
    seen.set(d.id, {
      id: d.id,
      ...(d.attributes?.name ? { name: d.attributes.name } : {}),
      ...(d.attributes?.slug ? { slug: d.attributes.slug } : {}),
    });
  }
  for (const ref of rel?.data ?? []) {
    if (!ref?.id) continue;
    const inc = includedByKey.get(`${ref.type}:${ref.id}`);
    const existing = seen.get(ref.id);
    seen.set(ref.id, {
      id: ref.id,
      ...(existing?.name || inc?.attributes?.name
        ? { name: existing?.name ?? inc?.attributes?.name ?? undefined }
        : {}),
      ...(existing?.slug || inc?.attributes?.slug
        ? { slug: existing?.slug ?? inc?.attributes?.slug ?? undefined }
        : {}),
    });
  }
  return [...seen.values()];
}

function matchesRefs(refs: readonly NamedRef[], wanted: readonly string[]): boolean {
  return refs.some((r) => {
    const id = r.id.toLowerCase();
    const name = r.name?.toLowerCase();
    const slug = r.slug?.toLowerCase();
    return wanted.some(
      (w) => id === w || (name !== undefined && name === w) || (slug !== undefined && slug === w),
    );
  });
}

function severityLabel(inc: RootlyIncident): string | undefined {
  const attr = inc.attributes.severity?.data?.attributes;
  return attr?.name?.trim() || attr?.severity?.trim() || attr?.slug?.trim() || undefined;
}

/** Collects Rootly incidents updated since `ctx.since`, filtered by teams, services, and environments. */
export async function collectRootly(
  name: string,
  source: RootlySource,
  ctx: CollectCtx,
  get: typeof rootlyGet = rootlyGet,
): Promise<Signal[]> {
  const key = rootlyKey(name, ctx.env);
  const baseParams = new URLSearchParams({
    include: "groups,services,environments",
    "filter[updated_at][gte]": ctx.since,
    sort: "-updated_at",
    "page[size]": "50",
  });
  if (!source.include_resolved) {
    baseParams.set("filter[status][not_in]", "resolved,cancelled");
  }

  const incidents: RootlyIncident[] = [];
  const included: RootlyResource[] = [];
  let nextUrl: string | null = `${ROOTLY_API}?${baseParams}`;

  for (let pageNum = 0; nextUrl && pageNum < MAX_PAGES; pageNum++) {
    const page: RootlyPage = await get<RootlyPage>(nextUrl, key);
    incidents.push(...page.data);
    if (page.included?.length) included.push(...page.included);

    if (page.meta?.next_cursor) {
      const nextParams = new URLSearchParams(baseParams);
      nextParams.set("page[after]", page.meta.next_cursor);
      nextUrl = `${ROOTLY_API}?${nextParams}`;
    } else if (page.links?.next) {
      nextUrl = page.links.next;
    } else {
      nextUrl = null;
    }
  }

  return incidentsToSignals(name, source, incidents, included);
}

/** Filters Rootly incidents by teams, services, environments, and status and converts them into Signals. */
export function incidentsToSignals(
  name: string,
  source: Pick<RootlySource, "teams" | "services" | "environments" | "include_resolved">,
  incidents: readonly RootlyIncident[],
  included: readonly RootlyResource[] = [],
): Signal[] {
  const includedByKey = new Map<string, RootlyResource>();
  for (const res of included) {
    includedByKey.set(`${res.type}:${res.id}`, res);
  }

  const wantedTeams = source.teams?.map((t) => t.toLowerCase());
  const wantedServices = source.services?.map((s) => s.toLowerCase());
  const wantedEnvs = source.environments?.map((e) => e.toLowerCase());

  return incidents.flatMap((inc) => {
    const status = inc.attributes.status;
    const statusLower = status.toLowerCase();
    if (!source.include_resolved && RESOLVED_STATUSES.has(statusLower)) return [];

    const teams = resolveRefs(inc.attributes.groups, inc.relationships?.groups, includedByKey);
    const services = resolveRefs(
      inc.attributes.services,
      inc.relationships?.services,
      includedByKey,
    );
    const envs = resolveRefs(
      inc.attributes.environments,
      inc.relationships?.environments,
      includedByKey,
    );

    if (wantedTeams && !matchesRefs(teams, wantedTeams)) return [];
    if (wantedServices && !matchesRefs(services, wantedServices)) return [];
    if (wantedEnvs && !matchesRefs(envs, wantedEnvs)) return [];

    const at =
      inc.attributes.updated_at ?? inc.attributes.started_at ?? inc.attributes.created_at ?? "";
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return [];

    const teamNames = teams.map((t) => t.name ?? t.slug ?? t.id);
    const serviceNames = services.map((s) => s.name ?? s.slug ?? s.id);
    const envNames = envs.map((e) => e.name ?? e.slug ?? e.id);
    const sev = severityLabel(inc);
    const tag = sev ? `${sev} · ${status}` : status;
    const seq = inc.attributes.sequential_id != null ? `INC-${inc.attributes.sequential_id} ` : "";

    const parts: string[] = [`[${tag}] ${seq}${inc.attributes.title}`];
    if (teamNames.length) parts.push(`teams: ${teamNames.join(", ")}`);
    if (serviceNames.length) parts.push(`services: ${serviceNames.join(", ")}`);
    if (envNames.length) parts.push(`env: ${envNames.join(", ")}`);

    let text = parts.join(" · ");
    const summary = inc.attributes.summary?.trim();
    if (summary) text += ` — ${summary}`;

    const link = inc.attributes.short_url ?? inc.attributes.url ?? undefined;
    const userAttr = inc.attributes.user?.data?.attributes;
    const author = userAttr?.full_name?.trim() || "Rootly";

    return [
      {
        key: `${name}:${inc.id}:${statusLower}`,
        source: name,
        kind: "rootly",
        channel:
          teamNames[0] ??
          serviceNames[0] ??
          (inc.attributes.sequential_id != null ? `INC-${inc.attributes.sequential_id}` : name),
        stream: inc.id,
        ts: (ms / 1000).toFixed(3),
        time: new Date(ms).toISOString(),
        author,
        ...(userAttr?.email ? { email: userAttr.email } : {}),
        text,
        ...(link ? { url: link } : {}),
      },
    ];
  });
}

export const rootlyCollector: CollectorModule<RootlySource> = {
  kind: "rootly",
  configSchema: rootlyConfigSchema,
  secretEnvPrefix: "ROOTLY_",
  async collect(ctx) {
    const signals = await collectRootly(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `rootly/${ctx.instance}`;
    try {
      const key = rootlyKey(ctx.instance, ctx.env);
      try {
        const me = await rootlyGet<{
          data?: { attributes?: { full_name?: string; email?: string } };
        }>("https://api.rootly.com/v1/users/me", key);
        const who = me.data?.attributes?.full_name || me.data?.attributes?.email;
        if (who) return [{ status: "ok", name, detail: who }];
      } catch (e) {
        if (!(e instanceof Error) || !/HTTP (403|404)\b/.test(e.message)) throw e;
      }
      const page = await rootlyGet<RootlyPage>(`${ROOTLY_API}?page%5Bsize%5D=1`, key);
      return [
        {
          status: "ok",
          name,
          detail: `authenticated (${page.data.length} recent incident sample)`,
        },
      ];
    } catch (e) {
      return [{ status: "fail", name, detail: (e as Error).message }];
    }
  },
};

collectorRegistry.register(rootlyCollector);
