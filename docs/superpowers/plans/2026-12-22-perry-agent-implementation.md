# perry-agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `perry-agent` v1 — an open-source, mobile-first, cloud-workspace-ready proactive personal assistant for Antigravity, Claude Code, and OpenAI Codex backed by a zero-plaintext immutable encrypted Git vault, dual MCP + CLI engine, deep interactive onboarding, and full cross-AI portability.

**Architecture:** All user state lives in a personal workspace (`my-perry` private GitHub repo or local `~/perry-agent`) as immutable append-only AES-256-GCM event files (`vault/events/<kind>/<uuid>/<ts>-<rand8>.enc`) so concurrent phone/web/desktop branches merge with zero conflicts and zero plaintext in filenames, payloads, or commit messages. A zero-runtime-dependency TypeScript core exposes 15 cohesive operations identically over stdio MCP (`perry-mcp`) and workspace CLI (`perry <cmd> --json`), vendored into the template as a single offline-capable bundle (`.perry/bin/perry.mjs`). Thin non-destructive adapters wire Antigravity, Claude Code, and Codex alongside OS schedulers, native notifications, guard hooks, and bilingual EN/RU documentation.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "Surfaces (Mobile / Web / Desktop)"
        AG["Antigravity (Mobile + Web + Desktop)"]
        CC["Claude (Mobile Code + Web + CLI)"]
        CX["Codex (ChatGPT Mobile + Cloud + CLI)"]
    end

    subgraph "perry-agent Runtime (Zero Runtime Deps)"
        MCP["src/mcp (Stdio JSON-RPC 2.0)"]
        CLI["src/cli (perry / perry-agent)"]
        ENG["src/core (PerryEngine, Briefing, Trust, Search)"]
        VLT["src/vault (Crypto, Store, Keychain, Unlock Agent, Git Sync)"]
        PRT["src/portability (Parsers, Transcripts, PERRY1 Archive)"]
        ADP["src/adapters (Antigravity, Claude, Codex, Hooks, Installer)"]
        PRO["src/proactive (Runner, OS Scheduler, OS Notifier)"]
    end

    AG --> MCP
    CC --> MCP
    CX --> MCP
    AG --> CLI
    CC --> CLI
    CX --> CLI
    MCP --> ENG
    CLI --> ENG
    CLI --> PRT
    CLI --> ADP
    CLI --> PRO
    ENG --> VLT
    PRT --> VLT
    PRO --> VLT
    ADP --> ENG
