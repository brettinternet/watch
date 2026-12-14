import { expect, test } from "bun:test";
import {
  collectRootly,
  incidentsToSignals,
  type RootlyIncident,
  type RootlyPage,
  type RootlyResource,
} from "./rootly";

const rootlyIncident = (
  overrides: {
    id?: string;
    attributes?: Partial<RootlyIncident["attributes"]>;
    relationships?: RootlyIncident["relationships"];
  } = {},
): RootlyIncident => ({
  id: overrides.id ?? "uuid-1",
  type: "incidents",
  attributes: {
    sequential_id: 42,
    title: "Elevated 502s on payments API",
    summary: "Spiking since deploy 14:02",
    status: "started",
    url: "https://rootly.com/account/incidents/42",
    short_url: "https://rootly.com/i/42",
    created_at: "2026-04-10T14:00:00Z",
    started_at: "2026-04-10T14:00:00Z",
    updated_at: "2026-04-10T14:03:00Z",
    severity: {
      data: { id: "sev-1", attributes: { name: "SEV1", slug: "sev1", severity: "critical" } },
    },
    user: {
      data: { attributes: { full_name: "Pat Lee", email: "pat@acme.com" } },
    },
    services: [
      {
        data: {
          id: "svc-1",
          type: "services",
          attributes: { name: "Payments API", slug: "payments-api" },
        },
      },
    ],
    ...overrides.attributes,
  },
  relationships: overrides.relationships ?? {
    groups: { data: [{ id: "grp-1", type: "groups" }] },
    environments: { data: [{ id: "env-1", type: "environments" }] },
  },
});

const included: RootlyResource[] = [
  { id: "grp-1", type: "groups", attributes: { name: "Core Platform", slug: "core-platform" } },
  { id: "grp-2", type: "groups", attributes: { name: "Data Eng", slug: "data-eng" } },
  { id: "svc-2", type: "services", attributes: { name: "ETL Pipeline", slug: "etl-pipeline" } },
  { id: "env-1", type: "environments", attributes: { name: "Production", slug: "production" } },
  { id: "env-2", type: "environments", attributes: { name: "Staging", slug: "staging" } },
];

test("filters Rootly incidents by teams, services, and environments (name, slug, or ID)", () => {
  const inc1 = rootlyIncident({ id: "uuid-1" });
  const inc2 = rootlyIncident({
    id: "uuid-2",
    attributes: {
      sequential_id: 43,
      title: "ETL lag in staging",
      services: null,
    },
    relationships: {
      groups: { data: [{ id: "grp-2", type: "groups" }] },
      services: { data: [{ id: "svc-2", type: "services" }] },
      environments: { data: [{ id: "env-2", type: "environments" }] },
    },
  });

  // Match team by slug, name, or ID (case-insensitive)
  expect(
    incidentsToSignals(
      "acme",
      { teams: ["core-platform"], include_resolved: false },
      [inc1, inc2],
      included,
    ).map((s) => s.stream),
  ).toEqual(["uuid-1"]);
  expect(
    incidentsToSignals(
      "acme",
      { teams: ["Data Eng"], include_resolved: false },
      [inc1, inc2],
      included,
    ).map((s) => s.stream),
  ).toEqual(["uuid-2"]);
  expect(
    incidentsToSignals(
      "acme",
      { teams: ["GRP-1"], include_resolved: false },
      [inc1, inc2],
      included,
    ).map((s) => s.stream),
  ).toEqual(["uuid-1"]);

  // Match service from inline attributes or sideloaded included
  expect(
    incidentsToSignals(
      "acme",
      { services: ["payments-api"], include_resolved: false },
      [inc1, inc2],
      included,
    ).map((s) => s.stream),
  ).toEqual(["uuid-1"]);
  expect(
    incidentsToSignals(
      "acme",
      { services: ["ETL Pipeline"], include_resolved: false },
      [inc1, inc2],
      included,
    ).map((s) => s.stream),
  ).toEqual(["uuid-2"]);

  // Combined teams + services + environments is AND across fields
  const matched = incidentsToSignals(
    "acme",
    {
      teams: ["core-platform"],
      services: ["payments-api"],
      environments: ["production"],
      include_resolved: false,
    },
    [inc1, inc2],
    included,
  );
  expect(matched).toHaveLength(1);
  expect(matched[0]).toMatchObject({
    key: "acme:uuid-1:started",
    kind: "rootly",
    channel: "Core Platform",
    stream: "uuid-1",
    author: "Pat Lee",
    email: "pat@acme.com",
    url: "https://rootly.com/i/42",
  });
  expect(matched[0]!.text).toContain("[SEV1 · started] INC-42 Elevated 502s on payments API");
  expect(matched[0]!.text).toContain("teams: Core Platform");
  expect(matched[0]!.text).toContain("services: Payments API");
  expect(matched[0]!.text).toContain("env: Production");

  expect(
    incidentsToSignals(
      "acme",
      { teams: ["core-platform"], environments: ["staging"], include_resolved: false },
      [inc1, inc2],
      included,
    ),
  ).toEqual([]);
});

test("drops resolved and cancelled incidents unless include_resolved is true", () => {
  const active = rootlyIncident({ id: "a", attributes: { status: "mitigated" } });
  const resolved = rootlyIncident({ id: "r", attributes: { status: "resolved" } });
  const cancelled = rootlyIncident({ id: "c", attributes: { status: "cancelled" } });

  expect(
    incidentsToSignals(
      "acme",
      { include_resolved: false },
      [active, resolved, cancelled],
      included,
    ).map((s) => s.stream),
  ).toEqual(["a"]);
  expect(
    incidentsToSignals(
      "acme",
      { include_resolved: true },
      [active, resolved, cancelled],
      included,
    ).map((s) => s.stream),
  ).toEqual(["a", "r", "c"]);
});

test("collectRootly paginates via meta.next_cursor and requires ROOTLY_<NAME>_API_KEY", async () => {
  const seenUrls: string[] = [];
  const pages: RootlyPage[] = [
    {
      data: [rootlyIncident({ id: "uuid-1" })],
      included,
      meta: { next_cursor: "cur-2" },
    },
    {
      data: [rootlyIncident({ id: "uuid-2" })],
      included,
      meta: { next_cursor: null },
    },
  ];
  const fakeGet = async <T>(url: string, key: string): Promise<T> => {
    expect(key).toBe("rootly-secret");
    seenUrls.push(url);
    return pages.shift()! as T;
  };

  const signals = await collectRootly(
    "acme",
    { teams: ["core-platform"], include_resolved: false },
    {
      stateDir: "/tmp",
      env: { ROOTLY_ACME_API_KEY: "rootly-secret" },
      since: "2026-04-10T00:00:00Z",
      vips: new Set(),
    },
    fakeGet,
  );

  expect(signals.map((s) => s.stream)).toEqual(["uuid-1", "uuid-2"]);
  expect(seenUrls[0]).toContain("include=groups%2Cservices%2Cenvironments");
  expect(seenUrls[0]).toContain("filter%5Bstatus%5D%5Bnot_in%5D=resolved%2Ccancelled");
  expect(seenUrls[1]).toContain("page%5Bafter%5D=cur-2");

  await expect(
    collectRootly(
      "acme",
      { include_resolved: false },
      { stateDir: "/tmp", env: {}, since: "2026-04-10T00:00:00Z", vips: new Set() },
      fakeGet,
    ),
  ).rejects.toThrow("ROOTLY_ACME_API_KEY");
});
