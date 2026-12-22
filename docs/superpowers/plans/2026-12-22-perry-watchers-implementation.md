# perry-watchers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add universal encrypted watchers (`perry_watchers` / `perry watchers`) across Antigravity, Claude, and Codex supporting both `notify_only` (default) and explicitly approved scoped `auto_act` with Silence-on-Git, union-merged state, `--watcher-mode` isolation, and short-lived local `auto_act` grants.

**Architecture:** Watcher definitions (`watcher`) and frequently updated runtime state (`watcher_state`) live as separate `schema_ver: 1` append-only AES-256-GCM records in `vault/`. `VaultStore.reduceRevisions` performs deterministic union-merge for `watcher_state` (including across `compact()`), `WatcherManager` enforces Silence-on-Git and calls `TrustManager.recordDirectOutcome` for immutable audit entries, `watcher-grants.ts` issues single-use 120s grants consumed by `hooks-runner.ts` on global `"ask"` (never overriding `"deny"` or `"payments"`), and `StdioMcpServer` adds `--watcher-mode` so background automations cannot edit watcher rules or vault memory.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "Storage Layer"
        VS["VaultStore (union reduceRevisions for watcher_state)"]
        TM["TrustManager (recordDirectOutcome)"]
        WG["watcher-grants.ts (0700 dir, 120s single-use)"]
    end

    subgraph "Core & Security"
        WM["WatcherManager (src/core/watchers.ts)"]
        ENG["PerryEngine (afterWrite -> boolean, watchers)"]
        BR["buildSessionBriefing (deferred_watcher_alerts)"]
    end

    subgraph "Interfaces & Adapters"
        MCP["StdioMcpServer (--read-only / --watcher-mode)"]
        HOOK["hooks-runner.ts (consumeMatchingWatcherGrant)"]
        CLI["CLI (perry watchers ..., --watcher-mode)"]
        PRO["runner.ts (reminders flush) + scheduler.ts (watchers sidecar)"]
        AM["perry-automerge.yml (EVENT_RE + watcher/watcher_state)"]
    end

    WM --> VS
    WM --> TM
    WM --> WG
    ENG --> WM
    BR --> VS
    MCP --> ENG
    HOOK --> WG
    CLI --> ENG
    PRO --> WM
    AM --> VS