```

**Tech Stack:** TypeScript 5.x (strict ESM, `NodeNext`), Node.js `>= 22.0.0` (built-ins only at runtime: `node:crypto`, `node:fs/promises`, `node:zlib`, `node:http`, `node:net`, `node:child_process`, `node:readline/promises`, `node:test`), `esbuild` (devDependency for zero-dep `.perry/bin/perry.mjs` bundle), `tsx` (devDependency for running TS tests).

**Spec:** [2026-12-22-perry-agent-design.md](file:///Users/kirillbabkin/Desktop/perry-agent/docs/superpowers/specs/2026-12-22-perry-agent-design.md)

## Global Constraints

- **Project & package naming:** Project/repo/npm package is `perry-agent`; template repo is `perry-agent-workspace-template`; CLI binaries are `perry` and `perry-agent`; env vars are `PERRY_VAULT_KEY`, `PERRY_AGENT_HOME`, `PERRY_AGENT_KEY_CMD`; fenced rule markers are `<!-- PERRY-AGENT:START -->` / `<!-- PERRY-AGENT:END -->`.
- **Zero native addons & zero runtime npm dependencies:** Runtime code (`src/**`) MUST import only Node.js built-ins (`node:*`) and relative local modules — zero `node-gyp`, zero runtime `dependencies` in `package.json`, so `.perry/bin/perry.mjs` runs 100% offline in closed cloud sandboxes in `< 80ms`.
- **Zero plaintext at rest:** `vault/` filenames, encrypted payloads, and git commit messages (`perry: sync <ISO>`) MUST NEVER contain user text, task titles, personal facts, or keys; every event uses AES-256-GCM (random 96-bit IV + AAD `uuid|kind|revision_file|schema_ver`).
- **Master key format:** `PERRY_VAULT_KEY` MUST strictly match `^perry_v1_[A-Za-z0-9_-]{43}$` (32 random bytes base64url).
- **No secrets in LLM context:** Neither MCP tools nor agent-callable CLI subcommands may accept `PERRY_VAULT_KEY`, recovery passphrases, or `.perry` archive passphrases as arguments.
- **Defense-in-depth trust model:** Agent MCP/CLI `perry_trust` allows `check`, `list_policies`, and `tighten` (`auto -> ask -> deny`) ONLY — never `loosen` (`ask/deny -> auto`).
- **No Telegram & no 24/7 polling daemon in v1:** Proactive Contour 2 uses Antigravity `sidecar.json` (disabled by default) and OS schedulers (`launchd`, Windows Task Scheduler, `systemd --user`/`cron`) with OS desktop notifications only.
- **Core rule budget:** `PERRY_CORE.md` MUST stay `< 4,000` bytes, enforce smart activation (auto-briefing only in `my-perry`/approved personal workspaces, silent in unrelated work repos until invoked), and enforce mobile-first formatting (no wide Markdown tables).
- **Bilingual GitHub docs:** All user-facing docs (`README`, `MODELS`, `CONNECTORS`, `PRIVACY`) ship in both English and Russian (`README.ru.md`, `docs/ru/*.md`).

## Review Focus

1. **Tampered/corrupt `.enc` file or wrong `PERRY_VAULT_KEY`:** Reading a vault with a wrong key MUST fail immediately via `vault/keycheck.enc`, and a corrupted event file MUST throw an authenticated integrity error rather than silently dropping user data *(pinned in Tasks 1 & 2)*.
2. **Concurrent cloud edits to the same record UUID merged via GitHub:** Two branches writing `<ts1>-<r1>.enc` and `<ts2>-<r2>.enc` under the same `vault/events/<kind>/<uuid>/` MUST merge with zero Git conflicts and reduce deterministically without losing unrelated fields in `profile`/`onboarding` *(pinned in Task 2)*.
3. **Accidental secret exfiltration into git history or commit messages:** `git-sync` MUST refuse to commit if staged content contains `perry_v1_*` or `.env`, and commit messages MUST strictly match `^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$` regardless of record contents *(pinned in Task 3)*.
4. **Unrelated work coding sessions under default `perry-only` transcript sync & `--purge-source`:** Sessions outside `my-perry`/approved personal dirs that never called `perry_*` domain tools MUST NEVER be archived or deleted by default `perry-only` mode *(pinned in Task 6)*.
5. **Pre-existing complex user configs (`~/.claude.json`, `~/.claude/CLAUDE.md`, `~/.codex/config.toml`) during install/uninstall:** Running `init` twice MUST be idempotent and preserve all pre-existing user servers/rules verbatim; `uninstall` MUST remove ONLY `perry-agent` entries and fenced blocks *(pinned in Task 8)*.

---

## File Structure

- `package.json`, `tsconfig.json`, `scripts/build-workspace-bundle.mjs` — package manifest, TS strict config, zero-dep single-file bundler.
- `src/types.ts` — canonical TypeScript types for all 15 vault record kinds, 15 engine operations, and `TranscriptV1`.
- `src/vault/crypto.ts` — `perry_v1_*` keygen/parse, AES-256-GCM envelope encrypt/decrypt with AAD, `scrypt` key wrap (`key.enc`) and `keycheck.enc`.
- `src/vault/store.ts` — immutable append-only `vault/events/` & `vault/transcripts/` store, atomic writes, LWW + field-merge reducer, RAM index with mtime invalidation, `compact()`.
- `src/vault/keychain.ts` — key resolver (`PERRY_VAULT_KEY` → RAM socket → OS Keychain → `PERRY_AGENT_KEY_CMD`) and OS Keychain adapters.
- `src/vault/unlock-agent.ts` — headless RAM-only Unix-socket unlock daemon (`0600`, TTL, never touches disk with key).
- `src/vault/git-sync.ts` — commit-on-write with opaque messages, secret-leak guard, `pull --rebase`/`push`.
- `src/core/search.ts` — in-RAM search/filter over decrypted records & transcript digests.
- `src/core/trust.ts` — default v1 policies, `check`/`listPolicies`/`tighten` (rejects loosening), out-of-band `setPolicyOutOfBand`, append-only approvals (`request`, `recordOutcome`, `listPending`, `auditLog`).
- `src/core/briefing.ts` — session briefing builder, missed-morning-ritual catch-up, mobile-first item cap (max 7 bullets).
- `src/core/engine.ts` — `PerryEngine` implementing all 15 cohesive operations cleanly.
- `src/security/out-of-band.ts` — masked TTY passphrase prompt + ephemeral `127.0.0.1` one-time-token localhost web form (`Host`/`Origin` validation, 5-min auto-close).
- `src/mcp/protocol.ts`, `src/mcp/tools.ts` — zero-dep JSON-RPC 2.0 Stdio MCP server + 15 tool schemas.
- `src/portability/parsers.ts`, `src/portability/transcripts.ts`, `src/portability/archive.ts` — Antigravity/Claude/Codex JSONL parsers, `perry-only` classifier, confirmed `--purge-source`, `PERRY1` encrypted archive export/import.
- `src/proactive/notifier.ts`, `src/proactive/scheduler.ts`, `src/proactive/runner.ts` — OS desktop notifications + quiet hours/rate limit, OS scheduler generators + Antigravity sidecar sync, deduplicated ritual runner with read-only allowlist & deterministic vault fallback.
- `src/adapters/detect.ts`, `src/adapters/antigravity.ts`, `src/adapters/claude.ts`, `src/adapters/codex.ts`, `src/adapters/hooks-runner.ts`, `src/adapters/installer.ts` — platform auto-detection, non-destructive adapters, mechanical guard-hook handler, `init`/`doctor`/`upgrade`/`uninstall`.
- `src/cli/commands.ts`, `src/cli/index.ts` — CLI router for `mcp`, 15 `--json` domain commands, and admin/sync commands.
- `assets/rules/PERRY_CORE.md`, `assets/skills/perry-*/SKILL.md`, `assets/keygen/index.html` — portable rules, 8 modular skills, offline Web Crypto keygen page.
- `template/**` — ready-to-use `perry-agent-workspace-template` (`my-perry`) with vendored `.perry/bin/perry.mjs` and path-restricted `.github/workflows/perry-automerge.yml`.
- `README.md`, `README.ru.md`, `docs/*.md`, `docs/ru/*.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE` — bilingual docs & OSS governance.

---

### Task 1: Project Scaffold, Domain Types & Vault Cryptography

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`
- Create: `src/types.ts`, `src/vault/crypto.ts`
- Test: `tests/vault/crypto.test.ts`

**Interfaces:**
- Consumes: Node.js built-in `node:crypto`
- Produces:
  - `src/types.ts`: `RecordKind` union (`"profile" | "onboarding" | "memory" | "task" | "goal" | "habit" | "life_log" | "research" | "file_ref" | "comms_snapshot" | "trust_policy" | "approval" | "handoff" | "ritual_run" | "schedule"`), `VaultEventEnvelope<T>`, `TrustMode` (`"auto" | "ask" | "deny"`), `TrustCategory`, `TranscriptV1`, `VaultManifest`
  - `src/vault/crypto.ts`:
    - `KEY_PREFIX = "perry_v1_"`
    - `generateMasterKey(): string`
    - `parseMasterKey(encoded: string): Buffer` (throws on invalid prefix/length)
    - `encryptEnvelope(key: Buffer, plaintext: Buffer, aad: string): Buffer`
    - `decryptEnvelope(key: Buffer, ciphertext: Buffer, aad: string): Buffer`
    - `createKeyCheck(key: Buffer): Buffer` / `verifyKeyCheck(key: Buffer, blob: Buffer): boolean`
    - `wrapKeyWithPassphrase(dek: Buffer, passphrase: string, scryptParams?: ScryptParams): Buffer`
    - `unwrapKeyWithPassphrase(wrapped: Buffer, passphrase: string): Buffer`

- [ ] **Step 1: Initialize git repo & TypeScript project scaffold**

Create `package.json` (`"name": "perry-agent"`, `"type": "module"`, `"engines": { "node": ">=22.0.0" }`, `"bin": { "perry": "./dist/cli/index.js", "perry-agent": "./dist/cli/index.js" }`, zero `dependencies`, `devDependencies`: `typescript`, `esbuild`, `@types/node`, `tsx`; scripts: `build`, `bundle:workspace`, `typecheck`, `test`), `tsconfig.json` (`strict: true`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `target: "ES2023"`, `outDir: "dist"`), and `.gitignore` (`node_modules/`, `dist/`, `.env`, `*.key`). Run `git init && npm install`.

- [ ] **Step 2: Write the failing crypto tests (`tests/vault/crypto.test.ts`)**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  generateMasterKey, parseMasterKey, encryptEnvelope, decryptEnvelope,
  createKeyCheck, verifyKeyCheck, wrapKeyWithPassphrase, unwrapKeyWithPassphrase,
} from "../../src/vault/crypto.js";

test("generateMasterKey produces valid perry_v1_ 256-bit base64url key", () => {
  const k = generateMasterKey();
  assert.match(k, /^perry_v1_[A-Za-z0-9_-]{43}$/);
  assert.equal(parseMasterKey(k).length, 32);
  assert.throws(() => parseMasterKey("weak-password"));
});

test("AES-256-GCM envelope round-trip, AAD binding, and tamper rejection", () => {
  const key = parseMasterKey(generateMasterKey());
  const aad = "uuid-1|task|1700000000-abcd1234.enc|1";
  const ct = encryptEnvelope(key, Buffer.from("secret health note"), aad);
  assert.equal(ct.toString("utf8").includes("secret"), false);
  assert.equal(decryptEnvelope(key, ct, aad).toString("utf8"), "secret health note");
  assert.throws(() => decryptEnvelope(key, ct, "uuid-2|task|1700000000-abcd1234.enc|1"));
  const tampered = Buffer.from(ct);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptEnvelope(key, tampered, aad));
});

test("keycheck detects wrong key immediately & passphrase wrap round-trips", () => {
  const k1 = parseMasterKey(generateMasterKey());
  const k2 = parseMasterKey(generateMasterKey());
  const check = createKeyCheck(k1);
  assert.equal(verifyKeyCheck(k1, check), true);
  assert.equal(verifyKeyCheck(k2, check), false);
  const wrapped = wrapKeyWithPassphrase(k1, "correct-horse-battery", { N: 16384, r: 8, p: 1 });
  assert.deepEqual(unwrapKeyWithPassphrase(wrapped, "correct-horse-battery"), k1);
  assert.throws(() => unwrapKeyWithPassphrase(wrapped, "wrong-pass"));
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx tsx --test tests/vault/crypto.test.ts`
Expected: FAIL with module not found for `src/vault/crypto.js`.

- [ ] **Step 4: Implement `src/types.ts` and `src/vault/crypto.ts`**

Define all domain interfaces in `src/types.ts`. Implement `src/vault/crypto.ts` using `node:crypto` (`randomBytes`, `createCipheriv("aes-256-gcm")`, `scryptSync` default `N=131072, r=8, p=1`, `maxmem: 256 * 1024 * 1024`). Binary envelope format: `[1B version=1][12B IV][16B authTag][ciphertext]`. Key-wrap format: JSON header `{ v: 1, kdf: "scrypt", N, r, p, salt }` + GCM-encrypted DEK.

- [ ] **Step 5: Run tests & typecheck**

Run: `npx tsx --test tests/vault/crypto.test.ts && npm run typecheck`
Expected: PASS (3/3 tests) and 0 TS errors.

- [ ] **Step 6: Commit**

```bash
git add package.json tsconfig.json .gitignore src/types.ts src/vault/crypto.ts tests/vault/crypto.test.ts
git commit -m "feat(vault): scaffold project types and AES-256-GCM crypto primitives"
```

---

### Task 2: Immutable Append-Only Vault Store, Concurrent Merge Reducer & In-RAM Search

**Files:**
- Create: `src/vault/store.ts`, `src/core/search.ts`
- Test: `tests/vault/store.test.ts`

**Interfaces:**
- Consumes: `src/types.ts`, `src/vault/crypto.ts`
- Produces:
  - `src/vault/store.ts`:
    - `class VaultStore { constructor(vaultDir: string, key: Buffer); ensureInitialized(): Promise<VaultManifest>; put<T>(kind: RecordKind, id: string, data: T, opts?: { mergeFields?: boolean; tombstone?: boolean }): Promise<VaultEventEnvelope<T>>; get<T>(kind: RecordKind, id: string): Promise<VaultEventEnvelope<T> | null>; list<T>(kind: RecordKind, opts?: { includeDeleted?: boolean }): Promise<VaultEventEnvelope<T>[]>; getHistory<T>(kind: RecordKind, id: string): Promise<VaultEventEnvelope<T>[]>; putTranscriptChunk(platform: string, sessionId: string, chunk: TranscriptV1): Promise<string>; listTranscripts(): Promise<TranscriptV1[]>; compact(minRevisions?: number): Promise<{ compactedRecords: number; removedFiles: number }>; }`
  - `src/core/search.ts`:
    - `searchRecords<T>(records: VaultEventEnvelope<T>[], query: string, opts?: { limit?: number; sinceMs?: number }): VaultEventEnvelope<T>[]`

- [ ] **Step 1: Write the failing vault store & merge tests (`tests/vault/store.test.ts`)**

Test cases:
1. Auto-initializes `vault/manifest.json` and `vault/keycheck.enc` on empty dir; re-opening with wrong key throws `VaultKeyMismatchError`.
2. Writes immutable files under `vault/events/<kind>/<uuid>/<ts>-<rand8>.enc`; updating same UUID creates a second file without overwriting the first; scanning all raw bytes under `vault/` confirms ZERO occurrences of plaintext user strings (`"cardiologist"`, `"quarterly tax"`, `"Alice"`).
3. **Review Focus #2 (Concurrent two-branch merge):** Simulate two independent `VaultStore` instances writing concurrent revisions for the same `profile` UUID (device A updates `timezone`, device B updates `assistantName`) into the same directory; reading back yields BOTH fields merged cleanly; for non-field-merge records (`task`), higher `timestamp_ms` (lexicographic tie-break) wins deterministically.
4. **Review Focus #1 (Tampered event file):** Flipping 1 byte inside any `.enc` event file causes `list()`/`get()` to throw an integrity error (never silently skips).
5. Soft-delete (`tombstone: true`) hides record from default `list()`, preserves history in `getHistory()`, and `compact(2)` collapses superseded revisions while preserving reduced state.
6. In-RAM cache auto-invalidates when another process adds a new `.enc` file to `vault/events/`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/vault/store.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/vault/store.ts` and `src/core/search.ts`**

Write events atomically (`<file>.tmp.<pid>` → `fh.sync()` → `rename`). Bind AAD as `${id}|${kind}|${filename}|${SCHEMA_VER}`. Reduce revisions in lexicographic filename order (`<13-digit-zero-padded-ts>-<8-hex>.enc`); when `kind === "profile" || kind === "onboarding"`, shallow-merge defined object fields per key timestamp so concurrent phone/laptop updates never clobber sibling fields. Cache reduced records per `kind` with directory mtime + file-count invalidation.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/vault/store.test.ts && npm run typecheck`
Expected: PASS (all store, merge, zero-plaintext, tamper, compaction, and search tests).

- [ ] **Step 5: Commit**

```bash
git add src/vault/store.ts src/core/search.ts tests/vault/store.test.ts
git commit -m "feat(vault): add immutable append-only encrypted store and RAM search"
```

---

### Task 3: Key Resolution Chain, Headless RAM Unlock Agent & Opaque Git Sync

**Files:**
- Create: `src/vault/keychain.ts`, `src/vault/unlock-agent.ts`, `src/vault/git-sync.ts`
- Test: `tests/vault/keychain-unlock.test.ts`, `tests/vault/git-sync.test.ts`

**Interfaces:**
- Consumes: `src/vault/crypto.ts`
- Produces:
  - `src/vault/keychain.ts`:
    - `interface KeychainBackend { get(): Promise<string | null>; set(key: string): Promise<void>; delete(): Promise<void>; isAvailable(): Promise<boolean>; }`
    - `resolveMasterKey(opts?: { env?: NodeJS.ProcessEnv; socketPath?: string; keychain?: KeychainBackend }): Promise<{ key: Buffer; source: "env" | "unlock-agent" | "keychain" | "key-cmd" }>`
    - `createPlatformKeychain(): KeychainBackend` (macOS `security`, Windows PowerShell Credential Manager/DPAPI, Linux `secret-tool`)
  - `src/vault/unlock-agent.ts`:
    - `startUnlockAgent(masterKey: string, opts?: { socketPath?: string; ttlMs?: number }): Promise<{ socketPath: string; close(): Promise<void> }>`
    - `queryUnlockAgent(socketPath: string): Promise<string | null>`
  - `src/vault/git-sync.ts`:
    - `assertNoSecretLeaks(repoDir: string): Promise<void>` (blocks staged `.env` or `perry_v1_*` tokens)
    - `commitVaultChanges(repoDir: string, now?: Date): Promise<{ committed: boolean; message?: string; sha?: string }>`
    - `syncWorkspaceRepo(repoDir: string, opts?: { push?: boolean; pull?: boolean }): Promise<{ pulled: boolean; committed: boolean; pushed: boolean }>`

- [ ] **Step 1: Write the failing tests (`tests/vault/keychain-unlock.test.ts` & `tests/vault/git-sync.test.ts`)**

Test cases:
1. Key resolution priority order: `PERRY_VAULT_KEY` env > RAM unlock agent socket > mocked OS Keychain > `PERRY_AGENT_KEY_CMD`; throws clear actionable error when none is configured.
2. RAM unlock agent listens on a `0600` Unix domain socket, returns key to `queryUnlockAgent()`, expires automatically after short TTL (`150ms` in test), and writes ZERO key files to disk.
3. **Review Focus #3 (Secret leak & opaque commit messages):** In a real temp git repo, `commitVaultChanges()` commits `vault/events/.../*.enc` with message strictly matching `/^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/` (zero user text); staging a file containing `perry_v1_...` or `.env` causes `assertNoSecretLeaks()` to reject the commit before `git commit` runs.
4. `syncWorkspaceRepo()` cleanly pulls & pushes between two local clones sharing a bare origin repo after concurrent append-only writes with zero merge conflicts.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/vault/keychain-unlock.test.ts tests/vault/git-sync.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/vault/keychain.ts`, `src/vault/unlock-agent.ts`, and `src/vault/git-sync.ts`**

Use `node:net` Unix socket with `chmod(socketPath, 0o600)` and `setTimeout(...).unref()` for TTL expiry. For OS keychain adapters use `execFile` (never shell string interpolation!) so keys never pass via shell parsing (`security add-generic-password` via stdin/arg handling on macOS, `secret-tool` stdin on Linux, PowerShell stdin on Windows). In `git-sync.ts`, inspect `git diff --cached --name-only` and staged blobs before committing.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/vault/keychain-unlock.test.ts tests/vault/git-sync.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/vault/keychain.ts src/vault/unlock-agent.ts src/vault/git-sync.ts tests/vault/keychain-unlock.test.ts tests/vault/git-sync.test.ts
git commit -m "feat(vault): add keychain resolver, RAM unlock agent, and opaque git sync"
```

---

### Task 4: Core Engine (15 Domain Operations), Briefing & Defense-in-Depth Trust/Approvals

**Files:**
- Create: `src/core/trust.ts`, `src/core/briefing.ts`, `src/core/engine.ts`
- Test: `tests/core/trust.test.ts`, `tests/core/engine.test.ts`

**Interfaces:**
- Consumes: `src/vault/store.ts`, `src/vault/git-sync.ts`, `src/core/search.ts`
- Produces:
  - `src/core/trust.ts`:
    - `DEFAULT_TRUST_POLICIES: Record<TrustCategory, TrustMode>` (matches Spec §8.3 exactly: `read_only: "auto"`, `drafts_and_vault: "auto"`, `file_organize: "ask"`, `comms_send: "ask"`, `calendar_write: "ask"`, `file_delete: "ask"`, `web_submit: "ask"`, `payments: "deny"`)
    - `class TrustManager { check(category: TrustCategory): Promise<{ mode: TrustMode; allowed: boolean }>; listPolicies(): Promise<Record<TrustCategory, TrustMode>>; tighten(category: TrustCategory, mode: TrustMode): Promise<TrustMode>; setPolicyOutOfBand(category: TrustCategory, mode: TrustMode): Promise<TrustMode>; requestApproval(input: ApprovalRequestInput): Promise<ApprovalRecord>; recordOutcome(approvalId: string, outcome: "executed" | "declined" | "failed", note?: string): Promise<ApprovalRecord>; listPending(): Promise<ApprovalRecord[]>; auditLog(limit?: number): Promise<ApprovalRecord[]>; }`
  - `src/core/briefing.ts`:
    - `buildSessionBriefing(store: VaultStore, trust: TrustManager, now?: Date): Promise<SessionBriefing>`
  - `src/core/engine.ts`:
    - `class PerryEngine` with typed methods for all 15 cohesive operations (`sessionBriefing`, `profile`, `onboarding`, `memory`, `tasks`, `lifeTracker`, `research`, `filesIndex`, `commsSnapshot`, `trust`, `approvals`, `handoff`, `transcripts`, `notify`, `schedule`) plus optional `autoCommit` hook calling `commitVaultChanges`.

- [ ] **Step 1: Write the failing trust & engine tests (`tests/core/trust.test.ts`, `tests/core/engine.test.ts`)**

Test cases:
1. Default policies match Spec §8.3; `tighten("read_only", "ask")` and `tighten("comms_send", "deny")` succeed; calling `tighten("comms_send", "auto")` or `tighten("payments", "ask")` THROWS `TrustEscalationForbiddenError`; only `setPolicyOutOfBand()` may loosen.
2. Append-only approval lifecycle: `requestApproval()` writes `pending` event, `recordOutcome(id, "executed")` writes a NEW revision without deleting the `pending` history event, `listPending()` drops it, and `auditLog()` returns the full trail.
3. All 15 engine operations work end-to-end against a real `VaultStore`: onboarding turn recording (`status`, `record_turn`, `pause`, `complete` across 8 modules), tasks/follow-ups (`list`/`upsert`/`complete`/`snooze`), life tracker (`log`/`summary`/`upsert_goal`/`weekly_review`), research watchlist, files index, `comms_snapshot` freshness, handoff save/latest.
4. `buildSessionBriefing()`: caps highlights to mobile-first bounds (`<= 7` concise items), surfaces `missedMorningRitual: true` when current local time is past scheduled morning time and no `ritual_run` exists for today's date, and includes latest cross-AI handoff.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/core/trust.test.ts tests/core/engine.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/core/trust.ts`, `src/core/briefing.ts`, and `src/core/engine.ts`**

Keep every write operation atomic via `VaultStore.put()` and (when inside a git workspace with `autoCommit: true`) trigger `commitVaultChanges()` immediately on write (Spec §5.1 commit-on-write).

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/core/trust.test.ts tests/core/engine.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/trust.ts src/core/briefing.ts src/core/engine.ts tests/core/trust.test.ts tests/core/engine.test.ts
git commit -m "feat(core): implement 15 PerryEngine operations, briefing, and trust ledger"
```

---

### Task 5: Out-of-Band Passphrase Capture & Zero-Dep Stdio MCP Server

**Files:**
- Create: `src/security/out-of-band.ts`, `src/mcp/protocol.ts`, `src/mcp/tools.ts`
- Test: `tests/security/out-of-band.test.ts`, `tests/mcp/protocol.test.ts`

**Interfaces:**
- Consumes: `src/core/engine.ts`
- Produces:
  - `src/security/out-of-band.ts`:
    - `promptSecretOutOfBand(opts: { title: string; label: string; confirm?: boolean; preferWeb?: boolean; timeoutMs?: number; openBrowser?: (url: string) => void }): Promise<string>` (TTY masked stdin when interactive; ephemeral `http://127.0.0.1:<port>/?token=<64-hex>` single-use web prompt when non-TTY, validating `Host`, `Origin`, one-time token, auto-closing immediately after POST or timeout)
  - `src/mcp/tools.ts`:
    - `MCP_TOOL_DEFINITIONS: McpToolDefinition[]` (exact 15 tools matching Spec §6; ZERO password/key input properties in any schema)
    - `dispatchMcpTool(engine: PerryEngine, name: string, args: Record<string, unknown>): Promise<unknown>`
  - `src/mcp/protocol.ts`:
    - `class StdioMcpServer { constructor(engine: PerryEngine, io?: { input: Readable; output: Writable; error: Writable }); start(): void; handleMessage(rawLine: string): Promise<string | null>; }`

- [ ] **Step 1: Write the failing security & MCP protocol tests (`tests/security/out-of-band.test.ts`, `tests/mcp/protocol.test.ts`)**

Test cases:
1. Ephemeral `127.0.0.1` web prompt binds loopback only, rejects requests with wrong token (`403`), rejects cross-origin POST (`Origin: https://evil.example` → `403`), accepts valid token + loopback origin POST, resolves secret, and immediately shuts down server (second request fails/refuses).
2. `StdioMcpServer`: handles `initialize`, `notifications/initialized`, `ping`, `tools/list` (returns exactly 15 `perry_*` tools), and `tools/call` (`perry_tasks`, `perry_session_briefing`, `perry_trust` rejecting loosen); returns JSON-RPC error `-32601` for unknown method and `isError: true` for invalid tool args without crashing stdout framing.
3. Static schema audit test: asserts NONE of the 15 MCP tool schemas accept `password`, `passphrase`, `vault_key`, or `recovery_key`, and `perry_trust` schema enum never exposes `loosen`/`set_policy`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/security/out-of-band.test.ts tests/mcp/protocol.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/security/out-of-band.ts`, `src/mcp/tools.ts`, and `src/mcp/protocol.ts`**

All MCP diagnostics MUST write strictly to `stderr` (`io.error`), keeping `stdout` strictly valid newline-delimited JSON-RPC 2.0.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/security/out-of-band.test.ts tests/mcp/protocol.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/security/out-of-band.ts src/mcp/protocol.ts src/mcp/tools.ts tests/security/out-of-band.test.ts tests/mcp/protocol.test.ts
git commit -m "feat(mcp): add zero-dep stdio MCP server and out-of-band secret prompt"
```

---

### Task 6: Portability — 3-Platform Transcript Parsers, Scope Isolation & `.perry` Archive

**Files:**
- Create: `src/portability/parsers.ts`, `src/portability/transcripts.ts`, `src/portability/archive.ts`
- Test: `tests/portability/parsers.test.ts`, `tests/portability/archive.test.ts`

**Interfaces:**
- Consumes: `src/types.ts`, `src/vault/crypto.ts`, `src/vault/store.ts`
- Produces:
  - `src/portability/parsers.ts`:
    - `parseAntigravityTranscript(jsonl: string, sessionId: string, workspace?: string): TranscriptV1`
    - `parseClaudeTranscript(jsonl: string, sessionId: string, workspace?: string): TranscriptV1`
    - `parseCodexTranscript(jsonl: string, sessionId: string): TranscriptV1`
    - `isPerrySession(transcript: TranscriptV1, approvedPersonalDirs: string[]): boolean`
  - `src/portability/transcripts.ts`:
    - `syncHostTranscripts(store: VaultStore, opts: { roots?: HostTranscriptRoots; scope?: "perry-only" | "all"; approvedPersonalDirs?: string[]; sinceMs?: number; purgeSource?: boolean; confirmedPurge?: boolean }): Promise<{ synced: number; skippedWorkSessions: number; purged: number }>`
  - `src/portability/archive.ts`:
    - `exportEncryptedArchive(vaultDir: string, vaultKey: Buffer, exportPassphrase: string, outPath: string): Promise<{ recordCount: number; transcriptCount: number; bytes: number }>`
    - `importEncryptedArchive(archivePath: string, exportPassphrase: string, targetVaultDir: string, targetVaultKey: Buffer, opts?: { mode?: "restore" | "merge" }): Promise<{ importedRecords: number; importedTranscripts: number }>`

- [ ] **Step 1: Write the failing portability & archive tests (`tests/portability/parsers.test.ts`, `tests/portability/archive.test.ts`)**

Test cases:
1. Fixture JSONL inputs for Antigravity, Claude Code (`~/.claude/projects/<encoded>/<id>.jsonl`), and Codex (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`) all normalize cleanly into `TranscriptV1` with noisy binary/raw dumps stripped and concise `tool_summary` + `digest` generated.
2. **Review Focus #4 (Work repo protection):** Fixture containing one personal `my-perry` session, one session in `/tmp/work-client` that explicitly called `perry_tasks`, and one unrelated coding session in `/tmp/work-client` with zero Perry calls. Running `syncHostTranscripts({ scope: "perry-only", purgeSource: true, confirmedPurge: true })` archives & purges ONLY the first two and leaves the unrelated coding session 100% untouched on disk! Also verifies `purgeSource: true` WITHOUT `confirmedPurge: true` refuses to delete any files.
3. `PERRY1` archive format round-trip: exports vault (memory + tasks + transcripts) with transfer passphrase, verifies file starts with magic `PERRY1` and contains zero plaintext; imports into a fresh vault with a DIFFERENT `PERRY_VAULT_KEY`, verifies all records & transcripts match; re-importing with `mode: "merge"` is idempotent; wrong passphrase or flipped byte throws integrity error.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/portability/parsers.test.ts tests/portability/archive.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/portability/parsers.ts`, `src/portability/transcripts.ts`, and `src/portability/archive.ts`**

Archive binary format: `[6B "PERRY1"][1B version=1][4B headerLen uint32BE][JSON KDF header][GCM-encrypted gzipped JSON bundle]`. Re-encrypt every imported record under `targetVaultKey` using immutable event files so archive import works cleanly across machines with different master keys.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/portability/parsers.test.ts tests/portability/archive.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/portability/parsers.ts src/portability/transcripts.ts src/portability/archive.ts tests/portability/parsers.test.ts tests/portability/archive.test.ts
git commit -m "feat(portability): add 3-platform transcript sync and PERRY1 encrypted archives"
```

---

### Task 7: Proactive Contour 2 — Deduplicated Ritual Runner, OS Schedulers & Desktop Notifier

**Files:**
- Create: `src/proactive/notifier.ts`, `src/proactive/scheduler.ts`, `src/proactive/runner.ts`
- Test: `tests/proactive/runner.test.ts`, `tests/proactive/scheduler.test.ts`

**Interfaces:**
- Consumes: `src/vault/store.ts`, `src/core/briefing.ts`
- Produces:
  - `src/proactive/notifier.ts`:
    - `isWithinQuietHours(now: Date, quietStart: string, quietEnd: string): boolean`
    - `sendOsNotification(title: string, body: string, opts?: { schedule?: ScheduleConfig; now?: Date; transport?: (title: string, body: string) => Promise<void> }): Promise<{ sent: boolean; reason?: "quiet_hours" | "rate_limited" }>`
  - `src/proactive/scheduler.ts`:
    - `generateLaunchdPlist(ritual: RitualType, schedule: ScheduleConfig, perryBin: string): string`
    - `generateSystemdUnits(ritual: RitualType, schedule: ScheduleConfig, perryBin: string): { service: string; timer: string }`
    - `generateWindowsSchtasksArgs(ritual: RitualType, schedule: ScheduleConfig, perryBin: string): string[]`
    - `generateAntigravitySidecar(ritual: RitualType, schedule: ScheduleConfig, timezone: string): Record<string, unknown>` (valid `sidecar.json` schema with `CRON_TZ=<IANA>` and explicit read-only `access_grants`, never `mcp(*)`)
    - `applyLocalSchedules(store: VaultStore, opts: { platform: NodeJS.Platform; dryRun?: boolean; configRoot?: string }): Promise<{ applied: string[] }>`
  - `src/proactive/runner.ts`:
    - `runRitual(store: VaultStore, trust: TrustManager, ritual: RitualType, opts?: { now?: Date; activeEngine?: "claude" | "codex" | "deterministic"; approvedReadOnlyTools?: string[]; invokeHeadless?: HeadlessInvoker; notify?: NotifyFn }): Promise<{ status: "sent" | "skipped_duplicate" | "skipped_empty" | "fallback_sent"; summary?: string }>`

- [ ] **Step 1: Write the failing proactive tests (`tests/proactive/runner.test.ts`, `tests/proactive/scheduler.test.ts`)**

Test cases:
1. Deduplication ledger: running `runRitual(store, trust, "morning", { now })` twice on the same local date returns `"sent"` then `"skipped_duplicate"` (zero duplicate pushes, including when Antigravity sidecar already recorded today's `ritual_run`).
2. Quota/offline fallback: when `invokeHeadless` rejects with `"quota exceeded"`, `runRitual` does NOT fail silently — returns `"fallback_sent"` with deterministic briefing from `VaultStore` + 1-line engine switch hint.
3. Read-only headless allowlist: verifies `invokeHeadless` receives ONLY safe `perry_*` tools + explicitly approved read-only connector names, NEVER `mcp(*)` or write/send tools.
4. Quiet hours & silence rule: `reminders` ritual with zero due items returns `"skipped_empty"` (sends nothing); notifications inside `22:00–08:00` return `{ sent: false, reason: "quiet_hours" }`.
5. Scheduler generators produce valid macOS `launchd` XML plist, Linux `systemd` service/timer, Windows `schtasks` args, and valid Antigravity `sidecar.json` (`builtin: "schedule"`, `CRON_TZ=`, `"--"`, `restart_policy: "always"`, zero wildcard grants).

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/proactive/runner.test.ts tests/proactive/scheduler.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/proactive/notifier.ts`, `src/proactive/scheduler.ts`, and `src/proactive/runner.ts`**

Use `execFile` cleanly for OS notification bridges (`osascript` on macOS with escaped args, PowerShell toast on Windows, `notify-send` on Linux) and injectable transports for deterministic testing.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/proactive/runner.test.ts tests/proactive/scheduler.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/proactive/notifier.ts src/proactive/scheduler.ts src/proactive/runner.ts tests/proactive/runner.test.ts tests/proactive/scheduler.test.ts
git commit -m "feat(proactive): add deduplicated ritual runner, OS schedulers, and notifier"
```

---

### Task 8: Platform Adapters (Antigravity, Claude Code, Codex), Mechanical Guard Hooks & CLI

**Files:**
- Create: `src/adapters/detect.ts`, `src/adapters/antigravity.ts`, `src/adapters/claude.ts`, `src/adapters/codex.ts`, `src/adapters/hooks-runner.ts`, `src/adapters/installer.ts`
- Create: `src/cli/commands.ts`, `src/cli/index.ts`
- Test: `tests/adapters/platforms.test.ts`, `tests/adapters/hooks-runner.test.ts`

**Interfaces:**
- Consumes: `src/vault/*`, `src/core/*`, `src/mcp/*`, `src/portability/*`, `src/proactive/*`, `src/security/out-of-band.ts`
- Produces:
  - `src/adapters/detect.ts`: `detectInstalledPlatforms(homeDir?: string): Promise<{ antigravity: boolean; claude: boolean; codex: boolean; paths: PlatformPaths }>`
  - `src/adapters/{antigravity,claude,codex}.ts`: `install*(opts)` and `uninstall*(opts)` — strictly non-destructive, idempotent, reversible
  - `src/adapters/hooks-runner.ts`: `evaluateGuardHook(payload: HookInput, trust: TrustManager): Promise<{ decision: "allow" | "ask" | "deny"; reason?: string }>`
  - `src/adapters/installer.ts`: `runInit()`, `runDoctor()`, `runUpgrade()`, `runUninstall()`
  - `src/cli/index.ts`: executable `#!/usr/bin/env node` router supporting `mcp`, all 15 domain commands (`--json`), `init`, `sync`, `export`, `import`, `unlock`, `trust`, `doctor`, `run-ritual`, `schedule`, `transcripts`, `upgrade`, `uninstall`

- [ ] **Step 1: Write the failing adapter & hook tests (`tests/adapters/platforms.test.ts`, `tests/adapters/hooks-runner.test.ts`)**

Test cases:
1. **Review Focus #5 (Non-destructive & idempotent adapters):** Seed a temp fake home dir with pre-existing `~/.claude.json` (having another MCP server `"github"`), `~/.claude/CLAUDE.md` (custom user rules), `~/.codex/config.toml` (comments + existing `[mcp_servers.existing]`), and `~/.gemini/config/`. Run all 3 installers TWICE → verify:
   - Existing `"github"` / `[mcp_servers.existing]` / custom rules are preserved 100% verbatim.
   - `<!-- PERRY-AGENT:START --> ... <!-- PERRY-AGENT:END -->` appears exactly ONCE (not duplicated).
   - Antigravity plugin (`~/.gemini/config/plugins/perry-agent/`) has valid `plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`, `skills/perry-*/SKILL.md`, and disabled `sidecar.json` templates (never writes `user_config.json` to auto-enable sidecars!).
   - Running all 3 uninstallers removes ONLY `perry-agent` entries & fenced blocks while restoring user configs intact!
2. `hooks-runner.ts`: Given a Claude `PreToolUse` or Antigravity hook payload invoking `mcp__gmail__send_email` when `comms_send` is `"ask"` or `"deny"`, returns `{ decision: "ask" }` / `{ decision: "deny" }`; when invoking `mcp__gmail__list_messages` (`read_only: "auto"`), returns `{ decision: "allow" }`; `PostToolUse` appends `recordOutcome` to `perry_approvals`.
3. `perry doctor --json` reports vault status, keychain/env status, detected platforms, and schedule readiness cleanly.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/adapters/platforms.test.ts tests/adapters/hooks-runner.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/adapters/*.ts` and `src/cli/*.ts`**

