# `perry-self-update` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one-step workspace updates for `my-perry` via both a built-in zero-dep `perry self-update` (`perry update`) CLI command and a manual `Update Perry` GitHub Actions workflow (`template/.github/workflows/perry-update.yml`) sharing the same safe allowlisted updater core.

**Architecture:** `src/adapters/self-update.ts` validates `--source` and `--ref`, stages upstream template files via safe non-shell `execFile("git", ...)` (or reads a local directory directly), validates every managed artifact (bundle size/shebang/imports, `version.json`, fenced rules `< 4000B`, no symlinks, valid existing user fences) before writing anything, and atomically applies only the strict allowlist (`perry.mjs`, `version.json`, fenced `AGENTS.md`/`CLAUDE.md`, `perry-*` skills, and optional `.github/workflows/{perry-automerge.yml,perry-update.yml}`). `src/cli/commands.ts` exposes `perry self-update` (alias `update`) without requiring `PERRY_VAULT_KEY`, while `template/.github/workflows/perry-update.yml` invokes the workspace's own `.perry/bin/perry.mjs self-update` to open/update a human-reviewed `perry/update` PR (gracefully falling back to a clickable compare URL on `403`).

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "Triggers"
        CLI["Terminal / Cloud Chat: perry self-update"]
        GHA["GitHub Phone/Web: Actions -> Update Perry"]
    end

    subgraph "Core Updater (zero runtime deps)"
        SU["src/adapters/self-update.ts (runSelfUpdate)"]
        DET["src/adapters/detect.ts (upsertFencedBlock, writeFileAtomic, assertInsideDir)"]
    end

    subgraph "Upstream & Workspace"
        UP["qquesoyy/perry-agent-workspace-template (or --source local dir)"]
        WS["my-perry: .perry/, fenced AGENTS/CLAUDE.md, perry-* skills, optional workflows"]
        VAULT["Preserved untouched: vault/, custom notes, custom skills, .mcp.json"]
    end

    CLI --> SU
    GHA --> CLI
    UP --> SU
    SU --> DET
    SU --> WS
    SU -. "never reads/writes" .-> VAULT
```

**Tech Stack:** TypeScript 5.x (strict ESM, `NodeNext`), Node.js `>= 22.0.0` (built-ins only at runtime: `node:child_process`, `node:fs/promises`, `node:os`, `node:path`, `node:util`), `esbuild` (devDependency for `template/.perry/bin/perry.mjs`), `tsx` (devDependency), `node:test`, GitHub Actions (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/github-script@v7`).

**Spec:** [2026-12-22-perry-self-update-design.md](../specs/2026-12-22-perry-self-update-design.md)

## Global Constraints

- **Zero runtime deps & offline bundle:** Runtime code (`src/**`) imports only `node:*` and relative modules; `template/.perry/bin/perry.mjs` rebuilds cleanly (`0755`, `0` non-`node:*` imports).
- **No vault key & no vault access:** `perry self-update` requires zero `PERRY_VAULT_KEY`, never reads or writes `vault/`, and never exposes `self-update` as an MCP tool.
- **No downloaded code execution:** Validate the upstream bundle statically (regular file, non-symlink, `<= 10 * 1024 * 1024` bytes, `#!/usr/bin/env node\n`, `0` non-`node:*` static/dynamic/`require()` imports) — never spawn or import it.
- **Default upstream & ref:** `https://github.com/qquesoyy/perry-agent-workspace-template.git`, ref `main`.
- **Strict allowlist:** `.perry/bin/perry.mjs` (`0o755`), `.perry/version.json` (`name === "perry-agent"`, non-empty string `version`, `schema_ver === 1`), `AGENTS.md` / `CLAUDE.md` (fenced body `< 4000` UTF-8 bytes merged via `upsertFencedBlock`), `.{agents,claude,codex}/skills/perry-*` (`/^perry-[A-Za-z0-9_-]+$/`, removing only stale removed `perry-*` skills), `.github/workflows/{perry-automerge.yml,perry-update.yml}` (skipped when `--skip-workflows`, reporting differing filenames in `skippedWorkflows[]`).
- **Safe validation:** `--ref` matches `/^[A-Za-z0-9._/-]{1,128}$/` (no leading `-`, no `..`, no `@{`, no trailing `/` or `.lock`); `--source` is an existing local dir or `https://`/`ssh://`/`git@`/`file://` (no leading `-`, no `http://`); git clone uses `execFile` with `["-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false", "clone", "--depth", "1", "--branch", ref, "--", source, stageDir]`.
- **Atomic pre-validation:** Validate all staged upstream files AND existing workspace rule markers before writing any workspace file.
- **Rules byte budget:** `assets/rules/PERRY_CORE.md` fenced into `template/AGENTS.md` / `template/CLAUDE.md` stays strictly `< 4000` UTF-8 bytes.
- **Workflow safety:** `perry-update.yml` uses `workflow_dispatch` with zero `${{ ... }}` shell interpolation, opens/updates a human-reviewed `perry/update` PR (never auto-merges; `perry-automerge.yml` stays strictly append-only `vault/**/*.enc`), and exits `0` with a clickable compare URL in `GITHUB_STEP_SUMMARY` on `403`.
- **Bilingual docs:** User-facing updates ship in both English and Russian (`README.md`, `README.ru.md`, `template/README.md`) with zero local `/Users/...` paths.

