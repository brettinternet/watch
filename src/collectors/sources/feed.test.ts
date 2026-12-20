import { expect, test } from "bun:test";
import type { HttpCache } from "../../core/http";
import { collectFeed, feedToSignals } from "./feed";
import { collectKev } from "./kev";

test("RSS and Atom items keep their id, link, time, and text when elements carry attributes", () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Daily</title>
    <item><title>Big news</title><link>https://ex.com/a</link>
      <guid isPermaLink="false">a-1</guid><pubDate>Mon, 23 Nov 2026 15:00:00 GMT</pubDate>
      <description><![CDATA[<p>It <b>happened</b>.</p>]]></description></item>
    <item><title>Undated</title><link>https://ex.com/b</link></item>
  </channel></rss>`;
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
    <title type="text">Blog</title>
    <entry><title type="html">Post</title><id>urn:p1</id><updated>2026-11-23T16:00:00Z</updated>
      <link rel="self" href="https://ex.com/p1.atom"/><link href="https://ex.com/p1"/>
      <author><name>Ann</name></author></entry>
  </feed>`;

  expect(feedToSignals("news", rss)).toEqual([
    {
      key: "news:a-1",
      source: "news",
      kind: "feed",
      channel: "Daily",
      stream: "items",
      ts: "1795446000.000",
      time: "2026-11-23T15:00:00.000Z",
      author: "Daily",
      text: "Big news — It happened .",
      url: "https://ex.com/a",
    },
  ]);
  expect(feedToSignals("blog", atom)).toMatchObject([
    { key: "blog:urn:p1", channel: "Blog", author: "Ann", text: "Post", url: "https://ex.com/p1" },
  ]);
});

test("collectFeed and collectKev skip parsing on 304 Not Modified and persist validators", async () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Daily</title>
    <item><title>News</title><link>https://ex.com/a</link><guid>a-1</guid>
      <pubDate>Mon, 23 Nov 2026 15:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const kevJson = JSON.stringify({
    vulnerabilities: [
      {
        cveID: "CVE-2026-0001",
        vendorProject: "Apple",
        product: "macOS",
        vulnerabilityName: "Test",
        dateAdded: "2026-11-23",
        shortDescription: "Desc",
        requiredAction: "Patch",
        knownRansomwareCampaignUse: "Unknown",
      },
    ],
  });
  const cache: HttpCache = {};
  let feedCalls = 0;
  let kevCalls = 0;

  const feedFetch = async (_input: string | URL | Request, init?: RequestInit) => {
    feedCalls++;
    const h = new Headers(init?.headers);
    if (h.get("if-none-match") === '"f1"') return new Response(null, { status: 304 });
    return new Response(rss, { status: 200, headers: { ETag: '"f1"' } });
  };
  const kevFetch = async (_input: string | URL | Request, init?: RequestInit) => {
    kevCalls++;
    const h = new Headers(init?.headers);
    if (h.get("if-none-match") === '"k1"') return new Response(null, { status: 304 });
    return new Response(kevJson, { status: 200, headers: { ETag: '"k1"' } });
  };

  expect(
    await collectFeed(
      "news",
      { url: "https://ex.com/rss" },
      { httpCache: cache },
      { retry: { fetch: feedFetch } },
    ),
  ).toHaveLength(1);
  expect(
    await collectFeed(
      "news",
      { url: "https://ex.com/rss" },
      { httpCache: cache },
      { retry: { fetch: feedFetch } },
    ),
  ).toEqual([]);
  expect(feedCalls).toBe(2);

  expect(
    await collectKev(
      "mine",
      { match: ["Apple"], schedule: "0 8,14,20 * * *" },
      { httpCache: cache },
      { url: "https://ex.com/kev.json", retry: { fetch: kevFetch } },
    ),
  ).toHaveLength(1);
  expect(
    await collectKev(
      "mine",
      { match: ["Apple"], schedule: "0 8,14,20 * * *" },
      { httpCache: cache },
      { url: "https://ex.com/kev.json", retry: { fetch: kevFetch } },
    ),
  ).toEqual([]);
  expect(kevCalls).toBe(2);
});
