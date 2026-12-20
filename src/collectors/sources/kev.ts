import { z } from "zod";
import { CommonSourceFields, Schedule } from "../../core/config";
import { fetchConditional, type RetryOptions } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const KEV_DEFAULT_SCHEDULE = "0 8,14,20 * * *";

export const kevConfigSchema = z
  .object({
    match: z.array(z.string().min(1)).min(1),
    ...CommonSourceFields,
    schedule: Schedule.prefault(KEV_DEFAULT_SCHEDULE),
  })
  .strict();
export type KevSource = z.infer<typeof kevConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    kev: KevSource;
  }
}

export const KEV_URL =
  "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";

export type Vuln = {
  cveID: string;
  vendorProject: string;
  product: string;
  vulnerabilityName: string;
  dateAdded: string;
  shortDescription: string;
  requiredAction: string;
  knownRansomwareCampaignUse: string;
};

/** CISA's catalog of vulnerabilities exploited in the wild, matched to software I use. */
export async function collectKev(
  name: string,
  source: KevSource,
  ctx?: Pick<CollectCtx, "httpCache">,
  opts?: { url?: string; retry?: RetryOptions },
): Promise<Signal[]> {
  const res = await fetchConditional(
    opts?.url ?? KEV_URL,
    {},
    { cache: ctx?.httpCache, retry: opts?.retry },
  );
  if (!res) return [];
  const { vulnerabilities } = (await res.json()) as { vulnerabilities: Vuln[] };
  return vulnsToSignals(name, source, vulnerabilities);
}

/**
 * Keeps entries whose vendor or product contains a `match`, case-insensitively. `dateAdded` is
 * only a date, so ts is its last second: an entry published late in the UTC day still lands
 * within `max_age` of the next run. Each CVE is its own cursor stream.
 */
export function vulnsToSignals(name: string, source: KevSource, vulns: Vuln[]): Signal[] {
  const wanted = source.match.map((m) => m.toLowerCase());
  return vulns
    .filter((v) => {
      const what = `${v.vendorProject} ${v.product}`.toLowerCase();
      return wanted.some((m) => what.includes(m));
    })
    .map((v) => {
      const added = Date.parse(`${v.dateAdded}T23:59:59Z`);
      return {
        key: `${name}:${v.cveID}`,
        source: name,
        kind: "kev",
        channel: `${v.vendorProject} ${v.product}`,
        stream: v.cveID,
        ts: String(added / 1000),
        time: new Date(added).toISOString(),
        author: "CISA",
        text: `${v.cveID} ${v.vulnerabilityName}: ${v.shortDescription}${v.knownRansomwareCampaignUse === "Known" ? " Used in ransomware." : ""}`,
        url: `https://nvd.nist.gov/vuln/detail/${v.cveID}`,
      };
    });
}

export const kevCollector: CollectorModule<KevSource> = {
  kind: "kev",
  configSchema: kevConfigSchema,
  defaultSchedule: KEV_DEFAULT_SCHEDULE,
  nonCritical: true,
  async collect(ctx) {
    const signals = await collectKev(ctx.instance, ctx.config, {
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
};

collectorRegistry.register(kevCollector);
