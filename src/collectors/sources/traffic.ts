import { z } from "zod";
import { CommonSourceFields, Point } from "../../core/config";
import { credentials, fetchJson } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const trafficConfigSchema = z
  .object({
    url: z.url(), // 511 site with the IBI developer API (/api/v2/get/event)
    areas: z.array(z.object({ ...Point, km: z.number().positive().default(10) }).strict()).min(1),
    ...CommonSourceFields,
  })
  .strict();
export type TrafficSource = z.infer<typeof trafficConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    traffic: TrafficSource;
  }
}

/** One event from an IBI 511 developer API; times are Unix seconds. */
export type Event = {
  ID: number;
  Organization?: string;
  RoadwayName: string;
  DirectionOfTravel: string;
  Description: string;
  Reported: number | null;
  StartDate: number | null;
  Latitude: number;
  Longitude: number;
  LatitudeSecondary?: number | null;
  LongitudeSecondary?: number | null;
  EventType: string;
  IsFullClosure: boolean;
  Severity: string;
};

export async function trafficEvents(
  name: string,
  source: TrafficSource,
  env: Record<string, string | undefined>,
): Promise<Event[]> {
  const [key] = credentials(env, `TRAFFIC_${name.toUpperCase()}_`, ["API_KEY"]);
  const query = new URLSearchParams({ key: key!, format: "json" });
  return fetchJson<Event[]>(`${source.url.replace(/\/$/, "")}/api/v2/get/event?${query}`);
}

/** Active major incidents and closures within the source's areas. */
export async function collectTraffic(
  name: string,
  source: TrafficSource,
  ctx: CollectCtx,
): Promise<Signal[]> {
  return eventsToSignals(name, source, await trafficEvents(name, source, ctx.env), Date.now());
}

/** Great-circle distance in km. */
function km(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 12_742 * Math.asin(Math.sqrt(a));
}

/**
 * Keeps started crashes, incidents, and closures that block every lane or are rated Major, with
 * either end inside an area. Roadwork and lesser events are noise. Each event is its own cursor
 * stream, so one escalated after newer events were handled still arrives, once.
 */
export function eventsToSignals(
  name: string,
  source: TrafficSource,
  events: Event[],
  now: number,
): Signal[] {
  const near = (e: Event) =>
    source.areas.some(
      (a) =>
        km(a.lat, a.lon, e.Latitude, e.Longitude) <= a.km ||
        (e.LatitudeSecondary != null &&
          e.LongitudeSecondary != null &&
          km(a.lat, a.lon, e.LatitudeSecondary, e.LongitudeSecondary) <= a.km),
    );
  const baseUrl = source.url.replace(/\/$/, "");
  return events
    .filter(
      (e) =>
        e.EventType !== "roadwork" &&
        (e.IsFullClosure || e.Severity === "Major") &&
        (e.StartDate ?? 0) * 1000 <= now &&
        near(e),
    )
    .map((e) => {
      const ts = Math.max(e.Reported ?? 0, e.StartDate ?? 0);
      const dir = e.DirectionOfTravel?.trim() ?? "";
      const dirPart = dir && !/^(?:unknown|none|n\/a)$/i.test(dir) ? `, ${dir}` : "";
      const headline = e.IsFullClosure ? "Full closure" : `${e.Severity} ${e.EventType}`;
      return {
        key: `${name}:${e.ID}`,
        source: name,
        kind: "traffic",
        channel: e.RoadwayName,
        stream: String(e.ID),
        ts: String(ts),
        time: new Date(ts * 1000).toISOString(),
        author: e.Organization || name,
        text: `${headline}${dirPart}: ${e.Description}`,
        url: Number.isFinite(e.ID)
          ? `${baseUrl}/Event/Incidents/${encodeURIComponent(String(e.ID))}`
          : baseUrl,
      };
    });
}

export const trafficCollector: CollectorModule<TrafficSource> = {
  kind: "traffic",
  configSchema: trafficConfigSchema,
  secretEnvPrefix: "TRAFFIC_",
  nonCritical: true,
  async collect(ctx) {
    const signals = await collectTraffic(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    const name = `traffic/${ctx.instance}`;
    try {
      const events = await trafficEvents(ctx.instance, ctx.config, ctx.env);
      return [{ status: "ok", name, detail: `${events.length} events @ ${ctx.config.url}` }];
    } catch (e) {
      return [{ status: "fail", name, detail: (e as Error).message }];
    }
  },
};

collectorRegistry.register(trafficCollector);
