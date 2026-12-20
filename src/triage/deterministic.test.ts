import { describe, expect, test } from "bun:test";
import "../collectors/registry";
import { Config } from "../core/config";
import { deterministicTriage } from "./deterministic";
import type { Signal } from "../collectors/signal";

const baseConfig = (overrides: Record<string, unknown> = {}) =>
  Config.parse({
    schema_version: 2,
    collectors: {
      github: { work: { repos: ["acme/app"], events: ["ready", "review", "merged"] } },
      weather: { home: { lat: 37.7, lon: -122.4 } },
      earthquake: { home: { lat: 37.7, lon: -122.4 } },
      airquality: { home: { lat: 37.7, lon: -122.4 } },
      dependabot: { me: { owners: ["acme"] } },
      kev: { stack: { match: ["apple"] } },
      slack: { acme: {} },
      ...((overrides.collectors as Record<string, unknown>) ?? {}),
    },
    standalone_triage: {
      categories: {
        incident: "Outage",
        request: "Ask",
        review: "Code review",
        hazard: "Weather or hazard",
        vulnerability: "Vulnerability",
        news: "News",
        fyi: "FYI",
        noise: "Noise",
      },
      notify: { min_priority: "normal", after_hours_min_priority: "high" },
      ...((overrides.standalone_triage as Record<string, unknown>) ?? {}),
    },
  });

const sig = (partial: Partial<Signal> & Pick<Signal, "kind" | "source" | "text">): Signal => ({
  key: `${partial.kind}:${partial.source}:1`,
  channel: partial.source,
  ts: "1700000000.000",
  time: "2026-08-12T12:00:00.000Z",
  author: "bot",
  ...partial,
});

