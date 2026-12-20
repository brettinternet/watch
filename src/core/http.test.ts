import { expect, test } from "bun:test";
import { fetchConditional, fetchJson, fetchWithRetry, type HttpCache } from "./http";

test("fetchJson retries transient 5xx and network errors with jitter and does not retry 4xx", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    if (calls === 1) return new Response("bad gateway", { status: 502 });
    if (calls === 2) throw new Error("socket reset");
    return Response.json({ ok: true });
  };
  const data = await fetchJson<{ ok: boolean }>(
    "https://example.test/api",
    {},
    {
      fetch: mockFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5, // 1.0x multiplier
    },
  );
  expect(data).toEqual({ ok: true });
  expect(calls).toBe(3);
  expect(sleeps).toEqual([1_000, 3_000]);

  // 404 is not retried
  let badCalls = 0;
  await expect(
    fetchJson(
      "https://example.test/missing",
      {},
      {
        fetch: async () => {
          badCalls++;
          return new Response("not found", { status: 404 });
        },
        sleep: async () => {},
      },
    ),
  ).rejects.toThrow("HTTP 404");
  expect(badCalls).toBe(1);
});

test("fetchWithRetry respects Retry-After seconds and HTTP-date on 429", async () => {
  const sleeps: number[] = [];
  const fixedNow = Date.parse("2026-12-05T12:00:00Z");
  let calls = 0;
  const res = await fetchWithRetry(
    "https://example.test/rate",
    {},
    {
      fetch: async () => {
        calls++;
        if (calls === 1)
          return new Response("slow down", { status: 429, headers: { "Retry-After": "4" } });
        if (calls === 2)
          return new Response("slow down", {
            status: 429,
            headers: { "Retry-After": "Sat, 05 Dec 2026 12:00:07 GMT" },
          });
        return new Response("ok", { status: 200 });
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => fixedNow,
    },
  );
  expect(res.status).toBe(200);
  expect(calls).toBe(3);
  expect(sleeps).toEqual([4_000, 7_000]);
});

test("fetchConditional persists ETag and Last-Modified and returns undefined on 304", async () => {
  const cache: HttpCache = {};
  const seenHeaders: Headers[] = [];
  let calls = 0;
  const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    seenHeaders.push(new Headers(init?.headers));
    if (calls === 1) {
      return new Response("body-1", {
        status: 200,
        headers: {
          ETag: '"v1"',
          "Last-Modified": "Sat, 05 Dec 2026 10:00:00 GMT",
        },
      });
    }
    return new Response(null, { status: 304 });
  };

  const first = await fetchConditional(
    "https://example.test/feed",
    {},
    { cache, retry: { fetch: mockFetch } },
  );
  expect(await first?.text()).toBe("body-1");
  expect(cache["https://example.test/feed"]).toEqual({
    etag: '"v1"',
    lastModified: "Sat, 05 Dec 2026 10:00:00 GMT",
  });

  const second = await fetchConditional(
    "https://example.test/feed",
    {},
    { cache, retry: { fetch: mockFetch } },
  );
  expect(second).toBeUndefined();
  expect(seenHeaders[1]?.get("if-none-match")).toBe('"v1"');
  expect(seenHeaders[1]?.get("if-modified-since")).toBe("Sat, 05 Dec 2026 10:00:00 GMT");
});