For `~/.codex/config.toml`, use a clean line-aware section updater targeting only `[mcp_servers.perry_agent]` (preserving comments, unrelated tables, and formatting). Ensure `perry trust set --interactive` uses `promptSecretOutOfBand` / interactive TTY confirmation and refuses non-interactive agent invocation (`!process.stdin.isTTY && !opts.outOfBandConfirmed`).

- [ ] **Step 4: Run tests & build**

Run: `npx tsx --test tests/adapters/platforms.test.ts tests/adapters/hooks-runner.test.ts && npm run build`
Expected: PASS and clean `dist/` compilation.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/ src/cli/ tests/adapters/
git commit -m "feat(adapters,cli): add non-destructive 3-platform adapters, guard hooks, and CLI"
```

---

### Task 9: Portable Core Rules (`PERRY_CORE.md`), 8 Modular Skills & Offline Keygen Page

**Files:**
- Create: `assets/rules/PERRY_CORE.md`
- Create: `assets/skills/perry-onboarding/SKILL.md`, `assets/skills/perry-briefing/SKILL.md`, `assets/skills/perry-tasks-followups/SKILL.md`, `assets/skills/perry-comms-calendar/SKILL.md`, `assets/skills/perry-life-goals/SKILL.md`, `assets/skills/perry-research-web/SKILL.md`, `assets/skills/perry-files-docs/SKILL.md`, `assets/skills/perry-migrate/SKILL.md`
- Create: `assets/keygen/index.html`
- Test: `tests/assets/assets.test.ts`

**Interfaces:**
- Consumes: 15 MCP/CLI tool names from Task 5 & Task 8
- Produces: Canonical rules, 8 cross-platform `SKILL.md` bundles (`agentskills.io` / Antigravity / Claude Code / Codex compatible), and static offline Web Crypto keygen page.

- [ ] **Step 1: Write the failing asset validation tests (`tests/assets/assets.test.ts`)**

Test assertions:
1. `assets/rules/PERRY_CORE.md` exists, UTF-8 byte length is `< 4000` bytes, explicitly encodes: smart activation (only active in `my-perry`/approved personal workspaces), mobile-first formatting (no wide tables, max 5–7 bullets), dual MCP/CLI fallback (`perry_*` or `node .perry/bin/perry.mjs`), strict no-passphrase-in-chat rule, and trust check before external mutations.
2. All 8 skill folders under `assets/skills/` contain valid YAML frontmatter with `name` matching folder name and non-empty `description`; `perry-onboarding/SKILL.md` opens with *"Кратко расскажи о себе"* / *"Tell me briefly about yourself"*, covers all 8 adaptive modules, uses platform-native interactive UX (`ask_question` / `AskUserQuestion` / numbered picks), and explicitly supports pause/resume across platforms.
3. `assets/keygen/index.html` contains ZERO external HTTP(S) script/stylesheet/font URLs (`http://` / `https://` in `<script>`/`<link>`), uses `crypto.getRandomValues`, and generates keys matching `/^perry_v1_[A-Za-z0-9_-]{43}$/` (extract & evaluate generator function in test).

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/assets/assets.test.ts`
Expected: FAIL with ENOENT.

- [ ] **Step 3: Author `PERRY_CORE.md`, all 8 `SKILL.md` files, and `assets/keygen/index.html`**

Keep every `SKILL.md` focused, human, warm-yet-crisp (zero corporate fluff), referencing the exact 15 tool names from Task 5. Make `assets/keygen/index.html` clean, mobile-responsive, bilingual (EN/RU toggle), with 1-tap Copy button and clear instruction to save in password manager & paste into cloud project `PERRY_VAULT_KEY` secret.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/assets/assets.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add assets/ tests/assets/assets.test.ts
git commit -m "feat(assets): add PERRY_CORE rule, 8 portable skills, and offline keygen page"
```

