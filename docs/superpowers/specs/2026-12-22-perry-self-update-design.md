# `perry-self-update` Design Specification

- **Status:** Approved (small-change design)
- **Date:** 2026-12-22
- **Target repos:** `qquesoyy/perry-agent` and `qquesoyy/perry-agent-workspace-template`

## Intent & Why

Updating an existing `my-perry` personal workspace currently requires manually copying `.perry/bin/perry.mjs`, `AGENTS.md`, `CLAUDE.md`, `perry-*` skills, and editing `.github/workflows/perry-automerge.yml`. Existing `perry upgrade` only refreshes the local host bundle/platform configs and does not fetch updates from GitHub or update the `my-perry` workspace files from a phone or cloud chat.

The goal is to make updating `my-perry` a single step both for migrating existing workspaces (including to `perry-watchers`) and for every future release.

## Goals, Non-Goals, and Anti-Goals

- **Goals**
  - One-tap phone/web updates via a manual GitHub Actions workflow (`Update Perry` / `.github/workflows/perry-update.yml`) that opens a human-reviewed Pull Request.
  - One-command CLI/cloud-chat updates via `perry self-update` (alias: `perry update`), bundled inside `.perry/bin/perry.mjs` with zero runtime npm deps and zero `PERRY_VAULT_KEY` requirement.
  - Strict managed allowlist; 100% preservation of `vault/`, user rules outside `<!-- PERRY-AGENT:START/END -->` fences, custom non-`perry-*` skills, `.mcp.json`, `.gitignore`, and `README.md`.
  - Offline-testable flags: `--source <local-dir|git-url>`, `--ref <ref>`, `--workspace <dir>`, `--dry-run`, `--skip-workflows`, and `--json`.
- **Non-Goals**
  - Never auto-merge code, rules, skills, or workflow updates (`perry-automerge.yml` stays strictly append-only for `vault/**/*.enc` and initial bootstrap).
  - Never expose `self-update` as an MCP tool (prevents prompt-driven self-modification).
  - Never execute downloaded code during an update.
- **Anti-Goals**
  - Clobbering `vault/` or user customizations outside Perry's managed blocks.
  - Allowing symlink traversal, git option injection, or shell injection via `--source` or `--ref`.
  - Failing cryptically when GitHub's default repo setting blocks Actions from opening PRs or editing `.github/workflows/`.

## Approaches Considered

1. **Local CLI only (`perry self-update`):** solves Mac/cloud chat and updates `.github/workflows/` cleanly, but cannot be triggered with one tap from a phone without a terminal.
2. **GitHub Actions only (`perry-update.yml`):** one tap from a phone, but default `GITHUB_TOKEN` cannot modify `.github/workflows/` (GitHub security restriction) and cannot help local CLI users without pushing first.
3. **Both sharing one `perry self-update` engine (chosen by user):** single safe updater core used both directly (`perry self-update`) and inside `perry-update.yml`. Default `GITHUB_TOKEN` updates code/rules/skills and opens/updates a rolling `perry/update` PR (falling back gracefully to a clickable `compare/...` link in `GITHUB_STEP_SUMMARY` on `403` PR creation); when `secrets.PERRY_UPDATE_TOKEN` is configured or when run locally on Mac, workflow files are updated too.

## Design Contract

### Default Upstream Source & Ref

- Default `source`: `https://github.com/qquesoyy/perry-agent-workspace-template.git`
- Default `ref`: `main`
- `--source` accepts either an existing local directory (resolved with `path.resolve`, never starting with `-`) or a git URL matching `https://`, `ssh://`, `git@`, or `file://` (rejecting leading `-` and plaintext `http://`).
- `--ref` must match `/^[A-Za-z0-9._/-]{1,128}$/` and must not start with `-`, contain `..`, contain `@{`, or end with `/` or `.lock`.

### Strict Managed Allowlist

Only these paths may be created, updated, or (for removed `perry-*` skills) deleted inside `workspaceDir`:

