import { expect, test } from "bun:test";
import {
  BETTERSTACK_API,
  type BetterstackIncident,
  type BetterstackPage,
  collectBetterstack,
  incidentsToSignals,
} from "./betterstack";

const incident = (
  overrides: {
    id?: string;
    attributes?: Partial<BetterstackIncident["attributes"]>;
    relationships?: BetterstackIncident["relationships"];
  } = {},
): BetterstackIncident => ({
  id: overrides.id ?? "inc-1",
  type: "incident",
  attributes: {
    name: "Checkout API - /health",
    cause: "HTTP 502 Bad Gateway",
    status: "Started",
    url: "https://checkout.acme.com/health",
    web_url: "https://uptime.betterstack.com/team/t10/incidents/inc-1",
    team_id: "t10",
    team_name: "Platform",
    started_at: "2026-04-10T14:00:00Z",
    acknowledged_at: null,
    acknowledged_by: null,
    resolved_at: null,
    resolved_by: null,
    metadata: { app: ["checkout"] },
    ...overrides.attributes,
  },
  relationships: overrides.relationships ?? {
    monitor: { data: { id: "9001", type: "monitor" } },
  },
});

test("filters BetterStack incidents by teams (name or ID) and apps (name, URL, monitor ID, metadata)", () => {
  const incidents = [
    incident({ id: "1" }),
    incident({
      id: "2",
      attributes: {
        name: "Billing Worker",
        url: "https://billing.acme.com/ping",
        team_id: "t20",
        team_name: "Payments",
        metadata: {
          service: "billing",
          "Escalation policy": [
            { type: "EscalationPolicy", item_id: "103221", name: "Sev-2 (ASAP)" },
          ],
          Origin: [{ type: "String", value: "Slack" }],
        },
      },
      relationships: { monitor: { data: { id: "9002", type: "monitor" } } },
    }),
    incident({
      id: "3",
      attributes: {
        name: "Marketing Site",
        url: "https://www.acme.com",
        team_id: "t10",
        team_name: "Platform",
        metadata: null,
      },
      relationships: { monitor: { data: { id: "9003", type: "monitor" } } },
    }),
  ];

  // Team filter by name and ID (case-insensitive)
  expect(
    incidentsToSignals("acme", { teams: ["platform"], include_resolved: false }, incidents).map(
      (s) => s.stream,
    ),
  ).toEqual(["1", "3"]);
  expect(
    incidentsToSignals("acme", { teams: ["T20"], include_resolved: false }, incidents).map(
      (s) => s.stream,
    ),
  ).toEqual(["2"]);

  // App filter by monitor ID, name substring, URL substring, and metadata value
  expect(
    incidentsToSignals("acme", { apps: ["9002"], include_resolved: false }, incidents).map(
      (s) => s.stream,
    ),
  ).toEqual(["2"]);
  expect(
    incidentsToSignals(
      "acme",
      { apps: ["checkout.acme.com"], include_resolved: false },
      incidents,
    ).map((s) => s.stream),
  ).toEqual(["1"]);
  expect(
    incidentsToSignals("acme", { apps: ["billing"], include_resolved: false }, incidents).map(
      (s) => s.stream,
    ),
  ).toEqual(["2"]);
  expect(
    incidentsToSignals("acme", { apps: ["Sev-2 (ASAP)"], include_resolved: false }, incidents).map(
      (s) => s.stream,
    ),
  ).toEqual(["2"]);

  // Combined team + app is AND across fields
  expect(
    incidentsToSignals(
      "acme",
      { teams: ["Platform"], apps: ["checkout"], include_resolved: false },
      incidents,
    ).map((s) => s.stream),
  ).toEqual(["1"]);
  expect(
    incidentsToSignals(
      "acme",
      { teams: ["Payments"], apps: ["checkout"], include_resolved: false },
      incidents,
    ),
  ).toEqual([]);
});

test("drops unconfirmed and resolved by default; advances ts on ack/resolve", () => {
  const started = incident({ id: "10" });
  const acked = incident({
    id: "11",
    attributes: {
      status: "Acknowledged",
      acknowledged_at: "2026-04-10T14:05:00Z",
      acknowledged_by: { name: "Pat", email: "pat@acme.com" },
    },
  });
  const resolved = incident({
    id: "12",
    attributes: {
      status: "Resolved",
      resolved_at: "2026-04-10T14:20:00Z",
      resolved_by: "Sam",
    },
  });
  const unconfirmed = incident({ id: "13", attributes: { status: "Unconfirmed" } });

  const active = incidentsToSignals("acme", { include_resolved: false }, [
    started,
    acked,
    resolved,
    unconfirmed,
  ]);
  expect(active.map((s) => s.key)).toEqual(["acme:10:started", "acme:11:acknowledged"]);
  expect(active[1]!.time).toBe("2026-04-10T14:05:00.000Z");
  expect(active[1]!.text).toContain("ack by Pat");
  expect(active[1]!.channel).toBe("Platform");
  expect(active[1]!.url).toBe("https://uptime.betterstack.com/team/t10/incidents/inc-1");

  const withResolved = incidentsToSignals("acme", { include_resolved: true }, [
    started,
    acked,
    resolved,
    unconfirmed,
  ]);
  expect(withResolved.map((s) => s.key)).toEqual([
    "acme:10:started",
    "acme:11:acknowledged",
    "acme:12:resolved",
  ]);
  expect(withResolved[2]!.time).toBe("2026-04-10T14:20:00.000Z");
  expect(withResolved[2]!.text).toContain("resolved by Sam");
});

test("collectBetterstack passes single team_id, paginates, and requires BETTERSTACK_<NAME>_API_TOKEN", async () => {
  const seenUrls: string[] = [];
  const pages: BetterstackPage[] = [
    {
      data: [incident({ id: "1" })],
      pagination: { next: `${BETTERSTACK_API}?page=2` },
    },
    {
      data: [incident({ id: "2" })],
      pagination: { next: null },
    },
  ];
  const fakeGet = async <T>(url: string, token: string): Promise<T> => {
    expect(token).toBe("bs-secret");
    seenUrls.push(url);
    return pages.shift()! as T;
  };

  const signals = await collectBetterstack(
    "acme",
    { teams: ["t10"], include_resolved: false },
    {
      stateDir: "/tmp",
      env: { BETTERSTACK_ACME_API_TOKEN: "bs-secret" },
      since: "2026-04-10T00:00:00Z",
      vips: new Set(),
    },
    fakeGet,
  );

  expect(signals.map((s) => s.stream)).toEqual(["1", "2"]);
  expect(seenUrls[0]).toContain("resolved=false");
  expect(seenUrls[0]).toContain("team_id=t10");
  expect(seenUrls[1]).toBe(`${BETTERSTACK_API}?page=2`);

  await expect(
    collectBetterstack(
      "acme",
      { include_resolved: false },
      { stateDir: "/tmp", env: {}, since: "2026-04-10T00:00:00Z", vips: new Set() },
      fakeGet,
    ),
  ).rejects.toThrow("BETTERSTACK_ACME_API_TOKEN");
});