---

### Task 10: Workspace Template (`template/`), Zero-Dep `.perry/bin/perry.mjs` Bundle & Vault-Only Auto-Merge

**Files:**
- Create: `scripts/build-workspace-bundle.mjs`
- Create: `template/.gitignore`, `template/AGENTS.md`, `template/CLAUDE.md`, `template/.mcp.json`, `template/.perry/version.json`, `template/vault/.gitkeep`, `template/.github/workflows/perry-automerge.yml`
- Generated & synced by script: `template/.perry/bin/perry.mjs`, `template/.agents/**`, `template/.claude/skills/**`, `template/.codex/skills/**`
- Test: `tests/template/bundle-and-workflow.test.ts`

**Interfaces:**
- Consumes: `src/cli/index.ts`, `assets/**`
- Produces: Self-contained `template/` ready to publish as `perry-agent-workspace-template` with zero-dependency `.perry/bin/perry.mjs` and path-restricted auto-merge CI workflow.

- [ ] **Step 1: Write the failing bundle & workflow tests (`tests/template/bundle-and-workflow.test.ts`)**

Test cases:
1. Copy `template/.perry/bin/perry.mjs` into an isolated temp directory with **ZERO `node_modules`** and run `node perry.mjs briefing --json` with a valid `PERRY_VAULT_KEY` env var → exits `0`, auto-initializes `vault/manifest.json` + `vault/keycheck.enc`, returns valid JSON briefing in `< 500ms` (cold spawn).
2. Copy `template/` and verify `.agents/skills/`, `.claude/skills/`, `.codex/skills/` all contain identical 8 `SKILL.md` files synced from `assets/skills/`.
3. Verify `.github/workflows/perry-automerge.yml` checks changed files and ONLY permits auto-merge when EVERY changed file is an added `vault/events/**/*.enc`, `vault/transcripts/**/*.enc`, or initial `vault/manifest.json`/`vault/keycheck.enc` — rejecting any PR touching `.github/`, `.perry/`, `AGENTS.md`, `CLAUDE.md`, or `.agents/`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/template/bundle-and-workflow.test.ts`
Expected: FAIL with ENOENT.

- [ ] **Step 3: Implement `scripts/build-workspace-bundle.mjs` and scaffold `template/`**

Use `esbuild` (`bundle: true`, `platform: "node"`, `format: "esm"`, `target: "node22"`, `packages: "bundle"`, `outfile: "template/.perry/bin/perry.mjs"`) plus asset sync copying `PERRY_CORE.md` and the 8 skills into `template/{AGENTS.md,CLAUDE.md,.agents,.claude,.codex}`. Wire `npm run bundle:workspace` in `package.json`. Run `npm run bundle:workspace`.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/template/bundle-and-workflow.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/build-workspace-bundle.mjs template/ tests/template/bundle-and-workflow.test.ts
git commit -m "feat(template): build zero-dep workspace bundle and vault-only automerge workflow"
```

