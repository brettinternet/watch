/**
 * Who I am on GitHub and what I own there, for the triage and research prompts: my login, my
 * teams, and the CODEOWNERS patterns that name either in each watched repo. It comes from my own
 * accounts and repos, not message text, so prompts treat it as trusted. Cached for a day.
 */
import { join } from "node:path";
import type { Config } from "./config";
import { readState, writeState } from "./signal";
import { gh } from "./sources/github";

type Owners = {
  at: string;
  repos: string[];
  login: string;
  teams: string[];
  /** Repo → CODEOWNERS patterns naming me or one of my teams. */
  owned: Record<string, string[]>;
};

const TTL_MS = 864e5;
const PATTERNS = 15; // most patterns listed per repo
const CODEOWNERS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]; // GitHub's lookup order

const ownersPath = (root: string) => join(root, ".state", "owners.json");

/** CODEOWNERS patterns that list any of `mine` (lowercased @login or @org/team) as an owner. */
export function ownedPatterns(codeowners: string, mine: Set<string>): string[] {
  return codeowners.split("\n").flatMap((line) => {
    const [pattern, ...owners] = line.replace(/#.*/, "").trim().split(/\s+/);
    return pattern && owners.some((o) => mine.has(o.toLowerCase())) ? [pattern] : [];
  });
}

/** Refreshes the cache when it is a day old or the watched repos changed. */
export async function refreshOwners(
  root: string,
  cfg: Config,
  env: Record<string, string | undefined>,
  now: number,
): Promise<void> {
  const repos = [...new Set(Object.values(cfg.sources.github).flatMap((s) => s.repos))].sort();
  const path = ownersPath(root);
  const cached = readState<Partial<Owners>>(path);
  if (!repos.length) return;
  if (cached.at && now - Date.parse(cached.at) < TTL_MS && cached.repos?.join() === repos.join())
    return;
  const login = (await gh(["api", "user", "--jq", ".login"], env)).trim();
  // Listing teams needs the read:org scope; without it, only my own login matches.
  const teams = await gh(
    ["api", "user/teams", "--paginate", "--jq", '.[] | "@\\(.organization.login)/\\(.slug)"'],
    env,
  ).then(
    (out) => out.split("\n").filter(Boolean),
    () => [],
  );
  const mine = new Set([`@${login}`, ...teams].map((o) => o.toLowerCase()));
  const owned: Record<string, string[]> = {};
  for (const repo of repos) {
    for (const file of CODEOWNERS) {
      const text = await gh(
        ["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${file}`],
        env,
      ).catch(() => undefined); // missing, or no access
      if (text === undefined) continue;
      const patterns = ownedPatterns(text, mine);
      if (patterns.length) owned[repo] = patterns;
      break;
    }
  }
  writeState(path, { at: new Date(now).toISOString(), repos, login, teams, owned });
}

/** The cached identity as prompt lines, or none before the first refresh. */
export function aboutMe(root: string): string[] {
  const o = readState<Partial<Owners>>(ownersPath(root));
  if (!o.login) return [];
  const owned = Object.entries(o.owned ?? {}).map(([repo, patterns]) => {
    const all = patterns.includes("*") ? ["everything"] : patterns.slice(0, PATTERNS);
    const more = patterns.length > all.length && !patterns.includes("*") ? ", …" : "";
    return `${repo}: ${all.join(", ")}${more}`;
  });
  return [
    `- GitHub: @${o.login}${o.teams?.length ? `; my teams: ${o.teams.join(", ")}` : ""}`,
    ...(o.repos?.length ? [`- Repos I watch: ${o.repos.join(", ")}`] : []),
    ...(owned.length ? [`- What I own by CODEOWNERS, as path patterns: ${owned.join("; ")}`] : []),
  ];
}