## Review Focus

1. **Malicious or corrupted upstream bundle:** non-`node:*` import, symlink, oversized `> 10 MiB`, missing shebang, bad `version.json`, or malformed upstream `AGENTS.md` fence rejected before ANY file in `workspaceDir` changes (Task 1).
2. **Preservation of user data & fail-closed markers:** user text outside `<!-- PERRY-AGENT:START/END -->` in `AGENTS.md`/`CLAUDE.md`, custom non-`perry-*` skills, `vault/**/*.enc`, `.mcp.json`, `.gitignore`, and `README.md` survive byte-identical; malformed existing workspace markers fail closed with zero writes (Task 1 & Task 4).
3. **Option/shell injection via `--source` or `--ref`:** `-o...`, `http://...`, `--upload-pack=...`, `../main`, `main;id`, `main@{0}`, `bad.lock`, `bad/` rejected fail-closed in both `runSelfUpdate` and `perry-update.yml` (Task 1 & Task 3).
4. **`--skip-workflows` & automerge isolation:** `--skip-workflows` leaves `.github/workflows/` untouched and reports exact differing/missing workflow filenames in `skippedWorkflows[]`, while `perry-automerge.yml` rejects any PR opened by `perry-update.yml` (Task 1 & Task 3).
5. **GitHub Actions `perry-update.yml` edge cases:** handles already-up-to-date no-op, existing open `perry/update` PR reuse, and `403` ("GitHub Actions is not permitted to create or approve pull requests") gracefully with a clickable `compare/...` URL in `GITHUB_STEP_SUMMARY` (Task 3).

---

### Task 1: Core Workspace Self-Updater (`src/adapters/self-update.ts`)

**Files:**
- Create: `src/adapters/self-update.ts`
- Test: `tests/adapters/self-update.test.ts`

**Interfaces:**
- Consumes: `assertInsideDir`, `FENCE_END`, `FENCE_START`, `isEnoent`, `isPlainObject`, `pathExists`, `PERRY_SKILL_DIR_REGEX`, `readTextOrNull`, `upsertFencedBlock`, `writeFileAtomic` from `./detect.js`.
- Produces:
  - `DEFAULT_SELF_UPDATE_SOURCE = "https://github.com/qquesoyy/perry-agent-workspace-template.git"`
  - `DEFAULT_SELF_UPDATE_REF = "main"`
  - `MANAGED_WORKFLOW_FILES = ["perry-automerge.yml", "perry-update.yml"] as const`
  - `MAX_BUNDLE_BYTES = 10 * 1024 * 1024`
  - `validateSelfUpdateRef(ref: string): string`
  - `validateSelfUpdateSource(source: string): Promise<{ kind: "local_dir" | "git_url"; value: string }>`
  - `validateBundleText(content: string, byteLength: number): void`
  - `export interface SelfUpdateOptions { workspaceDir?: string; source?: string; ref?: string; dryRun?: boolean; skipWorkflows?: boolean; }`
  - `export interface SelfUpdateResult { source: string; ref: string; dryRun: boolean; skipWorkflows: boolean; fromVersion: string | null; toVersion: string; changed: boolean; updated: string[]; removed: string[]; skippedWorkflows: string[]; }`
  - `runSelfUpdate(opts?: SelfUpdateOptions): Promise<SelfUpdateResult>`