---

### Task 11: Bilingual Open-Source Documentation (`EN` + `RU`) & Full E2E Lifecycle Suite

**Files:**
- Create: `README.md`, `README.ru.md`
- Create: `docs/MODELS.md`, `docs/ru/MODELS.md`, `docs/CONNECTORS.md`, `docs/ru/CONNECTORS.md`, `docs/PRIVACY.md`, `docs/ru/PRIVACY.md`
- Create: `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`
- Test: `tests/e2e/full-lifecycle.test.ts`

**Interfaces:**
- Consumes: All modules (`dist/cli/index.js`, `template/.perry/bin/perry.mjs`, `assets/**`)
- Produces: Release-ready bilingual GitHub repository + verified end-to-end test suite.

- [ ] **Step 1: Write the failing full E2E lifecycle test (`tests/e2e/full-lifecycle.test.ts`)**

End-to-end test running the compiled CLI + vendored bundle across the full user journey:
1. Init personal workspace `my-perry` (cloned from bare origin) + wire mocked Antigravity, Claude Code, and Codex home dirs via `perry init`.
2. Start onboarding (`perry onboarding record-turn`), pause in Claude, resume in Antigravity over MCP stdio, verify zero split-brain.
3. Simulate concurrent branch edits from phone (`branch-phone`) and laptop (`branch-laptop`) on the same profile & task UUID, merge both into `main` via real `git merge` → verify ZERO git conflicts and intact merged state.
4. Sync host transcripts (verifying work repo untouched under `perry-only`), export encrypted `.perry` archive with transfer passphrase, verify zero plaintext in archive, import into a brand-new workspace with a new `PERRY_VAULT_KEY`, verify full continuity.
5. Run `perry uninstall` → verify pre-existing user configs remain untouched and Perry artifacts are cleanly removed.
6. Verify all EN and RU docs exist and cross-link cleanly (`README.md` ↔ `README.ru.md`, `docs/*.md` ↔ `docs/ru/*.md`).

