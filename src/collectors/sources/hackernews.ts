import { z } from "zod";
import { CommonSourceFields } from "../../core/config";
import { fetchJson } from "../../core/http";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";

export const hackernewsConfigSchema = z
  .object({ min_points: z.number().int().positive().default(1000), ...CommonSourceFields })
  .strict();
export type HackernewsSource = z.infer<typeof hackernewsConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    hackernews: HackernewsSource;
  }
}

type Hit = {
  objectID: string;
  title: string;
  url: string | null;
  author: string;
  points: number;
  num_comments: number;
  created_at_i: number;
};

/**
 * Stories posted since `ctx.since` with at least `min_points`, through HN's Algolia search.
 * Each story is its own cursor stream: one crosses the threshold hours after it's posted, so it
 * can arrive after newer stories already advanced a shared cursor past it.
 */
export async function collectHackernews(
  name: string,
  source: HackernewsSource,
  ctx: CollectCtx,
): Promise<Signal[]> {
  const since = Math.floor(Date.parse(ctx.since) / 1000);
  const query = new URLSearchParams({
    tags: "story",
    numericFilters: `points>=${source.min_points},created_at_i>=${since}`,
    hitsPerPage: "100",
  });
  const { hits } = await fetchJson<{ hits: Hit[] }>(
    `https://hn.algolia.com/api/v1/search_by_date?${query}`,
  );
  return hits.map((h) => ({
    key: `${name}:${h.objectID}`,
    source: name,
    kind: "hackernews",
    channel: "Hacker News",
    stream: h.objectID,
    ts: String(h.created_at_i),
    time: new Date(h.created_at_i * 1000).toISOString(),
    author: h.author,
    text: `${h.title} (${h.points} points, ${h.num_comments} comments)${h.url ? ` — ${h.url}` : ""}`,
    url: `https://news.ycombinator.com/item?id=${h.objectID}`,
  }));
}

export const hackernewsCollector: CollectorModule<HackernewsSource> = {
  kind: "hackernews",
  configSchema: hackernewsConfigSchema,
  nonCritical: true,
  async collect(ctx) {
    const signals = await collectHackernews(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
};

collectorRegistry.register(hackernewsCollector);