describe("deterministicTriage", () => {
  test("synthesizes github ready, review, and ci_failed signals matching triage.md rules", () => {
    const cfg = baseConfig();
    const fresh: Signal[] = [
      sig({
        kind: "github",
        source: "work",
        channel: "acme/app",
        stream: "acme/app#42:ready",
        key: "work:acme/app:#42:ready:1700000000000",
        author: "me",
        text: "Ready to merge: Fix token refresh race — https://github.com/acme/app/pull/42",
        url: "https://github.com/acme/app/pull/42",
      }),
      sig({
        kind: "github",
        source: "work",
        channel: "acme/app",
        stream: "acme/app#99:review",
        key: "work:acme/app:#99:review:1700000000000",
        author: "Sam",
        text: "Review requested: Add rate limiter — https://github.com/acme/app/pull/99",
        url: "https://github.com/acme/app/pull/99",
      }),
      sig({
        kind: "github",
        source: "work",
        channel: "acme/app",
        stream: "acme/app#55:ci_failed",
        key: "work:acme/app:#55:ci_failed:1700000000000",
        author: "me",
        text: "CI failed: Fix auth (test (ubuntu-latest), lint) — https://github.com/acme/app/pull/55",
        url: "https://github.com/acme/app/pull/55",
      }),
    ];

    const out = deterministicTriage(cfg, fresh);
    expect(out).toBeDefined();
    expect(out!.items).toEqual([
      {
        ids: ["m1"],
        priority: "normal",
        category: "review",
        reason: "PR acme/app#42 is ready to merge: Fix token refresh race",
      },
      {
        ids: ["m2"],
        priority: "normal",
        category: "review",
        reason: "Sam requested review on acme/app#99: Add rate limiter",
      },
      {
        ids: ["m3"],
        priority: "normal",
        category: "review",
        reason: "CI failed on acme/app#55 (test (ubuntu-latest), lint): Fix auth",
      },
    ]);
    expect(out!.title).toBe("acme/app#42: Fix token refresh race → merge");
    expect(out!.summary).toBe(
      "• acme/app#42: Fix token refresh race → merge\n• Sam · acme/app#99: Add rate limiter → review\n• acme/app#55: Fix auth — test (ubuntu-latest), lint → fix CI",
    );
  });

  test("synthesizes weather, earthquake, airquality, dependabot, and kev priorities and formats", () => {
    const cfg = baseConfig();

    const weatherHigh = deterministicTriage(cfg, [
      sig({
        kind: "weather",
        source: "home",
        author: "NWS",
        text: "Severe expected — Severe Thunderstorm Warning until 5pm\nDamaging winds.",
      }),
    ]);
    expect(weatherHigh?.items[0]).toMatchObject({ priority: "high", category: "hazard" });
    expect(weatherHigh?.summary).toBe("Weather: Severe Thunderstorm Warning until 5pm");

    const weatherEmergency = deterministicTriage(cfg, [
      sig({
        kind: "weather",
        source: "home",
        author: "NWS",
        text: "Extreme immediate — Tornado Warning issued for County\nTake shelter now.",
      }),
    ]);
    expect(weatherEmergency?.items[0]).toMatchObject({ priority: "emergency", category: "hazard" });

    const quakeNormal = deterministicTriage(cfg, [
      sig({
        kind: "earthquake",
        source: "home",
        author: "USGS",
        text: "M 4.4 - 10km NE of San Jose, CA, felt by 50 reporters",
      }),
    ]);
    expect(quakeNormal?.items[0]).toMatchObject({ priority: "normal", category: "hazard" });
    expect(quakeNormal?.summary).toStartWith("Earthquake: M 4.4");

    const quakeBig = deterministicTriage(cfg, [
      sig({
        kind: "earthquake",
        source: "home",
        author: "USGS",
        text: "M 5.8 - 5km W of Napa, CA",
      }),
    ]);
    expect(quakeBig?.items[0]).toMatchObject({ priority: "high", category: "hazard" });

    const quakePager = deterministicTriage(cfg, [
      sig({
        kind: "earthquake",
        source: "home",
        author: "USGS",
        text: "M 4.9 - 3km S of City, PAGER yellow alert (damage or casualties likely)",
      }),
    ]);
    expect(quakePager?.items[0]).toMatchObject({ priority: "high", category: "hazard" });

    const aqiNormal = deterministicTriage(cfg, [
      sig({
        kind: "airquality",
        source: "home",
        author: "Open-Meteo",
        text: "Air quality forecast unhealthy on 2026-08-12: US AQI peaks at 165 around 15:00",
      }),
    ]);
    expect(aqiNormal?.items[0]).toMatchObject({ priority: "normal", category: "hazard" });
    expect(aqiNormal?.summary).toBe(
      "Air quality: unhealthy on 2026-08-12: US AQI peaks at 165 around 15:00",
    );

    const aqiHigh = deterministicTriage(cfg, [
      sig({
        kind: "airquality",
        source: "home",
        author: "Open-Meteo",
        text: "Air quality forecast very unhealthy on 2026-08-12: US AQI peaks at 230 around 16:00",
      }),
    ]);
    expect(aqiHigh?.items[0]).toMatchObject({ priority: "high", category: "hazard" });

    const depNormal = deterministicTriage(cfg, [
      sig({
        kind: "dependabot",
        source: "me",
        channel: "acme/app",
        author: "Dependabot",
        text: "high lodash: Prototype pollution",
      }),
    ]);
    expect(depNormal?.items[0]).toMatchObject({ priority: "normal", category: "vulnerability" });
    expect(depNormal?.summary).toBe("Dependabot · acme/app: high lodash: Prototype pollution");

    const depHigh = deterministicTriage(cfg, [
      sig({
        kind: "dependabot",
        source: "me",
        channel: "acme/app",
        author: "Dependabot",
        text: "critical openssl: Remote code execution",
      }),
    ]);
    expect(depHigh?.items[0]).toMatchObject({ priority: "high", category: "vulnerability" });

    const kev = deterministicTriage(cfg, [
      sig({
        kind: "kev",
        source: "stack",
        channel: "Apple Safari",
        stream: "CVE-2026-1234",
        author: "CISA",
        text: "CVE-2026-1234 WebKit RCE: Memory corruption in WebKit. Used in ransomware.",
      }),
    ]);
    expect(kev?.items[0]).toMatchObject({ priority: "normal", category: "vulnerability" });
    expect(kev?.summary).toBe("KEV: CVE-2026-1234 WebKit RCE → update Apple Safari");
  });

  test("falls back to LLM when mixed with non-deterministic sources or github merged", () => {
    const cfg = baseConfig();
    const kevSig = sig({
      kind: "kev",
      source: "stack",
      channel: "Apple Safari",
      text: "CVE-2026-1234 WebKit RCE: Memory corruption.",
    });

    for (const kind of ["slack", "mail", "linear", "jira", "feed", "hackernews", "traffic"]) {
      expect(
        deterministicTriage(cfg, [kevSig, sig({ kind, source: "x", text: "hello" })]),
      ).toBeUndefined();
    }

    expect(
      deterministicTriage(cfg, [
        sig({
          kind: "github",
          source: "work",
          channel: "acme/app",
          text: "Merged: Ship feature — https://github.com/acme/app/pull/10",
          url: "https://github.com/acme/app/pull/10",
        }),
      ]),
    ).toBeUndefined();

    expect(
      deterministicTriage(cfg, [
        sig({
          kind: "github",
          source: "work",
          channel: "acme/app",
          stream: "acme/app#10:feedback",
          author: "sam",
          to: "me",
          text: 'Changes requested on PR #10 "Ship feature": add a test — https://github.com/acme/app/pull/10#pullrequestreview-1',
          url: "https://github.com/acme/app/pull/10#pullrequestreview-1",
        }),
      ]),
    ).toBeUndefined();
  });

  test("falls back to LLM when a present deterministic source has custom instructions", () => {
    const cfg = baseConfig({
      collectors: {
        kev: { stack: { match: ["apple"], instructions: "Always rate Apple CVEs high" } },
        dependabot: { me: { owners: ["acme"] } },
      },
    });
    const kevSig = sig({
      kind: "kev",
      source: "stack",
      channel: "Apple Safari",
      text: "CVE-2026-1234 WebKit RCE: Memory corruption.",
    });
    const depSig = sig({
      kind: "dependabot",
      source: "me",
      channel: "acme/app",
      text: "high lodash: Prototype pollution",
    });

    expect(deterministicTriage(cfg, [kevSig])).toBeUndefined();
    // Custom instructions on an absent source do not prevent deterministic triage.
    expect(deterministicTriage(cfg, [depSig])).toBeDefined();
  });

  test("falls back to LLM when a research profile matches a synthesized item", () => {
    const cfg = baseConfig({
      standalone_triage: {
        research: {
          profiles: {
            vulns: {
              when: { categories: ["vulnerability"], min_priority: "high" },
              ask: "Check if we use the affected code path",
            },
          },
        },
      },
    });

    // High-priority critical dependabot matches the research profile → fallback to LLM.
    expect(
      deterministicTriage(cfg, [
        sig({
          kind: "dependabot",
          source: "me",
          channel: "acme/app",
          text: "critical openssl: Remote code execution",
        }),
      ]),
    ).toBeUndefined();

    // Normal-priority dependabot does not match min_priority: high → synthesized deterministically.
    expect(
      deterministicTriage(cfg, [
        sig({
          kind: "dependabot",
          source: "me",
          channel: "acme/app",
          text: "high lodash: Prototype pollution",
        }),
      ]),
    ).toBeDefined();
  });

  test("honors afterHours filtering and orders higher priorities first", () => {
    const cfg = baseConfig();
    const normalKev = sig({
      key: "kev:1",
      kind: "kev",
      source: "stack",
      channel: "Apple Safari",
      text: "CVE-2026-1234 WebKit RCE: Memory corruption.",
    });
    const highWeather = sig({
      key: "weather:1",
      kind: "weather",
      source: "home",
      text: "Severe expected — Flood Warning until 8pm\nAvoid low roads.",
    });

    const mixed = deterministicTriage(cfg, [normalKev, highWeather], "high");
    expect(mixed?.items.map((i) => [i.ids[0], i.priority])).toEqual([
      ["m2", "high"],
      ["m1", "normal"],
    ]);
    expect(mixed?.title).toBe("Weather: Flood Warning until 8pm");
    expect(mixed?.summary).toBe("Weather: Flood Warning until 8pm");

    const heldOnly = deterministicTriage(cfg, [normalKev], "high");
    expect(heldOnly?.items).toHaveLength(1);
    expect(heldOnly?.items[0]?.priority).toBe("normal");
    expect(heldOnly?.title).toBe("Nothing urgent after hours");
  });
});