- [ ] **Step 2: Author bilingual documentation (`README`, `MODELS`, `CONNECTORS`, `PRIVACY`) & OSS files (`LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`)**

Ensure:
- `README.md` and `README.ru.md` prominently present all 3 frictionless install paths (1-click GitHub Template for Phone/Cloud + offline keygen link, 1-phrase copy-paste chat prompt, `npx perry-agent init` / Homebrew / WinGet) with zero Gatekeeper/SmartScreen friction.
- `docs/MODELS.md` and `docs/ru/MODELS.md` include the dated (Dec 2026) role × platform matrix (Antigravity Gemini 4 Neon/Hydrogen/Helium/Orchestrator, Claude Opus/Sonnet/Haiku 5.5–5.6, Codex GPT-6.3 Astra / 6.2 Sol / 6 Luna / 6.1 Terra), the 2-minute subscription-switching playbook, and the weak-model warning.
- `docs/CONNECTORS.md` and `docs/ru/CONNECTORS.md` give non-technical step-by-step instructions for connecting Google, Apple, and Outlook via official Antigravity/Claude/Codex connectors (zero OAuth console steps).
- `docs/PRIVACY.md` and `docs/ru/PRIVACY.md` document exact encryption (`AES-256-GCM`, `scrypt`, AAD), the honest cloud VM RAM key boundary, defense-in-depth trust model, and host native transcript purge workflow.

- [ ] **Step 3: Run full verification suite**

Run: `npm run typecheck && npm run build && npm run bundle:workspace && npm test`
Expected: 100% PASS across unit, integration, asset, template-bundle, and E2E lifecycle tests; 0 TypeScript errors.

- [ ] **Step 4: Commit**

```bash
git add README.md README.ru.md docs/MODELS.md docs/CONNECTORS.md docs/PRIVACY.md docs/ru/ CONTRIBUTING.md SECURITY.md LICENSE tests/e2e/full-lifecycle.test.ts
git commit -m "docs,test: add bilingual EN/RU guides and full E2E lifecycle verification"
```
