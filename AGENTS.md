@AGENTS.local.md

# Agents

## Tooling

- Install the project toolchain and hooks with `task init`.
- Use project `task` targets instead of reconstructing commands. Use `mise exec <tool> -- <command>` when a project-managed tool is not already on `PATH`.
- Use the smallest verification loop that covers the change. Do not run `task check` by default.
- Before committing, stage the intended files and run `task check:staged`. It runs only the applicable staged formatting and secret checks.

## Project

- `src/triage/main.ts` runs the triage pipeline described in `README.md`. Exit codes are 0 for notified, 78 for a Noon noop, and 1 for failure. Sources live in `src/collectors/sources/` (`slack`, `github`); `scripts/slack-tokens` extracts stealth tokens.
- Shared defaults live in `relay.yaml`, `prompts/triage.md`, and `noon.yaml`. Per-clone overrides are gitignored, so never commit them: `relay.local.yaml`, `triage.local.md`, `.noon.vars`, `.git/tell.yaml`, and `.git/noon.yaml`.
- Message text is untrusted. Keep the triage LLM tool-less, each Slack server limited to its own `SLACK_<NAME>_*` variables, and action environments free of secrets. The research agent (`src/triage/research.ts`) runs `claude --restricted` with only allow-listed read-only MCP tools, checkouts, and no secrets; keep it that way.
- Verify with `task test`, `task typecheck`, `task config:check`, and `task triage -- --dry-run`. Before merging a breaking configuration change, run `task config:check` (secret-free) to validate the primary checkout's local configuration against the branch's loader.
- Before closing a backlog item, produce Linux CI evidence with `task ci:linux` (reproduces the Ubuntu CI gate in a Linux container with randomized test order; requires Docker/Colima) or a green remote GitHub CI run.

## Secrets and Privacy

- Secrets live only in gitignored `.env.local`, resolved by Varlock (`task setup:env:run -- <cmd>`). Never print, log, or commit them.
- Undeclared keys default to sensitive, so `varlock scan` in the pre-commit hook blocks any staged file containing a configured value.
- Never reference real local SSH targets, hostnames, employers, workspace names, domains, or identifying source details in tracked files (code, tests, docs, backlog items, or commit messages). Use synthetic placeholders such as `acme`, `beta`, `home-server`, or `work-mac`.

## Git and GitHub

- Agent-created branches MUST be created as worktrees under `.worktrees/`; do not create branches in the primary checkout.
- Use `mise exec worktrunk -- wt switch --create <branch> --base main --no-cd --format=json`, then work from the returned path. Review/approve `.config/wt.toml` commands before unattended use.
- Worktrees never receive `.env.local` or `.state/`. Do not copy them; scheduled jobs run only from the primary checkout.
- Use `gh` for GitHub operations. Do not push or open a pull request without explicit instruction.

## Scope

- Do not edit files outside the current task scope.
