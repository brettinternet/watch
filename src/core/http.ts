export type RetryOptions = {
  /** Maximum retry attempts after the initial request (default 2). */
  retries?: number;
  /** Per-attempt timeout in ms (default 30_000). */
  timeoutMs?: number;
  /** Base backoff delays in ms before jitter (default [1_000, 3_000]). */
  baseDelaysMs?: readonly number[];
  /** Upper bound for honoring a Retry-After header in ms (default 30_000). */
  maxRetryAfterMs?: number;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

export type HttpCacheEntry = { etag?: string; lastModified?: string };
export type HttpCache = Record<string, HttpCacheEntry>;

const DEFAULT_DELAYS_MS = [1_000, 3_000] as const;

const isRetryableStatus = (status: number) => status === 429 || (status >= 500 && status <= 599);

/** Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into ms, or undefined. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function backoffDelay(
  attempt: number,
  retryAfterHeader: string | null,
  opts: {
    baseDelaysMs: readonly number[];
    maxRetryAfterMs: number;
    random: () => number;
    now: () => number;
  },
): number {
  const retryAfter = parseRetryAfter(retryAfterHeader, opts.now());
  if (retryAfter !== undefined) return Math.min(retryAfter, opts.maxRetryAfterMs);
  const base = opts.baseDelaysMs[attempt] ?? opts.baseDelaysMs.at(-1) ?? 1_000;
  return Math.round(base * (0.75 + opts.random() * 0.5));
}

/** Reads `<prefix><KEY>` for each key, so a source sees only its own credentials. */
export function credentials(
  env: Record<string, string | undefined>,
  prefix: string,
  keys: string[],
): string[] {
  const missing = keys.filter((k) => !env[`${prefix}${k}`]);
  if (missing.length)
    throw new Error(`set ${missing.map((k) => prefix + k).join(" and ")} in .env.local`);
  return keys.map((k) => env[`${prefix}${k}`]!);
}

/**
 * HTTP fetch with per-attempt timeout and jittered retries on transient 429, 5xx, and network
 * errors. Respects `Retry-After` when present and never retries non-429 4xx responses.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<Response> {
  const retries = opts.retries ?? 2;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const baseDelaysMs = opts.baseDelaysMs ?? DEFAULT_DELAYS_MS;
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? 30_000;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;

  for (let attempt = 0; ; attempt++) {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(url, { ...init, signal });
    } catch (e) {
      if (attempt >= retries || init.signal?.aborted) throw e;
      await sleep(backoffDelay(attempt, null, { baseDelaysMs, maxRetryAfterMs, random, now }));
      continue;
    }
    if (!isRetryableStatus(res.status) || attempt >= retries) return res;
    const delay = backoffDelay(attempt, res.headers.get("retry-after"), {
      baseDelaysMs,
      maxRetryAfterMs,
      random,
      now,
    });
    await res.body?.cancel().catch(() => {});
    await sleep(delay);
  }
}

/**
 * Conditional GET with ETag / Last-Modified validators stored in `cache`. Returns `undefined` on
 * `304 Not Modified` so callers skip reading and parsing the body. Throws on non-2xx responses.
 */
export async function fetchConditional(
  url: string,
  init: RequestInit = {},
  opts: { cache?: HttpCache; cacheKey?: string; retry?: RetryOptions } = {},
): Promise<Response | undefined> {
  const key = opts.cacheKey ?? url;
  const entry = opts.cache?.[key];
  const headers = new Headers(init.headers);
  if (entry?.etag && !headers.has("if-none-match")) headers.set("if-none-match", entry.etag);
  if (entry?.lastModified && !headers.has("if-modified-since"))
    headers.set("if-modified-since", entry.lastModified);

  const res = await fetchWithRetry(url, { ...init, headers }, opts.retry);
  if (res.status === 304) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!res.ok) {
    const body = await res.text();
    const path = new URL(url).pathname;
    throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  if (opts.cache) {
    const etag = res.headers.get("etag") ?? undefined;
    const lastModified = res.headers.get("last-modified") ?? undefined;
    if (etag || lastModified) {
      opts.cache[key] = {
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
      };
    } else {
      delete opts.cache[key];
    }
  }
  return res;
}

/** JSON request with timeout and transient retries. A non-2xx response throws with its status and a body excerpt. */
export async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
  opts?: RetryOptions,
): Promise<T> {
  const res = await fetchWithRetry(url, init, opts);
  const body = await res.text();
  if (!res.ok) {
    const path = new URL(url).pathname;
    throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  return JSON.parse(body) as T;
}
