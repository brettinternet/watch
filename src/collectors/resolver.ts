import type { Config } from "../core/config";
import type { Signal } from "../core/types";
import type { SlackServer } from "./sources/slack";

/** One read-only look-up; `for` is the message id it explains. */
export type Lookup = {
  for: string;
  /** What it fetches, e.g. "acme/api#7"; one label is looked up once per item. */
  label: string;
  /** The PR it checks, as a follow-up ref, so the ask's loop can watch it. */
  pr?: string;
  fetch: (ctx: LookupCtx) => Promise<Signal[]>;
};

export type LookupCtx = {
  env: Record<string, string | undefined>;
  servers: Map<string, SlackServer>;
};

/** A flagged item as resolvers see it: its message ids, and the message behind each. */
export type Wanting = { ids: string[]; at: (id: string) => Signal | undefined };

/**
 * Turns one look-up the LLM asked for into read-only fetches within a source kind's configured
 * scope, none when the request isn't one it handles or reaches outside that scope. Several
 * fetches for one request, e.g. an issue id in each workspace, are tried until one finds it.
 */
export type Resolver = (want: string, item: Wanting, cfg: Config) => Lookup[];