- [ ] **Step 1: Write failing tests in `tests/adapters/self-update.test.ts`**
  - Test full update from a local directory fixture: updates `.perry/bin/perry.mjs` (`0o755`), `.perry/version.json`, fenced `AGENTS.md`/`CLAUDE.md` (preserving user text above/below markers), adds new `perry-*` skill, updates existing `perry-*` skill, removes stale `perry-obsolete` skill across `.agents`, `.claude`, `.codex`, and updates `.github/workflows/{perry-automerge.yml,perry-update.yml}`.
  - Test preservation: `vault/**/*.enc`, custom non-`perry-*` skills (e.g. `my-custom-skill`), `.mcp.json`, `.gitignore`, `README.md`, and unrelated workflow `.github/workflows/my-ci.yml` remain byte-identical.
  - Test idempotent 2nd run returns `changed: false`, `updated: []`, `removed: []`, and `--dry-run` returns expected `updated`/`removed` without modifying any file on disk.
  - Test `--skip-workflows` leaves `.github/workflows/` untouched and lists only missing/differing managed workflow filenames in `skippedWorkflows[]`.
  - Test updating from a real local bare git repo (`file://...` URL, branch `main`) clones safely and updates cleanly.
  - Test pre-write validation rollback/fail-closed (zero workspace files changed on error): non-`node:*` static/dynamic/`require()` import, missing `#!/usr/bin/env node` shebang, oversized bundle (`> 10 MiB`), invalid `version.json` (`schema_ver: 2` or wrong `name`), symlinked upstream `perry.mjs` or skill file, upstream `AGENTS.md` >= `4000` bytes, malformed existing workspace `AGENTS.md` fence.
  - Test `--ref` and `--source` injection rejections: `-o`, `--upload-pack=evil`, `../main`, `main;id`, `main@{0}`, `bad.lock`, `bad/`, `http://example.com/repo.git`, nonexistent local dir.
- [ ] **Step 2: Run test to verify failure**
  - Run: `node --import tsx --test tests/adapters/self-update.test.ts`
  - Expected: FAIL (`Cannot find module '../../src/adapters/self-update.js'`).