1. `.perry/bin/perry.mjs` — regular file, non-symlink, `<= 10 MiB` (`10 * 1024 * 1024` bytes), starts with `#!/usr/bin/env node\n`, `0` non-`node:*` static/dynamic/`require()` imports; written atomically with mode `0o755`.
2. `.perry/version.json` — valid JSON object with `name === "perry-agent"`, non-empty string `version`, and `schema_ver === 1`.
3. `AGENTS.md` and `CLAUDE.md` — upstream fenced body strictly `< 4000` UTF-8 bytes; merged into existing workspace files using `upsertFencedBlock` so user notes outside markers are preserved untouched (malformed existing markers fail closed before any write).
4. `.agents/skills/perry-*`, `.claude/skills/perry-*`, `.codex/skills/perry-*` — directory names matching `PERRY_SKILL_DIR_REGEX` (`/^perry-[A-Za-z0-9_-]+$/`). Custom non-`perry-*` skills are untouched; stale `perry-*` skills removed upstream are deleted inside those three directories only.
5. `.github/workflows/perry-automerge.yml` and `.github/workflows/perry-update.yml` — when `--skip-workflows` is passed, never written; any file whose bytes differ from upstream (or is missing locally) is reported in `skippedWorkflows[]`.

### Staging, Atomicity & Git Safety

- Fetch git sources into a fresh temp directory with:
  `execFile("git", ["-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false", "clone", "--depth", "1", "--branch", ref, "--", source, stageDir])`
  and always delete the temp directory in `finally`.
- Validate **all** allowlisted upstream files (symlink refusal via `lstat`, `assertInsideDir`, bundle size/shebang/imports, `version.json` schema, fenced rule `< 4000` bytes, existing user rule fences) **before** writing a single file in `workspaceDir`.
- No `PERRY_VAULT_KEY` is required; `vault/` is never read or written.
- `--dry-run` performs the full validation and diff computation and returns what would change without touching `workspaceDir`.

### GitHub Actions Workflow (`template/.github/workflows/perry-update.yml`)

- Trigger: `workflow_dispatch` with optional `ref` input (default `main`).
- Never interpolates `${{ inputs.ref }}` directly into shell commands — passed via `env:` and validated in Node before use.
- Permissions: `contents: write`, `pull-requests: write`.
- Uses `secrets.PERRY_UPDATE_TOKEN` if non-empty (enabling `.github/workflows/*` updates), otherwise uses `github.token` and passes `--skip-workflows`.
- Runs the workspace's own `node .perry/bin/perry.mjs self-update --ref "$PERRY_UPDATE_REF" ... --json`.
- If nothing changed, exits cleanly without creating a branch or PR (writes concise note to `GITHUB_STEP_SUMMARY`).
- If files changed, commits to a rolling `perry/update` branch and opens (or updates) a PR against the default branch with the `perry: update ...` title and a note listing any `skippedWorkflows`.
- If PR creation returns `403` (default GitHub Actions setting), exits `0` with a clickable one-tap `compare/<base>...perry/update` URL and summary in `GITHUB_STEP_SUMMARY`.
- `perry-automerge.yml` continues to reject any PR touching non-`vault/` paths, so update PRs always require human review/merge.

### Existing `my-perry` Bootstrap & Rule Mention

- Add 1 concise line to `assets/rules/PERRY_CORE.md` mentioning `perry self-update` and the `Update Perry` Action (keeping fenced `AGENTS.md` / `CLAUDE.md` strictly `< 4000` UTF-8 bytes).
- For existing `my-perry` repos that do not yet have `perry-update.yml` or `self-update`:
  - `node /path/to/perry-agent/template/.perry/bin/perry.mjs self-update --workspace /path/to/my-perry`
  - or `npx --yes github:qquesoyy/perry-agent self-update --workspace /path/to/my-perry`
  (updates bundle, rules, skills, `perry-automerge.yml`, and adds `perry-update.yml` in one command).

## Left to the Builder

- Exact helper decomposition inside `src/adapters/self-update.ts` (reusing `upsertFencedBlock`, `writeFileAtomic`, `assertInsideDir`, `isEnoent`, `PERRY_SKILL_DIR_REGEX`, `FENCE_START`, `FENCE_END` from `src/adapters/detect.ts`).
- Exact human-readable output format when `--json` is omitted (redacting any accidental `perry_v1_*` substrings).
- Whether `perry update` routes to `self-update` directly inside `src/cli/commands.ts` (confirm no collision with existing subcommands — `update` only existed under a domain subcommand, not as a top-level command).
