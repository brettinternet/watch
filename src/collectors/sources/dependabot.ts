import { z } from "zod";
import { CommonSourceFields, Schedule } from "../../core/config";
import { type CollectorModule, collectorRegistry, signalToNormalized } from "../contract";
import type { CollectCtx, Signal } from "../signal";
import { gh, ghAuthDoctorCheck, githubInstanceEnv } from "./github";

export const DEPENDABOT_DEFAULT_SCHEDULE = "0 */2 * * *";

export const dependabotConfigSchema = z
  .object({
    owners: z.array(z.string().min(1)).min(1),
    ...CommonSourceFields,
    schedule: Schedule.prefault(DEPENDABOT_DEFAULT_SCHEDULE),
  })
  .strict();
export type DependabotSource = z.infer<typeof dependabotConfigSchema>;

declare module "../../core/config" {
  interface SourceConfigMap {
    dependabot: DependabotSource;
  }
}

const QUERY = `query ($login: String!, $endCursor: String) {
  repositoryOwner(login: $login) {
    repositories(first: 50, after: $endCursor, isArchived: false, isFork: false, ownerAffiliations: OWNER) {
      pageInfo { hasNextPage endCursor }
      nodes {
        nameWithOwner
        vulnerabilityAlerts(states: [OPEN], last: 50) { # oldest first, so last is newest
          nodes {
            number createdAt
            securityVulnerability { severity package { name } advisory { summary } }
          }
        }
      }
    }
  }
}`;

export type Repo = {
  nameWithOwner: string;
  vulnerabilityAlerts: {
    nodes: {
      number: number;
      createdAt: string;
      securityVulnerability: {
        severity: string;
        package: { name: string };
        advisory: { summary: string };
      };
    }[];
  } | null;
};

type Page = { data: { repositoryOwner: { repositories: { nodes: Repo[] } } | null } };

/** Open Dependabot alerts across each owner's active, non-fork repos, via `gh`. */
export async function collectDependabot(
  name: string,
  source: DependabotSource,
  ctx: CollectCtx,
): Promise<Signal[]> {
  const repos: Repo[] = [];
  for (const login of source.owners) {
    const out = await gh(
      ["api", "graphql", "--paginate", "--slurp", "-f", `query=${QUERY}`, "-F", `login=${login}`],
      ctx.env,
    );
    const pages = JSON.parse(out) as Page[];
    if (!pages[0]?.data.repositoryOwner) throw new Error(`unknown GitHub owner ${login}`);
    repos.push(...pages.flatMap((p) => p.data.repositoryOwner!.repositories.nodes));
  }
  return alertsToSignals(name, repos);
}

/** Keeps critical and high alerts; moderate and low ones wait for a routine update. */
export function alertsToSignals(name: string, repos: Repo[]): Signal[] {
  return repos.flatMap((r) =>
    (r.vulnerabilityAlerts?.nodes ?? [])
      .filter((a) => ["CRITICAL", "HIGH"].includes(a.securityVulnerability.severity))
      .map((a) => ({
        key: `${name}:${r.nameWithOwner}#${a.number}`,
        source: name,
        kind: "dependabot",
        channel: r.nameWithOwner,
        stream: `${r.nameWithOwner}#${a.number}`,
        ts: (Date.parse(a.createdAt) / 1000).toFixed(3),
        time: new Date(Date.parse(a.createdAt)).toISOString(),
        author: "Dependabot",
        text: `${a.securityVulnerability.severity.toLowerCase()} ${a.securityVulnerability.package.name}: ${a.securityVulnerability.advisory.summary}`,
        url: `https://github.com/${r.nameWithOwner}/security/dependabot/${a.number}`,
      })),
  );
}

export const dependabotCollector: CollectorModule<DependabotSource> = {
  kind: "dependabot",
  configSchema: dependabotConfigSchema,
  secretEnvPrefix: "GITHUB_",
  defaultSchedule: DEPENDABOT_DEFAULT_SCHEDULE,
  requiredTools: ["gh"],
  nonCritical: true,
  async collect(ctx) {
    const signals = await collectDependabot(ctx.instance, ctx.config, {
      stateDir: ctx.stateDir,
      env: githubInstanceEnv(ctx.instance, ctx.env),
      since: ctx.since,
      vips: new Set(ctx.vips),
      httpCache: ctx.httpCache,
    });
    return { signals: signals.map(signalToNormalized) };
  },
  async doctorChecks(ctx) {
    return [ghAuthDoctorCheck("gh", githubInstanceEnv(ctx.instance, ctx.env), ctx.root)];
  },
};

collectorRegistry.register(dependabotCollector);