- [ ] **Step 3: Implement `src/adapters/self-update.ts`**
  - Validate `ref` and `source` before touching git or fs.
  - For `git_url`, clone into `mkdtemp(path.join(os.tmpdir(), "perry-self-update-"))` using `execFile("git", ["-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false", "clone", "--depth", "1", "--branch", ref, "--", source, stageDir])` and remove temp dir in `finally`.
  - Validate all staged upstream files (non-symlink via `lstat`, `assertInsideDir`, bundle regex scan for non-`node:*` static/dynamic/`require()` imports matching `tests/template/bundle-and-workflow.test.ts`, `version.json` schema, fenced `AGENTS.md`/`CLAUDE.md` `< 4000` UTF-8 bytes) and pre-validate existing workspace `AGENTS.md`/`CLAUDE.md` via `upsertFencedBlock` **before** applying any write.
  - Refuse symlinks on existing destination files/skill dirs via `lstat` + `assertInsideDir`.
  - Write updated files atomically via `writeFileAtomic` (using `0o755` for `.perry/bin/perry.mjs`, `0o644` default for docs/skills/workflows); remove stale `perry-*` skill directories missing from upstream across `.agents`, `.claude`, `.codex`.
  - Never read or write `vault/`.
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npm run typecheck && node --import tsx --test tests/adapters/self-update.test.ts`
  - Expected: PASS (`0` fail).
- [ ] **Step 5: Commit**
  - `git add src/adapters/self-update.ts tests/adapters/self-update.test.ts && git commit -m "feat(self-update): add safe allowlisted workspace self-updater"`

---

### Task 2: CLI `perry self-update` (alias `update`)

**Files:**
- Modify: `src/cli/commands.ts`
- Test: `tests/adapters/platforms.test.ts`

**Interfaces:**
- Consumes: `runSelfUpdate`, `DEFAULT_SELF_UPDATE_SOURCE`, `DEFAULT_SELF_UPDATE_REF` from `../adapters/self-update.js`.
- Produces:
  - `BOOLEAN_FLAGS` adds `"skip-workflows"`.
  - `runCli` handles `canonicalCmd === "self-update"` (alias `"update"` → `"self-update"`) **outside** `VAULT_COMMANDS` (zero `PERRY_VAULT_KEY` needed!), accepting `--source <url|dir>`, `--ref <ref>`, `--workspace <dir>`, `--dry-run`, `--skip-workflows`, `--json`.
  - `HELP_TEXT` updated with `self-update [--source <url|dir>] [--ref <ref>] [--dry-run] [--skip-workflows] [--json]  (alias: update)`.
  - MCP tool definitions (`src/mcp/tools.ts`) are NOT modified (`self-update` stays strictly CLI-only).

- [ ] **Step 1: Write failing tests in `tests/adapters/platforms.test.ts`**
  - Test `runCli(["self-update", "--source", fixtureDir, "--workspace", wsDir, "--json"])` succeeds **without** `PERRY_VAULT_KEY` set, returns structured `SelfUpdateResult` JSON, and updates workspace files cleanly.
  - Test alias `runCli(["update", "--source", fixtureDir, "--workspace", wsDir, "--dry-run", "--skip-workflows", "--json"])` works identically and leaves `.github/workflows/` untouched while reporting `skippedWorkflows`.
  - Test `perry self-update` rejects secret flags (`--key=...`, `--passphrase=...`) via `FORBIDDEN_SECRET_FLAGS` and rejects invalid `--ref` / `--source` cleanly with redacted stderr.
  - Test `perry mcp` `tools/list` still exposes exactly 16 tools (no `self-update` MCP tool).
- [ ] **Step 2: Run test to verify failure**
  - Run: `node --import tsx --test tests/adapters/platforms.test.ts`
  - Expected: FAIL (`Unknown command "self-update"`).
- [ ] **Step 3: Implement `self-update` / `update` routing in `src/cli/commands.ts`**
  - Map command alias `"update"` → `"self-update"` (verify no conflict with domain `sub === "update"`).
  - Add `"skip-workflows"` to `BOOLEAN_FLAGS`.
  - Call `runSelfUpdate({ workspaceDir, source, ref, dryRun, skipWorkflows })` and emit JSON or concise human summary (redacting any accidental `perry_v1_*` substrings).
  - Reject empty/missing values for `--source` or `--ref` if the flag is present (`parsed.flags.has(...)`).
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npm run typecheck && node --import tsx --test tests/adapters/platforms.test.ts tests/adapters/self-update.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/cli/commands.ts tests/adapters/platforms.test.ts && git commit -m "feat(cli): add perry self-update command without vault key requirement"`

---

### Task 3: GitHub Action `perry-update.yml`, `PERRY_CORE.md` & Workspace Bundle Rebuild

**Files:**
- Create: `template/.github/workflows/perry-update.yml`
- Modify: `assets/rules/PERRY_CORE.md`
- Modify: `tests/template/bundle-and-workflow.test.ts`
- Regenerated by `npm run bundle:workspace`: `template/.perry/bin/perry.mjs`, `template/AGENTS.md`, `template/CLAUDE.md`

**Interfaces:**
- Consumes: Task 2 CLI `node .perry/bin/perry.mjs self-update`.
- Produces:
  - `template/.github/workflows/perry-update.yml` containing markers `// PERRY-UPDATE-HELPER:START` and `// PERRY-UPDATE-HELPER:END` with testable pure functions:
    - `validateUpdateRef(ref: string): { ok: boolean; reason?: string }` (matching `validateSelfUpdateRef` rules)
    - `formatUpdatePullRequestResult(input)` / `handlePrCreationOutcome(...)` (handling already-up-to-date, reusing open `perry/update` PR, and `403` compare URL fallback in `GITHUB_STEP_SUMMARY`).
  - `assets/rules/PERRY_CORE.md`: 1 concise line noting `perry self-update` / `Update Perry` Action (keeping fenced `template/AGENTS.md` and `template/CLAUDE.md` strictly `< 4000` UTF-8 bytes).
  - Rebuilt `template/.perry/bin/perry.mjs` (`0755`, `0` non-`node:*` imports).

