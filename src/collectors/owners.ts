/**
 * Who I am on GitHub and what I own there, for the triage and research prompts: my login, my
 * teams, and the CODEOWNERS patterns that name either in each watched repo. It comes from my own
 * accounts and repos, not message text, so prompts treat it as trusted. Cached for a day.
 */
import { join } from "node:path";
import type { Config } from "../core/config";
import { readState, writeState } from "../core/types";
import { gh } from "./sources/github";

export type Owners = {
  at: string;
  repos: string[];
  login: string;
  teams: string[];
  /** Repo → CODEOWNERS patterns naming me or one of my teams. */
  owned: Record<string, string[]>;
};

const TTL_MS = 864e5;
const PATTERNS = 15; // most patterns listed per repo
const REPO_BATCH = 20;
const CODEOWNERS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]; // GitHub's lookup order

type RepoFiles = Record<string, { text?: string } | null> | null;
type OwnersGraphql = {
  data?: ({ viewer?: { login?: string } } & Record<string, unknown>) | null;
  errors?: { message?: string }[];
};

const ownersPath = (root: string) => join(root, ".state", "owners.json");

/** CODEOWNERS patterns that list any of `mine` (lowercased @login or @org/team) as an owner. */
export function ownedPatterns(codeowners: string, mine: Set<string>): string[] {
  return codeowners.split("\n").flatMap((line) => {
    const [pattern, ...owners] = line.replace(/#.*/, "").trim().split(/\s+/);
    return pattern && owners.some((o) => mine.has(o.toLowerCase())) ? [pattern] : [];
  });
}

async function fetchCodeownersBatch(
  repos: string[],
  env: Record<string, string | undefined>,
  run: typeof gh,
): Promise<{ login: string; files: Map<string, string> }> {
  const parsed = repos.flatMap((repo) => {
    const [owner, name] = repo.split("/");
    return owner && name ? [{ repo, owner, name }] : [];
  });
  const vars = parsed.flatMap((_, i) => [`$o${i}: String!`, `$n${i}: String!`]);
  const fileFields = CODEOWNERS.map(
    (file, j) => `    f${j}: object(expression: "HEAD:${file}") { ... on Blob { text } }`,
  ).join("\n");
  const repoFields = parsed
    .map((_, i) => `  r${i}: repository(owner: $o${i}, name: $n${i}) {\n${fileFields}\n  }`)
    .join("\n");
  const header = vars.length ? `query (${vars.join(", ")})` : "query";
  const query = `${header} {\n  viewer { login }\n${repoFields}\n}`;
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    ...parsed.flatMap(({ owner, name }, i) => ["-f", `o${i}=${owner}`, "-f", `n${i}=${name}`]),
  ];
  const res = JSON.parse(await run(args, env, { allowPartial: true })) as OwnersGraphql;
  const login = res.data?.viewer?.login;
  if (!login)
    throw new Error(`gh api graphql: ${res.errors?.[0]?.message ?? "missing viewer login"}`);
  const files = new Map<string, string>();
  parsed.forEach(({ repo }, i) => {
    const node = res.data?.[`r${i}`] as RepoFiles | undefined;
    if (!node) return;
    for (let j = 0; j < CODEOWNERS.length; j++) {
      const text = node[`f${j}`]?.text;
      if (typeof text === "string") {
        files.set(repo, text);
        break;
      }
    }
  });
  return { login, files };
}

/** Refreshes the cache when it is a day old or the watched repos changed. */
export async function refreshOwners(
  root: string,
  cfg: Config,
  env: Record<string, string | undefined>,
  now: number,
  run: typeof gh = gh,
): Promise<void> {
  const repos = [...new Set(Object.values(cfg.collectors.github).flatMap((s) => s.repos))].sort();
  const path = ownersPath(root);
  const cached = readState<Partial<Owners>>(path);
  if (!repos.length) return;
  if (cached.at && now - Date.parse(cached.at) < TTL_MS && cached.repos?.join() === repos.join())
    return;
  const chunks: string[][] = [];
  for (let i = 0; i < repos.length; i += REPO_BATCH) chunks.push(repos.slice(i, i + REPO_BATCH));
  // Listing teams needs the read:org scope; without it, only my own login matches.
  const [batches, teams] = await Promise.all([
    Promise.all(chunks.map((chunk) => fetchCodeownersBatch(chunk, env, run))),
    run(
      ["api", "user/teams", "--paginate", "--jq", '.[] | "@\\(.organization.login)/\\(.slug)"'],
      env,
    ).then(
      (out) => out.split("\n").filter(Boolean),
      () => [],
    ),
  ]);
  const login = batches[0]!.login;
  const mine = new Set([`@${login}`, ...teams].map((o) => o.toLowerCase()));
  const owned: Record<string, string[]> = {};
  for (const { files } of batches) {
    for (const [repo, text] of files) {
      const patterns = ownedPatterns(text, mine);
      if (patterns.length) owned[repo] = patterns;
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