```

**Tech Stack:** TypeScript 5.x (strict ESM, `NodeNext`), Node.js `>= 22.0.0` (built-ins only at runtime: `node:crypto`, `node:fs/promises`, `node:os`, `node:path`), `esbuild` (devDependency for `template/.perry/bin/perry.mjs`), `tsx` (devDependency), `node:test`.

**Spec:** [2026-12-22-perry-watchers-design.md](../specs/2026-12-22-perry-watchers-design.md)

## Global Constraints

- **Zero runtime deps & offline bundle:** Runtime code (`src/**`) imports only `node:*` and relative modules; `template/.perry/bin/perry.mjs` rebuilds cleanly with `0` non-`node:` imports.
- **Backward compatibility:** `schema_ver` remains `1` for all existing `my-perry` vaults and `.perry` archives.
- **Zero plaintext at rest:** Only AES-256-GCM `.enc` files under UUIDs; `seen_hashes` and `acked_deferred_hashes` store lowercase hex SHA-256 digests (`^[0-9a-f]{64}$`) computed from `sha256("${source_kind}|${item_key.trim()}")` — never raw event titles or email text.
- **Hard limits (verbatim from spec):** `interval_minutes` integer `5..1440` (default `15`), `seen_hashes <= 500` (FIFO), `acked_deferred_hashes <= 500` (FIFO), `deferred_alerts <= 50` (newest kept), `max_actions_per_hour` integer `1..20` (default `5`), `recent_action_timestamps_ms` and `recent_notification_timestamps_ms` 24h rolling window, `last_error` max `300` chars with `perry_v1_*` redaction, local `auto_act` grant TTL `120_000` ms in per-user `0o700` dir.
- **Security invariants:** `payments` permanently banned in `auto_act` across types, engine, grants, MCP, CLI, and hooks; global `trust === "deny"` acts as instant kill-switch even against `auto_act` and local grants; wildcards (`*`) forbidden in `allowed_tools`; `SAFE_READ_ONLY_PERRY_TOOLS` unchanged for existing ritual sidecars; `PERRY_CORE.md` fenced with markers strictly `< 4000` UTF-8 bytes; Silence-on-Git writes `0` `.enc` files and calls `0` `afterWrite()` on unchanged `ok_silent`.
- **No cloud CLI-only `auto_act` activation:** Enabling or widening `auto_act` is forbidden via non-interactive CLI; allowed only via interactive MCP chat (`confirmed_auto_act: true`) or local CLI TTY (`perry watchers set-mode <id> auto_act --interactive`).
- **Bilingual docs:** User-facing updates ship in both English and Russian (`README.md`/`README.ru.md`, `docs/CONNECTORS.md`/`docs/ru/CONNECTORS.md`, `template/README.md`).

## Review Focus

1. **Prompt injection in `--watcher-mode` attempting writes outside `watcher_state` or enabling `auto_act` for `payments`:** rejected fail-closed with `isError: true` before calling `engine` (Tasks 2 & 3).
2. **Local `auto_act` grant double-use, expiry (`> 120s`), tool mismatch, `payments`, or global `"deny"` kill-switch:** grant is consumed atomically on first match only; expired/mismatched/denied calls fail closed to `"ask"` or `"deny"` (Tasks 2 & 3).
3. **Parallel cloud + laptop `watcher_state` merge + `compact()`:** union of `seen_hashes`, `acked_deferred_hashes`, `recent_action_timestamps_ms`, `recent_notification_timestamps_ms`, and `deferred_alerts` preserves both branches' items and never resurrects acked alerts (Tasks 1 & 7).
4. **Silence-on-Git:** repeated `ok_silent` with no new keys/alerts/actions/notifications writes `0` `.enc` files and returns `{ written: false, committed: false }`, whereas `error -> ok_silent` or a new `deferred_alert` writes `1` file (Tasks 2 & 7).
5. **Partial `upsert` on an existing `auto_act` watcher:** omitting `action_mode` preserves `auto_act`; editing `condition`/`source_kind`/`category`/`instruction`/`target_scope`/`allowed_tools` or raising `max_actions_per_hour` rejects without fresh `confirmed_auto_act: true`; editing `title`/`interval_minutes`/`active_hours`/`urgency`/`suggested_action`/`notify_on_action` or lowering `max_actions_per_hour` preserves existing approval (Task 2).

---

### Task 1: Domain Types, `VaultStore` `watcher_state` Union Reducer & `TrustManager.recordDirectOutcome`

**Files:**
- Modify: `src/types.ts`
- Modify: `src/vault/store.ts`
- Modify: `src/core/trust.ts`
- Test: `tests/vault/store.test.ts`
- Test: `tests/core/trust.test.ts`

**Interfaces:**
- Consumes: existing `RECORD_KINDS`, `TrustCategory`, `VaultStore.put`/`compact`, `TrustManager` in `src/core/trust.ts`.
- Produces:
  - `RECORD_KINDS` includes `"watcher"`, `"watcher_state"`.
  - Types in `src/types.ts`:
    - `WatcherSourceKind = "calendar" | "email" | "web" | "github" | "tasks" | "custom"`
    - `WatcherTriggerMode = "auto" | "event" | "schedule"`
    - `WatcherUrgency = "normal" | "urgent"`
    - `WatcherActionMode = "notify_only" | "auto_act"`
    - `WatcherStatus = "ok_silent" | "notified" | "auto_acted" | "deferred_quiet" | "rate_limited" | "error"`
    - `WatcherAutoAction`: `{ category: Exclude<TrustCategory, "payments">; instruction: string; target_scope: string; allowed_tools?: string[]; max_actions_per_hour: number; notify_on_action: boolean; approved_at: string; approved_via: "interactive_chat" | "cli_tty" }`
    - `WatcherData`: `{ title: string; enabled: boolean; source_kind: WatcherSourceKind; condition: string; trigger_mode: WatcherTriggerMode; interval_minutes: number; active_hours?: { start: string; end: string }; urgency: WatcherUrgency; action_mode: WatcherActionMode; suggested_action?: string; auto_action?: WatcherAutoAction; created_at: string; updated_at: string }`
    - `DeferredWatcherAlert`: `{ item_hash: string; title: string; summary: string; detected_at: string; suggested_action?: string; urgency?: WatcherUrgency }`
    - `WatcherStateData`: `{ watcher_id: string; last_checked_at?: string; last_status: WatcherStatus; seen_hashes: string[]; acked_deferred_hashes: string[]; deferred_alerts: DeferredWatcherAlert[]; recent_action_timestamps_ms: number[]; recent_notification_timestamps_ms: number[]; last_error?: string }`
    - `WatcherWithState`: `{ id: string; watcher: WatcherData; state: WatcherStateData }`
    - `DeferredBriefingAlert`: `{ watcher_id: string; watcher_title: string; item_hash: string; title: string; summary: string; detected_at: string; suggested_action?: string; urgency?: WatcherUrgency }`
    - `SessionBriefing`: add optional `active_watchers_count?: number; deferred_watcher_alerts?: DeferredBriefingAlert[];`
  - `DirectOutcomeInput` & `TrustManager.recordDirectOutcome(input: DirectOutcomeInput): Promise<ApprovalRecord>` in `src/core/trust.ts`: `{ category: TrustCategory; action: string; status: "executed" | "failed"; target?: string; preview: string; impact?: string; note?: string; platform?: TranscriptPlatform | string; executed_at?: string }`.

- [ ] **Step 1: Write failing tests in `tests/vault/store.test.ts` and `tests/core/trust.test.ts`**
  - `tests/vault/store.test.ts`: test `"merges concurrent watcher_state revisions by union and preserves acked_deferred_hashes across compact"` — write two concurrent `watcher_state` revisions under the same UUID with distinct `seen_hashes`, distinct `recent_action_timestamps_ms`/`recent_notification_timestamps_ms` (including one >24h old to verify pruning), overlapping `deferred_alerts` (newer `detected_at` wins), and a third revision acknowledging one alert in `acked_deferred_hashes` plus an older revision re-adding that alert; assert `get()` and `compact()` both keep the union of `seen_hashes`, prune >24h timestamps, exclude the acked alert, cap `seen_hashes` and `acked_deferred_hashes` at `500` (oldest dropped FIFO) and `deferred_alerts` at `50` (newest kept), and keep LWW `last_checked_at`/`last_status`/`last_error`. Also verify `tombstone` + `merge_fields: false` resets `watcher_state` cleanly.
  - `tests/core/trust.test.ts`: test `"recordDirectOutcome appends a single executed or failed approval record without pending"` — call `recordDirectOutcome` for `"executed"` and `"failed"`, verify `auditLog()` returns 1 revision per call with `status`, `outcome_note`, `resolved_at`, `requested_at`, and `listPending()` remains `[]`. Verify empty `action`/`preview` or invalid `category` throws.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `node --import tsx --test tests/vault/store.test.ts tests/core/trust.test.ts`
  - Expected: FAIL (`"watcher_state"` not valid `RecordKind`, `recordDirectOutcome` missing).

- [ ] **Step 3: Implement types, union reducer, and `recordDirectOutcome`**
  - Update `src/types.ts` with exact types listed in Interfaces.
  - Update `src/vault/store.ts` `reduceRevisions`: handle `kind === "watcher_state"` inside `active` (after tombstone / `reset_after_ms` / `merge_fields: false` barriers so delete resets still work!) via a dedicated `reduceWatcherStateRevisions(active)` helper:
    - Reference window: `nowRefMs = maxTs` (largest `timestamp_ms` in `active`); `DAY_MS = 24 * 60 * 60 * 1000`.
    - `seen_hashes` & `acked_deferred_hashes`: iterate oldest → newest, deduplicate preserving latest position (so recently re-seen hashes stay at tail), slice last `500`.
    - `recent_action_timestamps_ms` & `recent_notification_timestamps_ms`: deduplicate finite numbers where `maxTs - ts <= DAY_MS`, sort ascending.
    - `deferred_alerts`: map by `item_hash` keeping newest `detected_at` (tie-break by revision order), drop any hash present in merged `acked_deferred_hashes`, sort ascending by `detected_at`, slice last `50`.
    - `last_checked_at`, `last_status`, `last_error`, `watcher_id`: taken from `latest.envelope.data`.
    - Keep `envelope.id`, `kind`, `timestamp_ms: maxTs`, `schema_ver: SCHEMA_VER`, and `reset_after_ms` if defined.
  - Update `src/core/trust.ts`: add `recordDirectOutcome(input: DirectOutcomeInput): Promise<ApprovalRecord>` writing 1 `approval` revision with `approval_id: randomUUID()`, `status`, `requested_at: executedAt`, `resolved_at: executedAt`, and `outcome_note: input.note`.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `node --import tsx --test tests/vault/store.test.ts tests/core/trust.test.ts`
  - Expected: PASS (all existing + new tests green).

- [ ] **Step 5: Commit**
  ```bash
  git add src/types.ts src/vault/store.ts src/core/trust.ts tests/vault/store.test.ts tests/core/trust.test.ts
  git commit -m "feat(watchers): add domain types, watcher_state union reducer, and direct audit helper"
  ```

---

### Task 2: Local `auto_act` Grant Store, `WatcherManager` Core & `PerryEngine`/`SessionBriefing` Wiring

**Files:**
- Create: `src/security/watcher-grants.ts`
- Create: `src/core/watchers.ts`
- Modify: `src/core/engine.ts`
- Modify: `src/core/briefing.ts`
- Test: `tests/core/watchers.test.ts`
- Test: `tests/core/engine.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `VaultStore`, `TrustManager.check` / `recordDirectOutcome`, `DEFAULT_SCHEDULE_CONFIG` / `getLocalDateAndTime` (`src/core/briefing.ts`), `isWithinQuietHours` (`src/proactive/notifier.ts`).
- Produces:
  - `src/security/watcher-grants.ts`:
    - `WATCHER_GRANT_TTL_MS = 120_000`
    - `export interface WatcherGrantRecord { grant_id: string; watcher_id: string; category: Exclude<TrustCategory, "payments">; allowed_tools?: string[]; issued_at_ms: number; expires_at_ms: number }`
    - `export function resolveWatcherGrantsDir(env?: NodeJS.ProcessEnv): string` (per-user `0o700` dir matching `runner.ts` lock dir convention: `LOCALAPPDATA/perry-agent/grants` on win32, else `XDG_RUNTIME_DIR/perry-agent/grants` or `os.tmpdir()/perry-agent-${uid}/grants` with POSIX `lstat` `isDirectory()`, `uid === getuid()`, `(mode & 0o077) === 0`)
    - `export async function issueWatcherGrant(input: { watcherId: string; category: Exclude<TrustCategory, "payments">; allowedTools?: string[]; nowMs?: number; ttlMs?: number; grantsDir?: string }): Promise<WatcherGrantRecord>` (writes via `"wx"` mode `0o600`, rejects `payments` and wildcard `*`)
    - `export async function consumeMatchingWatcherGrant(category: TrustCategory, toolName: string, opts?: { nowMs?: number; grantsDir?: string }): Promise<WatcherGrantRecord | null>` (prunes expired files, matches `category` and exact `allowed_tools` when non-empty, consumes atomically via `rename` to `.claimed` + `unlink` before returning; returns `null` for `payments` or any mismatch/race)
  - `src/core/watchers.ts`:
    - `export function hashWatcherItemKey(sourceKind: WatcherSourceKind, itemKey: string): string` (`sha256("${sourceKind}|${itemKey.trim()}").hex`)
    - Input interfaces: `WatcherUpsertInput`, `WatcherSetModeInput`, `WatcherDueInput`, `WatcherRecordCheckInput`, `WatcherRecordCheckResult`, `WatcherCanAutoActResult`, `WatcherRenderSetupResult`, `WatcherFlushInput`, `WatcherFlushResult`
    - `export class WatcherManager`:
      - `constructor(store: VaultStore, trust: TrustManager, opts?: { grantsDir?: string })`
      - `list(opts?: { enabled_only?: boolean; source_kind?: WatcherSourceKind }): Promise<WatcherWithState[]>`
      - `get(id: string): Promise<WatcherWithState>` (throws if missing or non-UUID)
      - `upsert(input: WatcherUpsertInput, opts?: { allowAutoAct?: boolean; approvedVia?: "interactive_chat" | "cli_tty"; now?: Date }): Promise<{ watcher: WatcherData; state: WatcherStateData; id: string }>`
      - `setMode(input: WatcherSetModeInput, opts?: { allowAutoAct?: boolean; approvedVia?: "interactive_chat" | "cli_tty"; now?: Date }): Promise<{ watcher: WatcherData; id: string }>`
      - `pause(id: string, now?: Date): Promise<WatcherData>`
      - `resume(id: string, now?: Date): Promise<WatcherData>`
      - `delete(id: string): Promise<{ deleted: true; id: string }>`
      - `due(opts?: WatcherDueInput): Promise<{ due: WatcherWithState[]; deferred_ready: DeferredBriefingAlert[]; in_quiet_hours: boolean; local_date: string }>`
      - `canAutoAct(id: string, now?: Date): Promise<WatcherCanAutoActResult>`
      - `recordCheck(input: WatcherRecordCheckInput): Promise<WatcherRecordCheckResult>`
      - `ackDeferred(id: string, itemHashes?: string[]): Promise<{ remaining: number; written: boolean }>`
      - `renderSetup(platform: TranscriptPlatform, watcherId?: string, opts?: { workspaceDir?: string }): Promise<WatcherRenderSetupResult>`
      - `listDeferredReady(now?: Date): Promise<{ alerts: DeferredBriefingAlert[]; in_quiet_hours: boolean; timezone: string }>`
  - `PerryEngine` (`src/core/engine.ts`):
    - `private async afterWrite(): Promise<boolean>` (returns `true` only when `this.autoCommit && this.repoDir` and commit actually ran)
    - `readonly watchers`: exposes `list`, `get`, `upsert`, `set_mode`, `pause`, `resume`, `delete`, `due`, `can_auto_act`, `record_check`, `ack_deferred`, `render_setup` (all forwarding to `WatcherManager` and calling `afterWrite()` only when `written === true`).
  - `buildSessionBriefing` (`src/core/briefing.ts`): populates `active_watchers_count` and `deferred_watcher_alerts`, adding at most 1 compact bullet when `deferred_watcher_alerts.length > 0` while keeping total `bullets.length <= MAX_BRIEFING_BULLETS` (`7`).

- [ ] **Step 1: Write failing tests in `tests/core/watchers.test.ts` and `tests/core/engine.test.ts`**
  - Grant store: issue + consume once (2nd consume returns `null`), expired grant returns `null`, `payments` rejected, wildcard `*` rejected, tool mismatch leaves grant unconsumed, concurrent double-consume awards grant to exactly 1 caller.
  - `WatcherManager`:
    - `upsert` validates UUID `id`, `interval_minutes` `5..1440`, `max_actions_per_hour` `1..20`, `payments` banned in `auto_act`, wildcard `*` banned in `allowed_tools`, `seed_seen_keys` hashes via SHA-256 (raw key string never appears in `.enc` bytes).
    - Partial `upsert` on existing `auto_act` watcher: omitting `action_mode` preserves `auto_act`; editing `title`/`interval_minutes`/`active_hours`/`urgency`/`suggested_action`/`notify_on_action` or lowering `max_actions_per_hour` succeeds without `confirmed_auto_act`; editing `condition`/`source_kind`/`category`/`instruction`/`target_scope`/`allowed_tools` or raising `max_actions_per_hour` throws unless `confirmed_auto_act: true` and `allowAutoAct !== false`.
    - `due()` with `platform`: skips `trigger_mode: "auto"` `email`/`github` on `"codex"` and `github` on `"claude"` (keeps all on `"antigravity"` or when `include_event_covered: true`); keeps `auto_act` due during `quiet_hours`; respects `active_hours` for `notify_only`.
    - `canAutoAct`: blocks paused, `notify_only`, global `trust === "deny"`, and `recent_action_timestamps_ms` at `max_actions_per_hour`; when allowed, writes single-use grant with `grant_expires_at` = `+120_000ms`.
    - `recordCheck` Silence-on-Git: repeated `ok_silent` with no delta returns `{ written: false, committed: false }` and creates zero new `.enc` files; `error -> ok_silent` returns `written: true`; `executed_actions[]` logs direct audit entry via `TrustManager.recordDirectOutcome` even if watcher was concurrently paused/downgraded (returning non-empty `audit_warnings`).
    - `delete` tombstones both `watcher` and `watcher_state` with `mergeFields: false`.
    - `renderSetup` covers `"antigravity"` (returns `sidecar` with `CRON_TZ`, `display_name`, `workspace_uris`, narrow `access_grants`), `"claude"` (GitHub event trigger + routine cron), and `"codex"` (event-triggered vs scheduled split + native email-notification tip without Google Apps Script).
  - `tests/core/engine.test.ts`: verify `autoCommit` returns `committed: false` on silent `record_check` (0 git commits) and `committed: true` when a new `deferred_alert` is written; verify `sessionBriefing()` surfaces `active_watchers_count` and `deferred_watcher_alerts` within `<= 7` bullets.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `node --import tsx --test tests/core/watchers.test.ts tests/core/engine.test.ts`
  - Expected: FAIL (`src/security/watcher-grants.ts` and `src/core/watchers.ts` missing).

- [ ] **Step 3: Implement `watcher-grants.ts`, `watchers.ts`, and wire `engine.ts` + `briefing.ts`**
  - Keep `src/security/watcher-grants.ts` reusing the exact POSIX `lstat` directory safety pattern from `src/proactive/runner.ts` (avoid wildcards, never store secrets, always validate `isSafeSegment`).
  - Redact `perry_v1_[A-Za-z0-9_-]+` in `last_error` and cap to `300` chars.
  - Validate `active_hours` `HH:MM` format with existing time parsing semantics.
  - Update `PerryEngine.afterWrite()` to return `Promise<boolean>` (returning `true` only after `commitVaultChanges` succeeds, `false` when `!this.autoCommit || !this.repoDir`). Check `commitVaultChanges` return semantics so an actual commit returns `true`.
  - Add `readonly watchers` to `PerryEngine` and `active_watchers_count` / `deferred_watcher_alerts` to `buildSessionBriefing` (when `deferred_watcher_alerts.length > 0`, insert 1 concise bullet and keep total `<= 7`).

- [ ] **Step 4: Run tests to verify pass**
  - Run: `node --import tsx --test tests/core/watchers.test.ts tests/core/engine.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/security/watcher-grants.ts src/core/watchers.ts src/core/engine.ts src/core/briefing.ts tests/core/watchers.test.ts tests/core/engine.test.ts
  git commit -m "feat(watchers): add WatcherManager, local auto_act grants, and briefing integration"
  ```

---

### Task 3: MCP `perry_watchers`, `--watcher-mode` Isolation & `hooks-runner.ts` Grant Consumption

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify: `src/mcp/protocol.ts`
- Modify: `src/adapters/hooks-runner.ts`
- Test: `tests/mcp/protocol.test.ts`
- Test: `tests/adapters/hooks-runner.test.ts`

**Interfaces:**
- Consumes: Task 2 `PerryEngine.watchers`, `consumeMatchingWatcherGrant`.
- Produces:
  - `MCP_TOOL_DEFINITIONS` gains 16th tool `perry_watchers` (actions: `list`, `get`, `upsert`, `set_mode`, `pause`, `resume`, `delete`, `due`, `can_auto_act`, `record_check`, `ack_deferred`, `render_setup`; strict `additionalProperties: false` allowlists; `payments` rejected in schema/dispatch).
  - `READ_ONLY_MCP_ACTIONS` adds `perry_watchers: new Set(["list", "get", "due", "render_setup"])`.
  - `WATCHER_MODE_MCP_ACTIONS`: cloned from `READ_ONLY_MCP_ACTIONS` with `perry_watchers: new Set(["list", "get", "due", "render_setup", "can_auto_act", "record_check", "ack_deferred"])`.
  - `DispatchMcpToolOptions`: `{ readOnly?: boolean; watcherMode?: boolean }`.
  - `StdioMcpServerOptions`: `{ readOnly?: boolean; watcherMode?: boolean }`.
  - `hooks-runner.ts`:
    - `PERRY_TOOL_ACTIONS.perry_watchers`: `list | get | due | render_setup | can_auto_act` → `"read_only"`; `record_check | ack_deferred | pause | resume` → `"drafts_and_vault"`; `upsert` / `set_mode` with `action_mode === "auto_act"` or `auto_action` object → `null` (`"ask"`); `upsert` / `set_mode` without `auto_act` → `"drafts_and_vault"`; `delete` → `null` (`"ask"`).
    - `evaluateGuardHook(payload, trust, opts?: { grantsDir?: string })`: when `policy.mode === "ask"` and `category !== "payments"`, checks `consumeMatchingWatcherGrant(category, toolName, { grantsDir: opts?.grantsDir })`; if matched returns `{ decision: "allow", reason: \`watcher_auto_act:${grant.watcher_id}\` }`. Global `"deny"` always returns `"deny"` without consuming grants.

- [ ] **Step 1: Write failing tests in `tests/mcp/protocol.test.ts` and `tests/adapters/hooks-runner.test.ts`**
  - `tests/mcp/protocol.test.ts`:
    - Update the `READ_ONLY_MCP_ACTIONS` assertion (lines 659–663): `SAFE_READ_ONLY_PERRY_TOOLS` remains unchanged (9 ritual tools); `READ_ONLY_MCP_ACTIONS` equals `[...SAFE_READ_ONLY_PERRY_TOOLS, "perry_watchers"].sort()`.
    - Test `perry_watchers` end-to-end via `StdioMcpServer` (`upsert` with `auto_act` rejected without `confirmed_auto_act: true`, rejected for `payments`, allowed with `confirmed_auto_act: true`).
    - Test `--watcher-mode` (`{ watcherMode: true }`): allows `list`/`get`/`due`/`render_setup`/`can_auto_act`/`record_check`/`ack_deferred`, rejects `upsert`/`set_mode`/`pause`/`resume`/`delete` and rejects writes on `perry_memory`/`perry_tasks`/`perry_trust`/`perry_schedule`/`perry_approvals` with `isError: true`.
    - Test `--read-only`: rejects `can_auto_act`/`record_check`/`ack_deferred` on `perry_watchers`.
  - `tests/adapters/hooks-runner.test.ts`:
    - Test `perry_watchers` action classifications (`list`/`can_auto_act` → `allow`, `upsert` with `auto_act` or `delete` → `ask`).
    - Test `evaluateGuardHook` consumes a matching 120s local grant for `calendar_write` on global `"ask"` (1st call `"allow"`, 2nd call `"ask"`), rejects grant when global policy is `"deny"` (does not consume), and ignores grants for `"payments"`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `node --import tsx --test tests/mcp/protocol.test.ts tests/adapters/hooks-runner.test.ts`
  - Expected: FAIL (`perry_watchers` and `watcherMode` missing).

- [ ] **Step 3: Implement changes in `src/mcp/tools.ts`, `src/mcp/protocol.ts`, and `src/adapters/hooks-runner.ts`**
  - Note: in `dispatchMcpTool`, if both `readOnly` and `watcherMode` are passed, `readOnly` takes the stricter subset (`READ_ONLY_MCP_ACTIONS`).
  - Pass `{ allowAutoAct: true, approvedVia: "interactive_chat" }` only in normal interactive MCP dispatch (never in `readOnly` or `watcherMode`).
  - Filter `tools/list` using `READ_ONLY_MCP_ACTIONS` when `readOnly`, `WATCHER_MODE_MCP_ACTIONS` when `watcherMode`.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `node --import tsx --test tests/mcp/protocol.test.ts tests/adapters/hooks-runner.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/mcp/tools.ts src/mcp/protocol.ts src/adapters/hooks-runner.ts tests/mcp/protocol.test.ts tests/adapters/hooks-runner.test.ts
  git commit -m "feat(mcp,hooks): expose perry_watchers, add --watcher-mode, and consume local auto_act grants"
  ```

---

### Task 4: Proactive Integration — `flushDeferredWatcherAlerts`, `runRitual("reminders")` & Antigravity `perry-agent-watchers/sidecar.json`

**Files:**
- Modify: `src/proactive/runner.ts`
- Modify: `src/proactive/scheduler.ts`
- Modify: `src/adapters/antigravity.ts`
- Modify: `src/adapters/installer.ts`
- Test: `tests/proactive/runner.test.ts`
- Test: `tests/proactive/scheduler.test.ts`
- Test: `tests/adapters/platforms.test.ts`

**Interfaces:**
- Consumes: Task 2 `WatcherManager.list` / `listDeferredReady` / `ackDeferred`, `SAFE_READ_ONLY_PERRY_TOOLS`, `buildHeadlessAllowlist`.
- Produces:
  - `extractRecentWatcherNotificationTimestampsMs(states: VaultEventEnvelope<WatcherStateData>[], nowMs: number): number[]` in `src/proactive/runner.ts`
  - `flushDeferredWatcherAlerts(store: VaultStore, trust: TrustManager, opts?: { now?: Date; notify?: NotifyFn }): Promise<{ flushed: number; skipped_reason?: "quiet_hours" | "rate_limited" | "empty"; written: boolean }>` in `src/proactive/runner.ts` (shares `ScheduleConfig.max_notifications_per_hour` across `ritual_run` + `watcher_state.recent_notification_timestamps_ms`; delivers OS notifications outside quiet hours — or immediately for `urgency: "urgent"` — and calls `ackDeferred` + updates `recent_notification_timestamps_ms` ONLY for alerts actually delivered!)
  - `runRitual("reminders", ...)`: also runs `flushDeferredWatcherAlerts` after/alongside reminders check (returns delivered flush cleanly without failing empty reminders; skips flush silently if zero deferred alerts).
  - `generateAntigravityWatchersSidecar(watchers: WatcherWithState[], schedule: ScheduleConfig, timezone: string, workspaceDir?: string): Record<string, unknown>` in `src/proactive/scheduler.ts`: `builtin: "schedule"`, `display_name`, `description`, `restart_policy: "always"`, `args: ["CRON_TZ=<tz> <cron>", "agentapi", "new-conversation", "--", "<prompt>"]` (cron from `Math.max(15, min(interval_minutes))`), `agent_permissions: { workspace_uris?, access_grants }` where `access_grants` merges `buildHeadlessAllowlist(schedule.approved_background_connectors)` (excluding `perry_*` write tools; prompt instructs `perry mcp --watcher-mode`) + exact `watcher.auto_action.allowed_tools` ONLY for `enabled && action_mode === "auto_act" && category !== "payments"` (no wildcards!).
  - `applyLocalSchedules`: writes `perry-agent-watchers/sidecar.json` ONLY when `enabledWatchers.length > 0` (keeps existing `8`/`12`/`8`/`8` artifact counts untouched when no watchers exist).
  - `installAntigravity` / `runInit`: preserves existing `perry-agent-watchers` sidecar behavior (never touches `user_config.json`).

- [ ] **Step 1: Write failing tests in `tests/proactive/runner.test.ts` and `tests/proactive/scheduler.test.ts`**
  - `tests/proactive/runner.test.ts`:
    - `flushDeferredWatcherAlerts` delivers queued alerts outside quiet hours, calls `ackDeferred` (so a 2nd run returns `flushed: 0, written: false`), skips normal alerts during quiet hours while still flushing `urgency: "urgent"`, and respects combined `max_notifications_per_hour` across `ritual_run` + `watcher_state`.
    - `runRitual("reminders")` flushes deferred watcher alerts even when there are 0 urgent tasks/approvals.
  - `tests/proactive/scheduler.test.ts`:
    - Existing 4 platform apply tests (`8`/`12`/`8`/`8`) continue passing with zero watchers.
    - When 1 enabled `auto_act` watcher with `allowed_tools: ["google_calendar_create_event"]` exists, `applyLocalSchedules` also emits `perry-agent-watchers/sidecar.json` containing `display_name`, `workspace_uris` (when provided), `CRON_TZ`, `perry mcp --watcher-mode` in prompt, and exact `"google_calendar_create_event"` in `access_grants` (never wildcards, never `payments`).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `node --import tsx --test tests/proactive/runner.test.ts tests/proactive/scheduler.test.ts`
  - Expected: FAIL (`flushDeferredWatcherAlerts` and `generateAntigravityWatchersSidecar` missing).

- [ ] **Step 3: Implement proactive flush and Antigravity watchers sidecar**
  - Implement in `src/proactive/runner.ts` and `src/proactive/scheduler.ts`; pass optional `workspaceDir` through `applyLocalSchedules` opts; ensure `removeLocalSchedules` already matches `perry-agent-watchers` via existing `PERRY_SIDECAR_REGEX` / `uninstallAntigravity`.
  - Keep `SAFE_READ_ONLY_PERRY_TOOLS` strictly unchanged!

- [ ] **Step 4: Run tests to verify pass**
  - Run: `node --import tsx --test tests/proactive/runner.test.ts tests/proactive/scheduler.test.ts tests/adapters/platforms.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/proactive/runner.ts src/proactive/scheduler.ts src/adapters/antigravity.ts src/adapters/installer.ts tests/proactive/runner.test.ts tests/proactive/scheduler.test.ts tests/adapters/platforms.test.ts
  git commit -m "feat(proactive): flush deferred watcher alerts in reminders and generate watchers sidecar"
  ```

---

### Task 5: CLI `perry watchers ...` & `perry mcp --watcher-mode`

**Files:**
- Modify: `src/cli/commands.ts`
- Test: `tests/adapters/platforms.test.ts`

**Interfaces:**
- Consumes: Task 2 `PerryEngine.watchers`, Task 3 `StdioMcpServerOptions.watcherMode`, Task 4 `flushDeferredWatcherAlerts`, `extractRecentWatcherNotificationTimestampsMs`.
- Produces:
  - `BOOLEAN_FLAGS` adds `"watcher-mode"` (forwarded to `StdioMcpServer` in `perry mcp`).
  - `VAULT_COMMANDS` adds `"watchers"`.
  - Subcommands under `perry watchers`:
    - `list [--enabled-only] [--source <kind>] [--json]`
    - `get <id> [--json]`
    - `upsert --data '<json>' [--json]` (calls `engine.watchers.upsert(..., { allowAutoAct: false })` — rejects `auto_act` and privilege widening on existing `auto_act` watcher!)
    - `set-mode <id> <notify_only|auto_act> [--data '<json>'] [--interactive] [--json]` (`auto_act` requires `--interactive` + TTY `YES` confirmation via `promptSecretOutOfBand` / `runtime?.outOfBandConfirmed`, rejects non-TTY / CLI-only mode with clear error)
    - `pause <id> [--json]`, `resume <id> [--json]`, `delete <id> [--json]`
    - `due [--platform <p>] [--source <kind>] [--event-only] [--include-event-covered] [--id <id>] [--json]`
    - `can-auto-act <id> [--json]`
    - `record-check --data '<json>' [--json]`
    - `ack-deferred <id> [--hashes a,b] [--json]`
    - `flush-deferred [--json]`
    - `render-setup --platform <antigravity|claude|codex> [--id <id>] [--json]`
  - `createWorkspaceEngine` `sendNotification` combines `extractRecentSentTimestampsMs` + `extractRecentWatcherNotificationTimestampsMs` for `max_notifications_per_hour`.
  - `perry schedule apply` passes `workspaceDir` into `applyLocalSchedules`.
  - `HELP_TEXT` updated with `watchers` and `mcp --watcher-mode`.

- [ ] **Step 1: Write failing tests in `tests/adapters/platforms.test.ts`**
  - Test `perry mcp --watcher-mode` via CLI `runCli` stdio streams: allows `perry_watchers(record_check)` and blocks `perry_watchers(upsert)` and `perry_memory(upsert)`.
  - Test `perry watchers` lifecycle via CLI: `upsert` (`notify_only`), `list`, `get`, `due --platform codex`, `record-check` (Silence-on-Git returns `written: false`), `flush-deferred`, `pause`, `resume`, `render-setup --platform claude`, `delete`.
  - Test `perry watchers upsert` and `perry watchers set-mode <id> auto_act` reject without `--interactive` / TTY, while `set-mode <id> auto_act --interactive` with `outOfBandConfirmed: true` succeeds with `approved_via: "cli_tty"`.
  - Test `perry watchers` rejects secret flags (`--key=...`, etc.) via existing `FORBIDDEN_SECRET_FLAGS`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `node --import tsx --test tests/adapters/platforms.test.ts`
  - Expected: FAIL (`Unknown command "watchers"` / `--watcher-mode` ignored).

- [ ] **Step 3: Implement `perry watchers` and `--watcher-mode` in `src/cli/commands.ts`**
  - Follow existing `commands.ts` patterns (`parseArgs`, `normalizeAction`, `JSON.parse` validation, `emit`, `redactSecrets`).
  - Note: never accept `PERRY_VAULT_KEY` or passphrases in flags; validate `--platform` and `--source` against allowed enums.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `node --import tsx --test tests/adapters/platforms.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/cli/commands.ts tests/adapters/platforms.test.ts
  git commit -m "feat(cli): add perry watchers subcommands and mcp --watcher-mode flag"
  ```

---

### Task 6: Skill `perry-watchers`, `PERRY_CORE.md` (`< 4000B`), `perry-automerge.yml` & Workspace Bundle Rebuild

**Files:**
- Create: `assets/skills/perry-watchers/SKILL.md`
- Modify: `assets/rules/PERRY_CORE.md`
- Modify: `template/.github/workflows/perry-automerge.yml`
- Modify: `tests/assets/assets.test.ts`
- Modify: `tests/template/bundle-and-workflow.test.ts`
- Regenerated by `npm run bundle:workspace`: `template/.perry/bin/perry.mjs`, `template/AGENTS.md`, `template/CLAUDE.md`, `template/.agents/skills/**`, `template/.claude/skills/**`, `template/.codex/skills/**`

**Interfaces:**
- Consumes: Task 3 exact tool name `perry_watchers` and actions, Task 5 CLI commands.
- Produces:
  - `assets/skills/perry-watchers/SKILL.md` (valid YAML frontmatter `name: perry-watchers`, `description: ...`; covers natural-language watcher creation, mandatory `seed_seen_keys`, mandatory 4-line permanent consent card for `auto_act`, `payments` ban, `Silence-on-Git`, `deferred_alerts`, `can_auto_act`, `--watcher-mode`, `render_setup` for all 3 platforms; **do not invent any fake `perry_*` tokens** — only reference real `MCP_TOOL_DEFINITIONS` names).
  - `assets/rules/PERRY_CORE.md`: add concise 2–3 line mention of `perry-watchers` / `perry_watchers` and `--watcher-mode` (verify fenced `template/AGENTS.md` and `template/CLAUDE.md` stay strictly `< 4000` UTF-8 bytes!).
  - `template/.github/workflows/perry-automerge.yml`: add `watcher|watcher_state` to `EVENT_RE`.
  - Rebuilt `template/.perry/bin/perry.mjs` (0 non-`node:` imports, executable `0755`).

- [ ] **Step 1: Update failing tests in `tests/assets/assets.test.ts` and `tests/template/bundle-and-workflow.test.ts`**
  - Update `EXPECTED_SKILLS` in both test files from 8 to 9 (adding `"perry-watchers"`).
  - Add assertion in `tests/assets/assets.test.ts` checking `perry-watchers/SKILL.md` references `perry_watchers`, `seed_seen_keys`, `can_auto_act`, `confirmed_auto_act`, `payments`, and `render_setup`.
  - Add test cases in `tests/template/bundle-and-workflow.test.ts` verifying `perry-automerge.yml` accepts newly added `vault/events/watcher/<uuid>/<ts>-<hex8>.enc` and `vault/events/watcher_state/<uuid>/<ts>-<hex8>.enc` (and still rejects modified/deleted/traversal paths).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `node --import tsx --test tests/assets/assets.test.ts tests/template/bundle-and-workflow.test.ts`
  - Expected: FAIL (`perry-watchers` skill missing, `EVENT_RE` rejects `watcher`/`watcher_state`).

- [ ] **Step 3: Author `SKILL.md`, update `PERRY_CORE.md` & `perry-automerge.yml`, and run `npm run bundle:workspace`**
  - Keep `PERRY_CORE.md` crisp and strictly `< 4000` bytes with fences.
  - Run `npm run bundle:workspace` and verify byte size + 0 non-`node:` imports.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `node --import tsx --test tests/assets/assets.test.ts tests/template/bundle-and-workflow.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add assets/ template/ tests/assets/assets.test.ts tests/template/bundle-and-workflow.test.ts
  git commit -m "feat(assets,template): add perry-watchers skill, allow watcher vault events in automerge, and rebuild bundle"
  ```

---

### Task 7: Bilingual Docs (`EN` + `RU`) & Full Watchers E2E Lifecycle Suite

**Files:**
- Modify: `README.md`
- Modify: `README.ru.md`
- Modify: `docs/CONNECTORS.md`
- Modify: `docs/ru/CONNECTORS.md`
- Modify: `template/README.md`
- Modify: `tests/e2e/full-lifecycle.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6 (real `template/.perry/bin/perry.mjs` bundle, `perry_watchers`, `perry watchers`, `perry-automerge.yml`, `perry-watchers` skill).
- Produces:
  - Updated bilingual docs explaining universal watchers (`notify_only` & scoped `auto_act`), Silence-on-Git, `--watcher-mode`, native trigger tips across Antigravity / Claude / Codex (no Google Apps Script), and the one-time manual PR note to update `.github/workflows/perry-automerge.yml` in existing `my-perry` repos.
  - E2E test verifying the full watcher lifecycle using the vendored `template/.perry/bin/perry.mjs` bundle + real `git` two-clone sync + `compact()` + `hooks-runner.ts` grant consumption + `Silence-on-Git` + `auto_act` audit entry.

- [ ] **Step 1: Add failing E2E watcher lifecycle test in `tests/e2e/full-lifecycle.test.ts`**
  - Verify via `template/.perry/bin/perry.mjs` (isolated with zero `node_modules`) and two git clones (`phoneClone` / `laptopClone`):
    1. `upsert` watcher with `seed_seen_keys` → raw event text absent from all `.enc` bytes.
    2. Repeated `record_check` `ok_silent` writes `0` new `.enc` files (`written: false`).
    3. Concurrent `record_check` on `phoneClone` and `laptopClone` → git merge → `vault compact` preserves union of `seen_hashes` and excludes `acked_deferred_hashes`.
    4. `perry mcp --watcher-mode` allows `can_auto_act` / `record_check` / `ack_deferred` and blocks `upsert` / `delete` / `perry_memory(upsert)`.
    5. `auto_act` approval (`confirmed_auto_act: true` via MCP), `can_auto_act` issues 120s grant, `record_check` writes immutable `approval` audit entry, `payments` rejected.
    6. `runRitual("reminders")` flushes deferred watcher alerts outside quiet hours.

- [ ] **Step 2: Run E2E test before doc check (or confirm it exercises everything cleanly)**
  - Run: `node --import tsx --test tests/e2e/full-lifecycle.test.ts`

- [ ] **Step 3: Update bilingual docs (`README.md`, `README.ru.md`, `docs/CONNECTORS.md`, `docs/ru/CONNECTORS.md`, `template/README.md`)**
  - Update tool count from `15` to `16` (`perry_watchers`) and skill count from `8` to `9` (`perry-watchers`) where mentioned.
  - Keep docs mobile-friendly (short bullets, no wide tables) and include zero local `/Users/...` paths.

- [ ] **Step 4: Run full project verification**
  - Run: `npm run typecheck && npm run build && npm run bundle:workspace && npm test && git diff --exit-code template/.perry/ template/AGENTS.md template/CLAUDE.md template/.agents/ template/.claude/ template/.codex/`
  - Expected: exit `0`, 100% pass, `0` failed, `0` skipped, clean diff on generated template files.

- [ ] **Step 5: Commit**
  ```bash
  git add README.md README.ru.md docs/CONNECTORS.md docs/ru/CONNECTORS.md template/README.md tests/e2e/full-lifecycle.test.ts
  git commit -m "docs,test: document perry-watchers in EN/RU and add full E2E watcher lifecycle test"
  ```

---

## Self-Review Checklist

- **Spec coverage:** §4.1–4.4 (Tasks 1, 2, 6), §5.1–5.5 (Tasks 2, 3, 5), §6.1–6.3 (Tasks 2, 3, 5), §7.1–7.3 (Tasks 2, 4, 5), §8.1–8.3 (Tasks 6, 7), §9 decisions preserved.
- **Type consistency:** `WatcherData`, `WatcherStateData`, `WatcherWithState`, `DeferredWatcherAlert`, `DeferredBriefingAlert`, `TrustManager.recordDirectOutcome`, `issueWatcherGrant`/`consumeMatchingWatcherGrant`, `READ_ONLY_MCP_ACTIONS`/`WATCHER_MODE_MCP_ACTIONS`, `flushDeferredWatcherAlerts`, `generateAntigravityWatchersSidecar` match identically across Tasks 1–7.
- **Review Focus:** All 5 failure modes pinned to concrete task tests.
- **Path hygiene:** Relative spec link (`../specs/...`), zero local `/Users/...` paths inside repo files.