- [ ] **Step 1: Write failing tests in `tests/template/bundle-and-workflow.test.ts`**
  - Verify `template/.github/workflows/perry-update.yml` exists, uses `workflow_dispatch` (never `pull_request_target`), has zero `${{ ... }}` interpolation inside `run:` shell lines (passes `inputs.ref` via `env:`), uses `PERRY_UPDATE_TOKEN` only when set (otherwise passes `--skip-workflows`), and contains `PERRY-UPDATE-HELPER:START/END`.
  - Extract and test helper functions via `vm.Script` (matching existing `perry-automerge.yml` test style):
    - `validateUpdateRef` accepts `"main"`, `"v0.2.0"`, `"release/1.0"` and rejects `"-x"`, `"../main"`, `"main;id"`, `"main@{0}"`, `"bad.lock"`, `"bad/"`.
    - `buildCompareUrl` / `summarizeUpdateOutcome` builds the right summary & compare URL on `403` ("GitHub Actions is not permitted to create or approve pull requests") and notes `skippedWorkflows`.
  - Verify `perry-automerge.yml` validator strictly rejects PRs modifying `.perry/bin/perry.mjs`, `AGENTS.md`, `.agents/skills/perry-watchers/SKILL.md`, and `.github/workflows/perry-update.yml`.
- [ ] **Step 2: Run test to verify failure**
  - Run: `node --import tsx --test tests/template/bundle-and-workflow.test.ts`
  - Expected: FAIL (`ENOENT` on `perry-update.yml`).
- [ ] **Step 3: Create `perry-update.yml`, update `PERRY_CORE.md`, and run `npm run bundle:workspace`**
  - Implement `template/.github/workflows/perry-update.yml`:
    - `workflow_dispatch` input `ref` (default `"main"`).
    - Checkout with `secrets.PERRY_UPDATE_TOKEN || github.token` (`persist-credentials: true`).
    - Setup Node 22.
    - Validate `process.env.PERRY_UPDATE_REF` in Node via `validateUpdateRef`.
    - Run `node .perry/bin/perry.mjs self-update --ref "$PERRY_UPDATE_REF" [--skip-workflows when no PERRY_UPDATE_TOKEN] --json`, saving JSON result to a temp file outside git tracking (e.g. `$RUNNER_TEMP/perry-update.json`).
    - If `!changed`, write "Already up to date" to `GITHUB_STEP_SUMMARY` and exit `0`.
    - If `changed`, create/reset branch `perry/update`, commit only managed changes (`git add -A` scoped to managed paths), push `--force-with-lease origin HEAD:refs/heads/perry/update`, then via `actions/github-script@v7`: reuse an existing open PR for `head: "<owner>:perry/update"` if present (updating body), otherwise create a PR; on HTTP `403`, exit `0` and append the clickable `compare/<default_branch>...perry/update` URL plus instructions to `GITHUB_STEP_SUMMARY`.
  - Add 1 crisp bullet to `assets/rules/PERRY_CORE.md` (mentioning `perry self-update` and `Update Perry` Action, keeping fenced bytes `< 4000`).
  - Run `npm run bundle:workspace` and verify `perry.mjs` (`0755`, `0` non-`node:*` imports) and `AGENTS.md`/`CLAUDE.md` byte size (`< 4000`).
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npm run typecheck && node --import tsx --test tests/assets/assets.test.ts tests/template/bundle-and-workflow.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add assets/rules/PERRY_CORE.md template/ tests/template/bundle-and-workflow.test.ts && git commit -m "feat(template): add Update Perry workflow, document self-update in PERRY_CORE, and rebuild bundle"`

---

### Task 4: Bilingual Docs (`EN` + `RU`) & Full E2E Self-Update Lifecycle Test

**Files:**
- Modify: `README.md`
- Modify: `README.ru.md`
- Modify: `template/README.md`
- Modify: `tests/e2e/full-lifecycle.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3 (vendored `template/.perry/bin/perry.mjs` containing `self-update`, `template/.github/workflows/perry-update.yml`, `template/.github/workflows/perry-automerge.yml`).
- Produces:
  - Concise mobile-friendly EN & RU update guides in `README.md`, `README.ru.md`, and `template/README.md`:
    - Phone/web: **Actions → Update Perry → Run workflow** → review & merge PR (explaining `--skip-workflows` / optional `PERRY_UPDATE_TOKEN` and the 1-tap compare link fallback).
    - Mac/cloud chat: `node .perry/bin/perry.mjs self-update` (or say *"Perry, update yourself"* / *«Перри, обнови себя»*).
    - Existing `my-perry` one-time migration command: `npx --yes github:qquesoyy/perry-agent self-update --workspace /path/to/my-perry` (or `node /path/to/perry-agent/template/.perry/bin/perry.mjs self-update --workspace /path/to/my-perry`).
    - Zero local `/Users/...` paths.
  - E2E test in `tests/e2e/full-lifecycle.test.ts` exercising the vendored `template/.perry/bin/perry.mjs` (isolated dir, zero `node_modules`) simulating an old `my-perry` workspace (with `vault/**/*.enc`, user notes outside markers in `AGENTS.md`/`CLAUDE.md`, a custom skill, and an old `perry-automerge.yml` missing `watcher|watcher_state`) running `self-update --source file://<bare-template-repo> --json` **with zero `PERRY_VAULT_KEY`**, verifying:
    - `perry.mjs` updated (`0755`), `perry-watchers` skill added across `.agents`, `.claude`, `.codex`, `perry-automerge.yml` gained `watcher|watcher_state`, and `perry-update.yml` was installed.
    - `vault/` `.enc` bytes, user notes outside markers, custom skill, and `.mcp.json` survived byte-identical.
    - `--skip-workflows` leaves workflows untouched and lists differing workflows in `skippedWorkflows[]`.
    - Re-running returns `changed: false`.

- [ ] **Step 1: Add E2E self-update test in `tests/e2e/full-lifecycle.test.ts`**
- [ ] **Step 2: Run E2E test**
  - Run: `node --import tsx --test tests/e2e/full-lifecycle.test.ts`
  - Expected: PASS (verifying the real rebuilt bundle end-to-end).
- [ ] **Step 3: Update `README.md`, `README.ru.md`, and `template/README.md`**
  - Keep bullets short & mobile-friendly; zero `/Users/...` paths; keep existing `16` tools / `9` skills counts accurate (no new MCP tool added).
- [ ] **Step 4: Run full project verification**
  - Run: `npm run typecheck && npm run build && npm run bundle:workspace && npm test && git diff --exit-code template/.perry/ template/AGENTS.md template/CLAUDE.md template/.agents/ template/.claude/ template/.codex/ template/.github/`
  - Expected: exit `0`, `100%` pass, `0` failed, `0` skipped, clean diff on generated template files.
- [ ] **Step 5: Commit**
  - `git add README.md README.ru.md template/README.md tests/e2e/full-lifecycle.test.ts && git commit -m "docs,test: document perry self-update / Update Perry in EN/RU and add E2E test"`

---

## Self-Review Checklist

- **Spec coverage:** Default upstream/ref (Task 1), strict allowlist + symlink/bundle/version/fence validation (Task 1), `vault/` untouched & no `PERRY_VAULT_KEY` (Tasks 1, 2, 4), `perry self-update` / `update` CLI + no MCP tool (Task 2), `perry-update.yml` + `PERRY_CORE.md` `< 4000B` + `403` compare fallback + `perry-automerge.yml` unchanged (Task 3), EN/RU docs & existing `my-perry` bootstrap command + E2E test (Task 4).
- **Type consistency:** `SelfUpdateOptions`, `SelfUpdateResult`, `runSelfUpdate`, `validateSelfUpdateRef`, `validateSelfUpdateSource`, `validateBundleText`, `MANAGED_WORKFLOW_FILES`, `skippedWorkflows` match across Tasks 1–4.
- **Review Focus:** All 5 failure modes pinned to concrete task tests.
- **Path hygiene:** Relative spec link (`../specs/...`), zero local `/Users/...` paths inside repo files.
