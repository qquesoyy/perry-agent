import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { pathExists } from "../adapters/detect.js";
import {
  evaluateGuardHook,
  handlePostToolUseHook,
  type HookInput,
} from "../adapters/hooks-runner.js";
import {
  runDoctor,
  runInit,
  runUninstall,
  runUpgrade,
  type PlatformName,
} from "../adapters/installer.js";
import {
  DEFAULT_SELF_UPDATE_REF,
  DEFAULT_SELF_UPDATE_SOURCE,
  redactUrlAndSecrets,
  runSelfUpdate,
  type SelfUpdateResult,
} from "../adapters/self-update.js";
import { PerryEngine } from "../core/engine.js";
import {
  DEFAULT_TRUST_POLICIES,
  TRUST_MODES,
  TrustManager,
  type ApprovalOutcome,
} from "../core/trust.js";
import { StdioMcpServer } from "../mcp/protocol.js";
import {
  exportEncryptedArchive,
  importEncryptedArchive,
} from "../portability/archive.js";
import {
  syncHostTranscripts,
  type HostTranscriptRoots,
} from "../portability/transcripts.js";
import { sendOsNotification } from "../proactive/notifier.js";
import {
  createCliHeadlessInvoker,
  extractRecentSentTimestampsMs,
  extractRecentWatcherNotificationTimestampsMs,
  flushDeferredWatcherAlerts,
  runRitual,
} from "../proactive/runner.js";
import {
  sanitizeAutoActionFields,
  type WatcherAutoActionInput,
  type WatcherDeferredAlertInput,
  type WatcherExecutedActionInput,
  type WatcherRecordCheckInput,
  type WatcherUpsertInput,
} from "../core/watchers.js";
import { applyLocalSchedules } from "../proactive/scheduler.js";
import {
  promptSecretOutOfBand,
  type PromptSecretOptions,
} from "../security/out-of-band.js";
import {
  TRUST_CATEGORIES,
  type GoalData,
  type LifeLogData,
  type MemoryData,
  type ResearchData,
  type RitualRunData,
  type RitualType,
  type TaskData,
  type TranscriptPlatform,
  type TrustCategory,
  type TrustMode,
  type WatcherActionMode,
  type WatcherSourceKind,
  type WatcherStateData,
  type WatcherStatus,
  type WatcherTriggerMode,
  type WatcherUrgency,
} from "../types.js";
import { generateMasterKey, parseMasterKey, verifyKeyCheck } from "../vault/crypto.js";
import { commitVaultChanges, isGitWorkTree, syncWorkspaceRepo } from "../vault/git-sync.js";
import {
  createPlatformKeychain,
  resolveMasterKey,
  type KeySource,
  type KeychainBackend,
} from "../vault/keychain.js";
import { VaultStore } from "../vault/store.js";
import { startUnlockAgent } from "../vault/unlock-agent.js";

const FORBIDDEN_SECRET_FLAGS = new Set([
  "--key",
  "--vault-key",
  "--master-key",
  "--passphrase",
  "--recovery-passphrase",
  "--export-passphrase",
  "--import-passphrase",
  "--password",
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "h",
  "dry-run",
  "interactive",
  "include-completed",
  "purge-source",
  "delete-vault",
  "init-vault",
  "no-push",
  "no-pull",
  "merge",
  "read-only",
  "watcher-mode",
  "enabled-only",
  "event-only",
  "include-event-covered",
  "skip-workflows",
  "run-agentapi",
]);

const execFileAsync = promisify(execFile);
const SAFE_GATE_MODEL_REGEX = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

const SELF_UPDATE_ALLOWED_FLAGS = new Set([
  "source",
  "ref",
  "dry-run",
  "skip-workflows",
  "json",
  "workspace",
  "home",
  "help",
  "h",
]);

const VAULT_COMMANDS = new Set([
  "mcp",
  "vault",
  "run_ritual",
  "briefing",
  "session_briefing",
  "profile",
  "onboarding",
  "memory",
  "tasks",
  "life_tracker",
  "research",
  "files_index",
  "comms_snapshot",
  "trust",
  "approvals",
  "handoff",
  "transcripts",
  "notify",
  "schedule",
  "watchers",
]);

const WATCHER_SOURCE_KINDS = [
  "calendar",
  "email",
  "web",
  "github",
  "tasks",
  "custom",
] as const;

const WATCHER_PLATFORMS = ["antigravity", "claude", "codex"] as const;

const WATCHER_ACTION_MODES = ["notify_only", "auto_act"] as const;

const WATCHER_ACTIVE_HOURS_ALLOWED_KEYS = new Set(["start", "end"]);
const WATCHER_AUTO_ACTION_ALLOWED_KEYS = new Set([
  "category",
  "instruction",
  "target_scope",
  "allowed_tools",
  "max_actions_per_hour",
  "notify_on_action",
]);
const WATCHER_UPSERT_ALLOWED_KEYS = new Set([
  "id",
  "title",
  "enabled",
  "source_kind",
  "condition",
  "trigger_mode",
  "interval_minutes",
  "active_hours",
  "urgency",
  "action_mode",
  "suggested_action",
  "auto_action",
  "confirmed_auto_act",
  "seed_seen_keys",
]);
const WATCHER_SET_MODE_ALLOWED_KEYS = new Set([
  "id",
  "action_mode",
  "auto_action",
  "confirmed_auto_act",
]);
const WATCHER_RECORD_CHECK_ALLOWED_KEYS = new Set([
  "id",
  "status",
  "new_seen_keys",
  "deferred_alerts",
  "notified_count",
  "executed_actions",
  "error",
  "checked_at",
  "force_touch_checked_at",
]);
const WATCHER_DEFERRED_ALERT_ALLOWED_KEYS = new Set([
  "item_key",
  "title",
  "summary",
  "suggested_action",
  "urgency",
  "detected_at",
]);
const WATCHER_EXECUTED_ACTION_ALLOWED_KEYS = new Set([
  "status",
  "target",
  "preview",
  "item_key",
  "executed_at",
  "note",
]);

const OPTIONAL_BOOLEAN_FLAGS = new Set([
  "sidecar-enabled",
  "fallback-used",
]);

export interface CliRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  isTTY?: boolean;
  stderrIsTTY?: boolean;
  outOfBandConfirmed?: boolean;
  promptSecret?: (opts: PromptSecretOptions) => Promise<string>;
  keychain?: KeychainBackend;
  socketPath?: string;
  transcriptRoots?: HostTranscriptRoots;
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean | string[]>;
}

function redactSecrets(message: string): string {
  return redactUrlAndSecrets(message);
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean | string[]>();

  const setFlag = (key: string, value: string | boolean): void => {
    const existing = flags.get(key);
    if (existing === undefined) {
      flags.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(String(value));
    } else if (typeof existing === "string" && typeof value === "string") {
      flags.set(key, [existing, value]);
    } else {
      flags.set(key, value);
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    const rawFlag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    if (FORBIDDEN_SECRET_FLAGS.has(rawFlag.toLowerCase())) {
      throw new Error(
        `Secrets and passphrases must not be passed as CLI arguments (${rawFlag}). Use env/keychain/unlock-agent or out-of-band prompts.`
      );
    }

    if (rawFlag === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!rawFlag.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const key = rawFlag.slice(2);
    if (eqIdx !== -1) {
      setFlag(key, token.slice(eqIdx + 1));
      continue;
    }
    if (BOOLEAN_FLAGS.has(key)) {
      setFlag(key, true);
      continue;
    }
    if (OPTIONAL_BOOLEAN_FLAGS.has(key)) {
      const next = argv[i + 1];
      if (next === "true" || next === "false") {
        setFlag(key, next);
        i += 1;
      } else {
        setFlag(key, true);
      }
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      setFlag(key, next);
      i += 1;
    } else {
      setFlag(key, true);
    }
  }

  return { positionals, flags };
}

function getStringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const val = parsed.flags.get(name);
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[val.length - 1];
  return undefined;
}

function getStringArrayFlag(parsed: ParsedArgs, name: string): string[] | undefined {
  const val = parsed.flags.get(name);
  if (val === undefined) return undefined;
  if (typeof val === "string") {
    return val
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(val)) {
    return val
      .flatMap((item) => item.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

function getBoolFlag(parsed: ParsedArgs, name: string): boolean {
  const val = parsed.flags.get(name);
  if (val === true || val === "true" || val === "1") return true;
  return false;
}

function getOptionalBoolFlag(parsed: ParsedArgs, name: string): boolean | undefined {
  if (!parsed.flags.has(name)) return undefined;
  const val = parsed.flags.get(name);
  if (val === true || val === "true" || val === "1") return true;
  if (val === false || val === "false" || val === "0") return false;
  throw new Error(
    `Invalid boolean value for --${name}: "${String(val)}". Expected true or false.`
  );
}

function getNumberFlag(parsed: ParsedArgs, name: string): number | undefined {
  const raw = getStringFlag(parsed, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return num;
}

function parseJsonFlag(parsed: ParsedArgs): Record<string, unknown> {
  const raw =
    getStringFlag(parsed, "data") ??
    getStringFlag(parsed, "input") ??
    getStringFlag(parsed, "json-input");
  if (!raw) return {};
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON payload: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    throw new Error("Expected JSON object for --data/--input");
  }
  return parsedJson as Record<string, unknown>;
}

function assertCategory(raw: string): TrustCategory {
  if (!(TRUST_CATEGORIES as readonly string[]).includes(raw)) {
    throw new Error(`Invalid trust category "${raw}". Expected one of: ${TRUST_CATEGORIES.join(", ")}`);
  }
  return raw as TrustCategory;
}

function assertTrustMode(raw: string): TrustMode {
  if (!(TRUST_MODES as readonly string[]).includes(raw)) {
    throw new Error(`Invalid trust mode "${raw}". Expected one of: ${TRUST_MODES.join(", ")}`);
  }
  return raw as TrustMode;
}

function assertWatcherSourceKind(raw: string): WatcherSourceKind {
  if (!(WATCHER_SOURCE_KINDS as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid watcher source kind "${raw}". Expected one of: ${WATCHER_SOURCE_KINDS.join(", ")}`
    );
  }
  return raw as WatcherSourceKind;
}

function assertWatcherPlatform(raw: string): TranscriptPlatform {
  if (!(WATCHER_PLATFORMS as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid platform "${raw}". Expected one of: ${WATCHER_PLATFORMS.join(", ")}`
    );
  }
  return raw as TranscriptPlatform;
}

function assertWatcherActionMode(raw: string): WatcherActionMode {
  if (!(WATCHER_ACTION_MODES as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid watcher action mode "${raw}". Expected one of: ${WATCHER_ACTION_MODES.join(", ")}`
    );
  }
  return raw as WatcherActionMode;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected property "${key}" in ${label}`);
    }
  }
}

function optionalJsonString(
  obj: Record<string, unknown>,
  field: string,
  label: string
): string | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}.${field}: expected string`);
  }
  return value;
}

function optionalJsonBoolean(
  obj: Record<string, unknown>,
  field: string,
  label: string
): boolean | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid ${label}.${field}: expected boolean`);
  }
  return value;
}

function optionalJsonNumber(
  obj: Record<string, unknown>,
  field: string,
  label: string
): number | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${label}.${field}: expected finite number`);
  }
  return value;
}

function optionalJsonStringArray(
  obj: Record<string, unknown>,
  field: string,
  label: string
): string[] | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid ${label}.${field}: expected array of strings`);
  }
  return value;
}

function parseWatcherActiveHours(
  raw: unknown,
  label: string
): { start: string; end: string } {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${label}: expected object`);
  }
  assertAllowedKeys(raw, WATCHER_ACTIVE_HOURS_ALLOWED_KEYS, label);
  const start = optionalJsonString(raw, "start", label);
  const end = optionalJsonString(raw, "end", label);
  return { start: start as string, end: end as string };
}

function parseWatcherAutoAction(
  raw: unknown,
  label: string
): WatcherAutoActionInput {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${label}: expected object`);
  }
  assertAllowedKeys(raw, WATCHER_AUTO_ACTION_ALLOWED_KEYS, label);
  if (Object.hasOwn(raw, "category") && raw.category !== undefined) {
    if (raw.category === "payments") {
      throw new Error('auto_act is permanently forbidden for category "payments"');
    }
    if (typeof raw.category !== "string") {
      throw new Error(`Invalid ${label}.category: expected string`);
    }
  }
  const category = optionalJsonString(raw, "category", label) as
    | WatcherAutoActionInput["category"]
    | undefined;
  const instruction = optionalJsonString(raw, "instruction", label);
  const target_scope = optionalJsonString(raw, "target_scope", label);
  const allowed_tools = optionalJsonStringArray(raw, "allowed_tools", label);
  const max_actions_per_hour = optionalJsonNumber(raw, "max_actions_per_hour", label);
  const notify_on_action = optionalJsonBoolean(raw, "notify_on_action", label);
  return {
    ...(category !== undefined ? { category } : {}),
    ...(instruction !== undefined ? { instruction } : {}),
    ...(target_scope !== undefined ? { target_scope } : {}),
    ...(allowed_tools !== undefined ? { allowed_tools } : {}),
    ...(max_actions_per_hour !== undefined ? { max_actions_per_hour } : {}),
    ...(notify_on_action !== undefined ? { notify_on_action } : {}),
  };
}

function parseWatcherUpsertPayload(d: Record<string, unknown>): WatcherUpsertInput {
  const label = "watchers.upsert";
  assertAllowedKeys(d, WATCHER_UPSERT_ALLOWED_KEYS, label);
  if (d.confirmed_auto_act !== undefined && d.confirmed_auto_act !== false) {
    throw new Error(
      "confirmed_auto_act is not accepted by `perry watchers upsert`; use interactive MCP chat or `perry watchers set-mode <id> auto_act --interactive`."
    );
  }
  const id = optionalJsonString(d, "id", label);
  const title = optionalJsonString(d, "title", label);
  const enabled = optionalJsonBoolean(d, "enabled", label);
  const source_kind = optionalJsonString(d, "source_kind", label);
  const condition = optionalJsonString(d, "condition", label);
  const trigger_mode = optionalJsonString(d, "trigger_mode", label);
  const interval_minutes = optionalJsonNumber(d, "interval_minutes", label);
  const active_hours =
    d.active_hours !== undefined
      ? parseWatcherActiveHours(d.active_hours, `${label}.active_hours`)
      : undefined;
  const urgency = optionalJsonString(d, "urgency", label);
  const action_mode = optionalJsonString(d, "action_mode", label);
  const suggested_action = optionalJsonString(d, "suggested_action", label);
  const auto_action =
    d.auto_action !== undefined
      ? parseWatcherAutoAction(d.auto_action, `${label}.auto_action`)
      : undefined;
  const seed_seen_keys = optionalJsonStringArray(d, "seed_seen_keys", label);
  return {
    ...(id !== undefined ? { id } : {}),
    title: title as string,
    ...(enabled !== undefined ? { enabled } : {}),
    source_kind: source_kind as WatcherSourceKind,
    condition: condition as string,
    ...(trigger_mode !== undefined
      ? { trigger_mode: trigger_mode as WatcherTriggerMode }
      : {}),
    ...(interval_minutes !== undefined ? { interval_minutes } : {}),
    ...(active_hours !== undefined ? { active_hours } : {}),
    ...(urgency !== undefined ? { urgency: urgency as WatcherUrgency } : {}),
    ...(action_mode !== undefined
      ? { action_mode: action_mode as WatcherActionMode }
      : {}),
    ...(suggested_action !== undefined ? { suggested_action } : {}),
    ...(auto_action !== undefined ? { auto_action } : {}),
    confirmed_auto_act: false,
    ...(seed_seen_keys !== undefined ? { seed_seen_keys } : {}),
  };
}

function parseWatcherRecordCheckPayload(
  d: Record<string, unknown>
): WatcherRecordCheckInput {
  const label = "watchers.record_check";
  assertAllowedKeys(d, WATCHER_RECORD_CHECK_ALLOWED_KEYS, label);
  const id = optionalJsonString(d, "id", label);
  const status = optionalJsonString(d, "status", label);
  const new_seen_keys = optionalJsonStringArray(d, "new_seen_keys", label);
  let deferred_alerts: WatcherDeferredAlertInput[] | undefined;
  if (d.deferred_alerts !== undefined) {
    if (!Array.isArray(d.deferred_alerts)) {
      throw new Error(`Invalid ${label}.deferred_alerts: expected array`);
    }
    deferred_alerts = d.deferred_alerts.map((item, idx) => {
      const itemLabel = `${label}.deferred_alerts[${idx}]`;
      if (!isPlainObject(item)) {
        throw new Error(`Invalid ${itemLabel}: expected object`);
      }
      assertAllowedKeys(item, WATCHER_DEFERRED_ALERT_ALLOWED_KEYS, itemLabel);
      const item_key = optionalJsonString(item, "item_key", itemLabel);
      const title = optionalJsonString(item, "title", itemLabel);
      const summary = optionalJsonString(item, "summary", itemLabel);
      const suggested_action = optionalJsonString(item, "suggested_action", itemLabel);
      const urgency = optionalJsonString(item, "urgency", itemLabel);
      const detected_at = optionalJsonString(item, "detected_at", itemLabel);
      return {
        item_key: item_key as string,
        title: title as string,
        summary: summary as string,
        ...(suggested_action !== undefined ? { suggested_action } : {}),
        ...(urgency !== undefined ? { urgency: urgency as WatcherUrgency } : {}),
        ...(detected_at !== undefined ? { detected_at } : {}),
      };
    });
  }
  const notified_count = optionalJsonNumber(d, "notified_count", label);
  let executed_actions: WatcherExecutedActionInput[] | undefined;
  if (d.executed_actions !== undefined) {
    if (!Array.isArray(d.executed_actions)) {
      throw new Error(`Invalid ${label}.executed_actions: expected array`);
    }
    executed_actions = d.executed_actions.map((item, idx) => {
      const itemLabel = `${label}.executed_actions[${idx}]`;
      if (!isPlainObject(item)) {
        throw new Error(`Invalid ${itemLabel}: expected object`);
      }
      assertAllowedKeys(item, WATCHER_EXECUTED_ACTION_ALLOWED_KEYS, itemLabel);
      const execStatus = optionalJsonString(item, "status", itemLabel);
      const target = optionalJsonString(item, "target", itemLabel);
      const preview = optionalJsonString(item, "preview", itemLabel);
      const item_key = optionalJsonString(item, "item_key", itemLabel);
      const executed_at = optionalJsonString(item, "executed_at", itemLabel);
      const note = optionalJsonString(item, "note", itemLabel);
      return {
        status: execStatus as WatcherExecutedActionInput["status"],
        target: target as string,
        preview: preview as string,
        ...(item_key !== undefined ? { item_key } : {}),
        ...(executed_at !== undefined ? { executed_at } : {}),
        ...(note !== undefined ? { note } : {}),
      };
    });
  }
  const error = optionalJsonString(d, "error", label);
  const checked_at = optionalJsonString(d, "checked_at", label);
  const force_touch_checked_at = optionalJsonBoolean(
    d,
    "force_touch_checked_at",
    label
  );
  return {
    id: id as string,
    status: status as WatcherStatus,
    ...(new_seen_keys !== undefined ? { new_seen_keys } : {}),
    ...(deferred_alerts !== undefined ? { deferred_alerts } : {}),
    ...(notified_count !== undefined ? { notified_count } : {}),
    ...(executed_actions !== undefined ? { executed_actions } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(checked_at !== undefined ? { checked_at } : {}),
    ...(force_touch_checked_at !== undefined ? { force_touch_checked_at } : {}),
  };
}

function normalizeAction(raw?: string): string {
  return (raw ?? "").trim().toLowerCase().replaceAll("-", "_");
}

async function readAllStdin(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function confirmOnTty(
  promptText: string,
  expectedPhrase: string,
  stdin: Readable,
  stderr: Writable
): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stderr });
  try {
    const answer = await rl.question(promptText);
    return answer.trim() === expectedPhrase;
  } finally {
    rl.close();
  }
}

function shouldAutoCommit(env: NodeJS.ProcessEnv): boolean {
  return env.PERRY_AUTO_COMMIT !== "0" && env.PERRY_AUTO_COMMIT !== "false";
}

async function tryAutoCommit(
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
  stderr: Writable,
  enabled: boolean = shouldAutoCommit(env)
): Promise<boolean> {
  if (!enabled) return false;
  if (!(await isGitWorkTree(workspaceDir))) return false;
  try {
    const result = await commitVaultChanges(workspaceDir);
    return result.committed;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const firstLine = redactSecrets(raw).replace(/\s+/g, " ").trim();
    stderr.write(
      `Warning: perry auto-commit failed (vault write succeeded): ${firstLine}\n`
    );
    return false;
  }
}

export async function createWorkspaceEngine(opts?: {
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  keychain?: KeychainBackend;
  transcriptRoots?: HostTranscriptRoots;
  autoCommit?: boolean | "auto";
  onWarning?: (msg: string) => void;
}): Promise<{
  engine: PerryEngine;
  store: VaultStore;
  trust: TrustManager;
  keySource: KeySource;
  workspaceDir: string;
}> {
  const env = opts?.env ?? process.env;
  const workspaceDir = path.resolve(
    opts?.workspaceDir ?? env.PERRY_AGENT_HOME ?? process.cwd()
  );
  const { key, source } = await resolveMasterKey({
    env,
    socketPath: opts?.socketPath,
    keychain: opts?.keychain,
  });

  const store = new VaultStore(path.join(workspaceDir, "vault"), key);
  key.fill(0);
  const trust = new TrustManager(store);
  const autoCommit = opts?.autoCommit ?? (shouldAutoCommit(env) ? "auto" : false);

  const engine = new PerryEngine(store, trust, {
    workspaceDir,
    autoCommit,
    repoDir: autoCommit !== false ? workspaceDir : undefined,
    onWarning: opts?.onWarning,
    // Defense-in-depth: agent-accessible engine sync MUST NEVER purge source transcripts.
    syncTranscripts: (syncOpts) =>
      syncHostTranscripts(store, {
        roots: opts?.transcriptRoots,
        scope: syncOpts?.scope,
        approvedPersonalDirs: syncOpts?.approvedPersonalDirs,
        sinceMs: syncOpts?.sinceMs,
        purgeSource: false,
        confirmedPurge: false,
      }),
    sendNotification: async (input) => {
      const now = input.now ?? new Date();
      const nowMs = now.getTime();
      const [runs, watcherStates] = await Promise.all([
        store.list<RitualRunData>("ritual_run"),
        store.list<WatcherStateData>("watcher_state"),
      ]);
      const recentSentTimestampsMs = [
        ...extractRecentSentTimestampsMs(runs, nowMs),
        ...extractRecentWatcherNotificationTimestampsMs(watcherStates, nowMs),
      ];
      return sendOsNotification(input.title, input.body, {
        schedule: input.schedule,
        now,
        recentSentTimestampsMs,
      });
    },
  });

  return { engine, store, trust, keySource: source, workspaceDir };
}

const HELP_TEXT = `Usage: perry <command> [subcommand] [options]

Domain commands (--json supported):
  briefing | session-briefing      Show compact session briefing
  profile [get|patch]              Read or merge-patch profile
  onboarding [status|record-turn|pause|complete]
  memory [search|upsert|forget]
  tasks [list|upsert|complete|snooze]
  life-tracker [summary|log|upsert-goal|weekly-review]
  research [list|upsert|archive]
  files-index [search|register|remove]
  comms-snapshot [get|save]
  trust [list-policies|check|tighten|set --interactive]
  approvals [list-pending|request|record-outcome|audit-log]
  handoff [latest|save]
  transcripts [sync|search|get-digest|archive]
  notify --title <t> --body <b>
  schedule [get|update|record-run|list-runs|apply]
  watchers [list|get|upsert|set-mode|pause|resume|delete|due|can-auto-act|record-check|ack-deferred|flush-deferred|render-setup|gate]

Runtime & admin commands:
  mcp [--read-only|--watcher-mode] Start stdio JSON-RPC 2.0 MCP server
  init                             Initialize workspace and platform adapters
  sync                             Commit & sync encrypted vault/ with git
  vault compact                    Compact vault event histories
  export <out.perry>               Export encrypted PERRY1 archive (OOB prompt)
  import <in.perry> [--merge]      Import encrypted PERRY1 archive (OOB prompt)
  unlock [--ttl-hours <n>]         Run RAM-only unlock agent socket
  doctor [--json]                  Check vault, key source, platforms, schedules
  run-ritual <ritual>              Execute a proactive ritual with dedup
  hook <pre-tool-use|post-tool-use> [--platform claude|antigravity]
  upgrade                          Refresh vendored bundle, rules, and skills
  self-update [--source <url|dir>] [--ref <ref>] [--dry-run] [--skip-workflows] [--json]  (alias: update)
  uninstall                        Remove platform adapters (keeps vault/)
`;

function formatHuman(command: string, result: unknown): string {
  if (command === "briefing" && result && typeof result === "object") {
    const b = result as { assistant_name?: string; bullets?: string[] };
    const header = `${b.assistant_name ?? "Perry"} briefing`;
    const bullets = Array.isArray(b.bullets) ? b.bullets : [];
    return bullets.length > 0
      ? `${header}\n${bullets.map((line) => `- ${line}`).join("\n")}\n`
      : `${header}\n- No urgent items.\n`;
  }
  if (command === "doctor" && result && typeof result === "object") {
    const d = result as {
      ok: boolean;
      workspaceDir: string;
      vault: { initialized: boolean; manifestValid: boolean; keyMatch: boolean | null };
      key: { status: string; available: boolean };
      platforms: { antigravity: boolean; claude: boolean; codex: boolean };
      schedules: { configured: boolean; artifacts: string[]; sidecars: string[] };
    };
    const detected = (["antigravity", "claude", "codex"] as const)
      .filter((p) => d.platforms[p])
      .join(", ");
    return [
      `Status: ${d.ok ? "OK" : "NOT READY"}`,
      `Workspace: ${d.workspaceDir}`,
      `Vault: initialized=${d.vault.initialized}, manifest=${d.vault.manifestValid}, keyMatch=${String(d.vault.keyMatch)}`,
      `Key source: ${d.key.status} (available=${d.key.available})`,
      `Platforms: ${detected || "none"}`,
      `Schedules: configured=${d.schedules.configured} (${d.schedules.artifacts.length} OS artifacts, ${d.schedules.sidecars.length} sidecars)`,
      "",
    ].join("\n");
  }
  if (command === "self_update" && result && typeof result === "object") {
    const r = result as SelfUpdateResult;
    const prefix = r.dryRun ? "[dry-run] " : "";
    const versionRange = `${r.fromVersion ?? "unknown"} -> ${r.toVersion}`;
    const lines = [
      r.changed
        ? `${prefix}${r.dryRun ? "Would update" : "Updated"} workspace (${versionRange}): ${r.updated.length} updated, ${r.removed.length} removed`
        : `${prefix}Already up to date (${versionRange})`,
    ];
    if (r.skippedWorkflows.length > 0) {
      lines.push(`Skipped workflows: ${r.skippedWorkflows.join(", ")}`);
    }
    return `${redactSecrets(lines.join("\n"))}\n`;
  }
  return `${JSON.stringify(result, null, 2)}\n`;
}

async function isVaultInitialized(workspaceDir: string): Promise<boolean> {
  const vaultDir = path.join(workspaceDir, "vault");
  const [hasManifest, hasKeycheck] = await Promise.all([
    pathExists(path.join(vaultDir, "manifest.json")),
    pathExists(path.join(vaultDir, "keycheck.enc")),
  ]);
  return hasManifest && hasKeycheck;
}

function emitPreToolUseDecision(
  stdout: Writable,
  platform: string,
  decision: { decision: "allow" | "ask" | "deny"; reason?: string }
): void {
  if (platform === "claude") {
    stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision.decision,
          ...(decision.reason ? { permissionDecisionReason: decision.reason } : {}),
        },
      })}\n`
    );
  } else {
    stdout.write(`${JSON.stringify(decision)}\n`);
  }
}

function emitPostToolUseResult(
  stdout: Writable,
  platform: string,
  result: { recorded: boolean; approval_id?: string; status?: "executed" | "failed" }
): void {
  stdout.write(platform === "antigravity" ? "{}\n" : `${JSON.stringify(result)}\n`);
}

export async function runCli(
  argv: string[],
  runtime?: CliRuntimeOptions
): Promise<number> {
  const env = runtime?.env ?? process.env;
  const stdin = runtime?.stdin ?? process.stdin;
  const stdout = runtime?.stdout ?? process.stdout;
  const stderr = runtime?.stderr ?? process.stderr;
  const isTTY = runtime?.isTTY ?? Boolean(process.stdin.isTTY);
  const stderrIsTTY =
    runtime?.stderrIsTTY ?? (runtime?.stderr ? false : Boolean(process.stderr.isTTY));
  const homeDir = runtime?.homeDir;

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`${redactSecrets(err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }

  const wantJson = getBoolFlag(parsed, "json");
  const cmd = parsed.positionals[0]?.toLowerCase() ?? "";
  const canonicalCmd = normalizeAction(cmd);
  const workspaceDir = path.resolve(
    getStringFlag(parsed, "workspace") ??
      getStringFlag(parsed, "home") ??
      env.PERRY_AGENT_HOME ??
      runtime?.cwd ??
      process.cwd()
  );

  const emit = (label: string, result: unknown): void => {
    if (wantJson) {
      const serialized = JSON.stringify(result, null, 2);
      stdout.write(
        `${label === "self_update" ? redactSecrets(serialized) : serialized}\n`
      );
    } else {
      stdout.write(formatHuman(label, result));
    }
  };

  if (!cmd || getBoolFlag(parsed, "help")) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  try {
    // Commands that do NOT require an unlocked vault key first:
    if (canonicalCmd === "doctor") {
      const report = await runDoctor({
        homeDir,
        workspaceDir,
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain,
      });
      emit("doctor", report);
      return 0;
    }

    if (canonicalCmd === "init") {
      const platformsRaw = getStringArrayFlag(parsed, "platforms");
      const validPlatforms = new Set<string>(["antigravity", "claude", "codex"]);
      if (platformsRaw) {
        for (const p of platformsRaw) {
          if (!validPlatforms.has(p)) {
            throw new Error(`Invalid platform "${p}". Expected: antigravity, claude, codex.`);
          }
        }
      }
      const platforms = platformsRaw as PlatformName[] | undefined;
      const shouldInitVault = getBoolFlag(parsed, "init-vault");
      const dryRun = getBoolFlag(parsed, "dry-run");
      const keychain =
        runtime?.keychain ?? createPlatformKeychain(process.platform, env);
      let keyBuf: Buffer | undefined;
      let generatedKey: string | undefined;
      let keychainAvailable = false;
      let storedInKeychain = false;
      if (shouldInitVault && !dryRun) {
        try {
          const existing = await resolveMasterKey({
            env,
            socketPath: runtime?.socketPath,
            keychain: runtime?.keychain,
          });
          keyBuf = existing.key;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.startsWith("No perry-agent master key found.")) {
            throw err;
          }
          generatedKey = generateMasterKey();
          keyBuf = parseMasterKey(generatedKey);
          keychainAvailable = await keychain.isAvailable();
          if (!keychainAvailable && (!isTTY || !stderrIsTTY || wantJson)) {
            keyBuf.fill(0);
            keyBuf = undefined;
            throw new Error(
              "Refusing to initialize vault with a newly generated key because OS keychain is unavailable and the key cannot be safely displayed in non-TTY stderr or --json mode. Configure PERRY_VAULT_KEY or OS keychain and retry."
            );
          }
        }
      }
      try {
        // Install and validate platform adapters FIRST so adapter errors never leave an orphaned vault/key.
        const res = await runInit({
          homeDir,
          workspaceDir,
          assetsDir: getStringFlag(parsed, "assets-dir"),
          perryBin: getStringFlag(parsed, "perry-bin"),
          platforms,
          dryRun,
          initVault: shouldInitVault && !generatedKey,
          key: generatedKey ? undefined : keyBuf,
        });
        if (generatedKey && keyBuf && !dryRun) {
          if (keychainAvailable) {
            try {
              await keychain.set(generatedKey);
              storedInKeychain = true;
            } catch {
              storedInKeychain = false;
            }
          }
          if (!storedInKeychain && (!isTTY || !stderrIsTTY || wantJson)) {
            throw new Error(
              "Refusing to initialize vault with a newly generated key because storing in OS keychain failed and the key cannot be safely displayed in non-TTY stderr or --json mode."
            );
          }
          try {
            await runInit({
              homeDir,
              workspaceDir,
              platforms: [],
              dryRun: false,
              initVault: true,
              key: keyBuf,
            });
          } catch (err) {
            if (storedInKeychain) {
              await keychain.delete().catch(() => {});
            }
            throw err;
          }
          res.vaultInitialized = true;
          if (storedInKeychain) {
            stderr.write(
              "Generated a new master key and stored it in OS keychain.\n"
            );
          } else {
            stderr.write(
              `Generated a new master key. Save it securely in your password manager/keychain.\nStore this key in OS keychain or PERRY_VAULT_KEY: ${generatedKey}\n`
            );
          }
        }
        emit("init", res);
        return 0;
      } finally {
        keyBuf?.fill(0);
      }
    }

    if (canonicalCmd === "upgrade") {
      const res = await runUpgrade({
        homeDir,
        workspaceDir,
        assetsDir: getStringFlag(parsed, "assets-dir"),
        bundleSourcePath: getStringFlag(parsed, "bundle"),
        perryBin: getStringFlag(parsed, "perry-bin"),
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain,
        dryRun: getBoolFlag(parsed, "dry-run"),
      });
      emit("upgrade", res);
      return 0;
    }

    if (canonicalCmd === "self_update" || canonicalCmd === "update") {
      const readOptionalNonEmptyFlag = (
        name: "source" | "ref" | "workspace" | "home"
      ): string | undefined => {
        if (!parsed.flags.has(name)) return undefined;
        const raw = parsed.flags.get(name);
        if (typeof raw !== "string" || raw.trim().length === 0) {
          throw new Error(`Invalid --${name} value: expected a non-empty string.`);
        }
        return raw;
      };
      readOptionalNonEmptyFlag("workspace");
      readOptionalNonEmptyFlag("home");
      const source = readOptionalNonEmptyFlag("source") ?? DEFAULT_SELF_UPDATE_SOURCE;
      const ref = readOptionalNonEmptyFlag("ref") ?? DEFAULT_SELF_UPDATE_REF;
      for (const flag of parsed.flags.keys()) {
        if (!SELF_UPDATE_ALLOWED_FLAGS.has(flag)) {
          throw new Error(`Unknown flag "--${flag}" for self-update.`);
        }
      }
      if (parsed.positionals.length > 1) {
        throw new Error(
          `Unexpected positional argument "${parsed.positionals[1]}" for self-update.`
        );
      }
      const res = await runSelfUpdate({
        workspaceDir,
        source,
        ref,
        dryRun: getBoolFlag(parsed, "dry-run"),
        skipWorkflows: getBoolFlag(parsed, "skip-workflows"),
      });
      emit("self_update", res);
      return 0;
    }

    if (canonicalCmd === "uninstall") {
      const deleteVault = getBoolFlag(parsed, "delete-vault");
      let confirmedDeleteVault = false;
      if (deleteVault) {
        if (!isTTY) {
          throw new Error(
            "Refusing --delete-vault in non-interactive mode. Run from an interactive TTY."
          );
        }
        confirmedDeleteVault = await confirmOnTty(
          `Type "DELETE VAULT" to permanently delete ${path.join(workspaceDir, "vault")}: `,
          "DELETE VAULT",
          stdin,
          stderr
        );
        if (!confirmedDeleteVault) {
          throw new Error("Vault deletion aborted: confirmation phrase did not match.");
        }
      }
      const res = await runUninstall({
        homeDir,
        workspaceDir,
        deleteVault,
        confirmedDeleteVault,
        dryRun: getBoolFlag(parsed, "dry-run"),
      });
      emit("uninstall", res);
      return 0;
    }

    if (canonicalCmd === "sync") {
      const res = await syncWorkspaceRepo(workspaceDir, {
        pull: !getBoolFlag(parsed, "no-pull"),
        push: !getBoolFlag(parsed, "no-push"),
      });
      emit("sync", res);
      return 0;
    }

    if (canonicalCmd === "hook") {
      const sub = normalizeAction(parsed.positionals[1]);
      const platform = (getStringFlag(parsed, "platform") ?? "claude").toLowerCase();

      if (sub === "pre_tool_use" || sub === "pre") {
        let payload: HookInput;
        try {
          const rawStdin = await readAllStdin(stdin);
          const parsedPayload: unknown = rawStdin.trim().length > 0 ? JSON.parse(rawStdin) : {};
          if (
            parsedPayload === null ||
            typeof parsedPayload !== "object" ||
            Array.isArray(parsedPayload)
          ) {
            emitPreToolUseDecision(stdout, platform, {
              decision: "ask",
              reason: "Invalid hook payload JSON (expected object); requiring confirmation.",
            });
            return 0;
          }
          payload = parsedPayload as HookInput;
        } catch {
          emitPreToolUseDecision(stdout, platform, {
            decision: "ask",
            reason: "Malformed hook payload JSON; requiring confirmation.",
          });
          return 0;
        }

        const vaultExists = await isVaultInitialized(workspaceDir);
        let decision: { decision: "allow" | "ask" | "deny"; reason?: string };
        if (!vaultExists) {
          const defaultChecker: Pick<TrustManager, "check"> = {
            check: async (cat) => ({
              mode: DEFAULT_TRUST_POLICIES[cat],
              allowed: DEFAULT_TRUST_POLICIES[cat] === "auto",
            }),
          };
          decision = await evaluateGuardHook(payload, defaultChecker, {
            allowWatcherGrants: false,
          });
        } else {
          try {
            const ctx = await createWorkspaceEngine({
              workspaceDir,
              env,
              socketPath: runtime?.socketPath,
              keychain: runtime?.keychain,
              transcriptRoots: runtime?.transcriptRoots,
            });
            decision = await evaluateGuardHook(payload, ctx.trust);
          } catch {
            // Existing vault is locked or unreadable: never weaken potential user "deny" rules to "allow".
            const lockedChecker: Pick<TrustManager, "check"> = {
              check: async (cat) => {
                const mode = DEFAULT_TRUST_POLICIES[cat] === "deny" ? "deny" : "ask";
                return { mode, allowed: false };
              },
            };
            decision = await evaluateGuardHook(payload, lockedChecker, {
              allowWatcherGrants: false,
            });
          }
        }
        emitPreToolUseDecision(stdout, platform, decision);
        return 0;
      }

      if (sub === "post_tool_use" || sub === "post") {
        let payload: HookInput;
        try {
          const rawStdin = await readAllStdin(stdin);
          const parsedPayload: unknown =
            rawStdin.trim().length > 0 ? JSON.parse(rawStdin) : {};
          if (
            parsedPayload === null ||
            typeof parsedPayload !== "object" ||
            Array.isArray(parsedPayload)
          ) {
            emitPostToolUseResult(stdout, platform, { recorded: false });
            return 0;
          }
          payload = parsedPayload as HookInput;
        } catch {
          emitPostToolUseResult(stdout, platform, { recorded: false });
          return 0;
        }
        if (!(await isVaultInitialized(workspaceDir))) {
          emitPostToolUseResult(stdout, platform, { recorded: false });
          return 0;
        }
        try {
          const ctx = await createWorkspaceEngine({
            workspaceDir,
            env,
            socketPath: runtime?.socketPath,
            keychain: runtime?.keychain,
            transcriptRoots: runtime?.transcriptRoots,
            onWarning: (msg) => {
              stderr.write(`${msg}\n`);
            },
          });
          const res = await handlePostToolUseHook(payload, ctx.trust);
          if (res.recorded) {
            await tryAutoCommit(workspaceDir, env, stderr, shouldAutoCommit(env));
          }
          emitPostToolUseResult(stdout, platform, res);
        } catch (err) {
          if (platform !== "antigravity") throw err;
          stderr.write(`${redactSecrets(err instanceof Error ? err.message : String(err))}\n`);
          emitPostToolUseResult(stdout, platform, { recorded: false });
        }
        return 0;
      }

      throw new Error(`Unknown hook subcommand "${parsed.positionals[1] ?? ""}". Expected pre-tool-use or post-tool-use.`);
    }

    if (canonicalCmd === "unlock") {
      const ttlHours = getNumberFlag(parsed, "ttl-hours") ?? 8;
      let masterKey: string;
      try {
        const resolved = await resolveMasterKey({
          env,
          socketPath: runtime?.socketPath,
          keychain: runtime?.keychain,
        });
        masterKey = `perry_v1_${resolved.key.toString("base64url")}`;
        resolved.key.fill(0);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.startsWith("No perry-agent master key found.")) {
          throw err;
        }
        masterKey = await promptSecretOutOfBand({
          title: "Unlock Perry Vault",
          label: "Master key (perry_v1_...)",
        });
      }
      const keycheckPath = path.join(workspaceDir, "vault", "keycheck.enc");
      const keyBuf = parseMasterKey(masterKey);
      try {
        let blob: Buffer | null = null;
        try {
          blob = await readFile(keycheckPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        }
        if (blob && !verifyKeyCheck(keyBuf, blob)) {
          throw new Error("Master key does not match vault/keycheck.enc.");
        }
      } finally {
        keyBuf.fill(0);
      }
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const handle = await startUnlockAgent(masterKey, {
        socketPath: runtime?.socketPath,
        ttlMs: ttlHours * 60 * 60 * 1000,
        onClose: () => resolveDone(),
      });
      stderr.write(`Perry unlock agent listening on ${handle.socketPath}\n`);
      const onSignal = (): void => {
        void handle.close().finally(resolveDone);
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        await donePromise;
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      return 0;
    }

    if (canonicalCmd === "export") {
      const outPath = parsed.positionals[1] ?? getStringFlag(parsed, "out");
      if (!outPath) throw new Error("Usage: perry export <out.perry>");
      const { key } = await resolveMasterKey({
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain,
      });
      try {
        const passphrase = await promptSecretOutOfBand({
          title: "Export Perry Vault",
          label: "Archive passphrase",
          confirm: true,
        });
        const res = await exportEncryptedArchive(
          path.join(workspaceDir, "vault"),
          key,
          passphrase,
          outPath
        );
        emit("export", res);
        return 0;
      } finally {
        key.fill(0);
      }
    }

    if (canonicalCmd === "import") {
      const inPath = parsed.positionals[1] ?? getStringFlag(parsed, "in");
      if (!inPath) throw new Error("Usage: perry import <in.perry> [--merge|--mode restore|merge]");
      const mergeFlag = getBoolFlag(parsed, "merge");
      const modeFlag = getStringFlag(parsed, "mode");
      if (modeFlag !== undefined && modeFlag !== "restore" && modeFlag !== "merge") {
        throw new Error(`Invalid import mode "${modeFlag}". Expected restore or merge.`);
      }
      if (mergeFlag && modeFlag === "restore") {
        throw new Error("Conflicting flags: cannot combine --merge with --mode restore.");
      }
      const modeRaw = mergeFlag ? "merge" : (modeFlag ?? "restore");
      const { key } = await resolveMasterKey({
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain,
      });
      try {
        const passphrase = await promptSecretOutOfBand({
          title: "Import Perry Vault",
          label: "Archive passphrase",
        });
        const res = await importEncryptedArchive(
          inPath,
          passphrase,
          path.join(workspaceDir, "vault"),
          key,
          { mode: modeRaw }
        );
        emit("import", res);
        return 0;
      } finally {
        key.fill(0);
      }
    }

    if (!VAULT_COMMANDS.has(canonicalCmd)) {
      throw new Error(`Unknown command "${cmd}". Run \`perry --help\` for usage.`);
    }

    // Commands below require an unlocked vault key via resolveMasterKey().
    const ctx = await createWorkspaceEngine({
      workspaceDir,
      env,
      socketPath: runtime?.socketPath,
      keychain: runtime?.keychain,
      transcriptRoots: runtime?.transcriptRoots,
      onWarning: (msg) => {
        stderr.write(`${msg}\n`);
      },
    });
    const { engine, store, trust } = ctx;

    if (canonicalCmd === "mcp") {
      const server = new StdioMcpServer(
        engine,
        {
          input: stdin,
          output: stdout,
          error: stderr,
        },
        {
          readOnly: getBoolFlag(parsed, "read-only"),
          watcherMode: getBoolFlag(parsed, "watcher-mode"),
        }
      );
      server.start();
      await server.waitForClose();
      return 0;
    }

    if (canonicalCmd === "vault") {
      const sub = normalizeAction(parsed.positionals[1]);
      if (sub === "compact") {
        const minRevs = getNumberFlag(parsed, "min-revisions") ?? 20;
        const res = await store.compact(minRevs);
        emit("vault", res);
        return 0;
      }
      throw new Error(`Unknown vault subcommand "${parsed.positionals[1] ?? ""}". Expected compact.`);
    }

    if (canonicalCmd === "run_ritual") {
      const ritual = (parsed.positionals[1] ?? getStringFlag(parsed, "ritual")) as RitualType;
      if (!ritual) throw new Error("Usage: perry run-ritual <morning|evening|weekly|reminders>");
      const engineRaw = getStringFlag(parsed, "engine") ?? "deterministic";
      if (engineRaw !== "claude" && engineRaw !== "codex" && engineRaw !== "deterministic") {
        throw new Error(`Invalid engine "${engineRaw}". Expected claude, codex, or deterministic.`);
      }
      const res = await runRitual(store, trust, ritual, {
        activeEngine: engineRaw,
        invokeHeadless:
          engineRaw !== "deterministic"
            ? createCliHeadlessInvoker({ workspaceDir })
            : undefined,
      });
      if (res.status === "sent" || res.status === "fallback_sent") {
        await tryAutoCommit(workspaceDir, env, stderr, shouldAutoCommit(env));
      }
      emit("run-ritual", res);
      return 0;
    }

    // 1. briefing / session-briefing / session_briefing
    if (canonicalCmd === "briefing" || canonicalCmd === "session_briefing") {
      emit("briefing", await engine.sessionBriefing());
      return 0;
    }

    // 2. profile
    if (canonicalCmd === "profile") {
      const sub = normalizeAction(parsed.positionals[1] || "get");
      if (sub === "get") {
        emit("profile", await engine.profile.get());
        return 0;
      }
      if (sub === "patch") {
        const jsonData = parseJsonFlag(parsed);
        const patch: Record<string, unknown> = { ...jsonData };
        for (const [flag, field] of [
          ["assistant-name", "assistant_name"],
          ["user-name", "user_name"],
          ["language", "language"],
          ["timezone", "timezone"],
          ["tone", "tone"],
          ["daily-rhythm", "daily_rhythm"],
          ["notes", "notes"],
        ] as const) {
          const val = getStringFlag(parsed, flag);
          if (val !== undefined) patch[field] = val;
        }
        const roles = getStringArrayFlag(parsed, "roles");
        if (roles !== undefined) patch.roles = roles;
        emit("profile", await engine.profile.patch(patch));
        return 0;
      }
      throw new Error(`Unknown profile action "${parsed.positionals[1]}"`);
    }

    // 3. onboarding
    if (canonicalCmd === "onboarding") {
      const sub = normalizeAction(parsed.positionals[1] || "status");
      if (sub === "status") {
        emit("onboarding", await engine.onboarding.status());
        return 0;
      }
      if (sub === "record_turn") {
        const d = parseJsonFlag(parsed);
        emit(
          "onboarding",
          await engine.onboarding.record_turn({
            module: String(getStringFlag(parsed, "module") ?? d.module ?? ""),
            question: String(getStringFlag(parsed, "question") ?? d.question ?? ""),
            answer: String(getStringFlag(parsed, "answer") ?? d.answer ?? ""),
            open_branches:
              getStringArrayFlag(parsed, "open-branches") ??
              (d.open_branches as string[] | undefined),
            recorded_at:
              getStringFlag(parsed, "recorded-at") ??
              (d.recorded_at as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "pause") {
        const d = parseJsonFlag(parsed);
        emit(
          "onboarding",
          await engine.onboarding.pause({
            current_module:
              getStringFlag(parsed, "current-module") ??
              (d.current_module as string | undefined),
            open_branches:
              getStringArrayFlag(parsed, "open-branches") ??
              (d.open_branches as string[] | undefined),
            summary: getStringFlag(parsed, "summary") ?? (d.summary as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "complete") {
        const d = parseJsonFlag(parsed);
        emit(
          "onboarding",
          await engine.onboarding.complete({
            summary: getStringFlag(parsed, "summary") ?? (d.summary as string | undefined),
          })
        );
        return 0;
      }
      throw new Error(`Unknown onboarding action "${parsed.positionals[1]}"`);
    }

    // 4. memory
    if (canonicalCmd === "memory") {
      const sub = normalizeAction(parsed.positionals[1] || "search");
      if (sub === "search") {
        const query = getStringFlag(parsed, "query") ?? parsed.positionals[2] ?? "";
        emit(
          "memory",
          await engine.memory.search(query, {
            limit: getNumberFlag(parsed, "limit"),
            sinceMs: getNumberFlag(parsed, "since-ms"),
            tag: getStringFlag(parsed, "tag"),
          })
        );
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        emit(
          "memory",
          await engine.memory.upsert({
            id: getStringFlag(parsed, "id") ?? (d.id as string | undefined),
            topic: String(getStringFlag(parsed, "topic") ?? d.topic ?? ""),
            content: String(getStringFlag(parsed, "content") ?? d.content ?? ""),
            tags: getStringArrayFlag(parsed, "tags") ?? (d.tags as string[] | undefined),
            importance: (getStringFlag(parsed, "importance") ??
              d.importance) as MemoryData["importance"],
            source: getStringFlag(parsed, "source") ?? (d.source as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "forget") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("memory", await engine.memory.forget(id));
        return 0;
      }
      throw new Error(`Unknown memory action "${parsed.positionals[1]}"`);
    }

    // 5. tasks
    if (canonicalCmd === "tasks") {
      const sub = normalizeAction(parsed.positionals[1] || "list");
      if (sub === "list") {
        emit(
          "tasks",
          await engine.tasks.list({
            status: getStringFlag(parsed, "status") as TaskData["status"] | undefined,
            priority: getStringFlag(parsed, "priority") as TaskData["priority"] | undefined,
            project: getStringFlag(parsed, "project"),
            query: getStringFlag(parsed, "query"),
            includeCompleted: getBoolFlag(parsed, "include-completed"),
            limit: getNumberFlag(parsed, "limit"),
          })
        );
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        emit(
          "tasks",
          await engine.tasks.upsert({
            id: getStringFlag(parsed, "id") ?? (d.id as string | undefined),
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            status: (getStringFlag(parsed, "status") ?? d.status) as TaskData["status"] | undefined,
            due_at: getStringFlag(parsed, "due-at") ?? (d.due_at as string | undefined),
            snoozed_until:
              getStringFlag(parsed, "snoozed-until") ??
              (d.snoozed_until as string | undefined),
            priority: (getStringFlag(parsed, "priority") ??
              d.priority) as TaskData["priority"] | undefined,
            project: getStringFlag(parsed, "project") ?? (d.project as string | undefined),
            waiting_on:
              getStringFlag(parsed, "waiting-on") ?? (d.waiting_on as string | undefined),
            notes: getStringFlag(parsed, "notes") ?? (d.notes as string | undefined),
            completed_at:
              getStringFlag(parsed, "completed-at") ??
              (d.completed_at as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "complete") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit(
          "tasks",
          await engine.tasks.complete(id, getStringFlag(parsed, "completed-at"))
        );
        return 0;
      }
      if (sub === "snooze") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        const until =
          getStringFlag(parsed, "until") ??
          getStringFlag(parsed, "snoozed-until") ??
          parsed.positionals[3] ??
          "";
        emit("tasks", await engine.tasks.snooze(id, until));
        return 0;
      }
      throw new Error(`Unknown tasks action "${parsed.positionals[1]}"`);
    }

    // 6. life-tracker / life_tracker
    if (canonicalCmd === "life_tracker") {
      const sub = normalizeAction(parsed.positionals[1] || "summary");
      if (sub === "summary") {
        emit(
          "life-tracker",
          await engine.lifeTracker.summary({
            since: getStringFlag(parsed, "since"),
            until: getStringFlag(parsed, "until"),
            area: getStringFlag(parsed, "area") as LifeLogData["area"] | undefined,
          })
        );
        return 0;
      }
      if (sub === "log") {
        const d = parseJsonFlag(parsed);
        emit(
          "life-tracker",
          await engine.lifeTracker.log({
            id: getStringFlag(parsed, "id") ?? (d.id as string | undefined),
            area: (getStringFlag(parsed, "area") ?? d.area) as LifeLogData["area"],
            date: getStringFlag(parsed, "date") ?? (d.date as string | undefined),
            summary: String(getStringFlag(parsed, "summary") ?? d.summary ?? ""),
            value: getNumberFlag(parsed, "value") ?? (d.value as number | undefined),
            unit: getStringFlag(parsed, "unit") ?? (d.unit as string | undefined),
            goal_id: getStringFlag(parsed, "goal-id") ?? (d.goal_id as string | undefined),
            habit_id: getStringFlag(parsed, "habit-id") ?? (d.habit_id as string | undefined),
            tags: getStringArrayFlag(parsed, "tags") ?? (d.tags as string[] | undefined),
          })
        );
        return 0;
      }
      if (sub === "upsert_goal") {
        const d = parseJsonFlag(parsed);
        emit(
          "life-tracker",
          await engine.lifeTracker.upsert_goal({
            id: getStringFlag(parsed, "id") ?? (d.id as string | undefined),
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            area: (getStringFlag(parsed, "area") ?? d.area) as GoalData["area"],
            status: (getStringFlag(parsed, "status") ?? d.status) as GoalData["status"] | undefined,
            target_date:
              getStringFlag(parsed, "target-date") ?? (d.target_date as string | undefined),
            progress: getNumberFlag(parsed, "progress") ?? (d.progress as number | undefined),
            notes: getStringFlag(parsed, "notes") ?? (d.notes as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "weekly_review") {
        emit(
          "life-tracker",
          await engine.lifeTracker.weekly_review({
            weekEnding: getStringFlag(parsed, "week-ending"),
          })
        );
        return 0;
      }
      throw new Error(`Unknown life-tracker action "${parsed.positionals[1]}"`);
    }

    // 7. research
    if (canonicalCmd === "research") {
      const sub = normalizeAction(parsed.positionals[1] || "list");
      if (sub === "list") {
        emit(
          "research",
          await engine.research.list({
            status: getStringFlag(parsed, "status") as ResearchData["status"] | undefined,
            query: getStringFlag(parsed, "query"),
            limit: getNumberFlag(parsed, "limit"),
          })
        );
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        emit(
          "research",
          await engine.research.upsert({
            id: getStringFlag(parsed, "id") ?? (d.id as string | undefined),
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            status: (getStringFlag(parsed, "status") ??
              d.status) as ResearchData["status"] | undefined,
            query: getStringFlag(parsed, "query") ?? (d.query as string | undefined),
            findings: getStringFlag(parsed, "findings") ?? (d.findings as string | undefined),
            urls: getStringArrayFlag(parsed, "urls") ?? (d.urls as string[] | undefined),
            tags: getStringArrayFlag(parsed, "tags") ?? (d.tags as string[] | undefined),
          })
        );
        return 0;
      }
      if (sub === "archive") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("research", await engine.research.archive(id));
        return 0;
      }
      throw new Error(`Unknown research action "${parsed.positionals[1]}"`);
    }

    // 8. files-index / files_index
    if (canonicalCmd === "files_index") {
      const sub = normalizeAction(parsed.positionals[1] || "search");
      if (sub === "search") {
        const query = getStringFlag(parsed, "query") ?? parsed.positionals[2] ?? "";
        emit(
          "files-index",
          await engine.filesIndex.search(query, {
            tag: getStringFlag(parsed, "tag"),
            limit: getNumberFlag(parsed, "limit"),
          })
        );
        return 0;
      }
      if (sub === "register") {
        const d = parseJsonFlag(parsed);
        emit(
          "files-index",
          await engine.filesIndex.register({
            id: getStringFlag(parsed, "id") ?? (d.id as string | undefined),
            path: String(getStringFlag(parsed, "path") ?? d.path ?? ""),
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            tags: getStringArrayFlag(parsed, "tags") ?? (d.tags as string[] | undefined),
            digest: getStringFlag(parsed, "digest") ?? (d.digest as string | undefined),
            mime_type:
              getStringFlag(parsed, "mime-type") ?? (d.mime_type as string | undefined),
            size_bytes:
              getNumberFlag(parsed, "size-bytes") ?? (d.size_bytes as number | undefined),
            registered_at:
              getStringFlag(parsed, "registered-at") ??
              (d.registered_at as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "remove") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("files-index", await engine.filesIndex.remove(id));
        return 0;
      }
      throw new Error(`Unknown files-index action "${parsed.positionals[1]}"`);
    }

    // 9. comms-snapshot / comms_snapshot
    if (canonicalCmd === "comms_snapshot") {
      const sub = normalizeAction(parsed.positionals[1] || "get");
      if (sub === "get") {
        emit("comms-snapshot", await engine.commsSnapshot.get());
        return 0;
      }
      if (sub === "save") {
        const d = parseJsonFlag(parsed);
        emit(
          "comms-snapshot",
          await engine.commsSnapshot.save({
            captured_at:
              getStringFlag(parsed, "captured-at") ??
              (d.captured_at as string | undefined),
            fresh_until:
              getStringFlag(parsed, "fresh-until") ??
              (d.fresh_until as string | undefined),
            source: getStringFlag(parsed, "source") ?? (d.source as string | undefined),
            inbox_summary:
              getStringFlag(parsed, "inbox-summary") ??
              (d.inbox_summary as string | undefined),
            highlights:
              getStringArrayFlag(parsed, "highlights") ??
              (d.highlights as string[] | undefined),
            meetings: d.meetings as
              | Array<{
                  title: string;
                  start_at: string;
                  end_at?: string;
                  location?: string;
                  attendees?: string[];
                }>
              | undefined,
          })
        );
        return 0;
      }
      throw new Error(`Unknown comms-snapshot action "${parsed.positionals[1]}"`);
    }

    // 10. trust (check, list-policies, tighten ONLY; set --interactive requires TTY/OOB)
    if (canonicalCmd === "trust") {
      const sub = normalizeAction(parsed.positionals[1] || "list_policies");
      if (sub === "list_policies") {
        emit("trust", await engine.trust.list_policies());
        return 0;
      }
      if (sub === "check") {
        const cat = assertCategory(
          getStringFlag(parsed, "category") ?? parsed.positionals[2] ?? ""
        );
        emit("trust", await engine.trust.check(cat));
        return 0;
      }
      if (sub === "tighten") {
        const cat = assertCategory(
          getStringFlag(parsed, "category") ?? parsed.positionals[2] ?? ""
        );
        const mode = assertTrustMode(
          getStringFlag(parsed, "mode") ?? parsed.positionals[3] ?? ""
        );
        const updated = await engine.trust.tighten(cat, mode);
        emit("trust", { category: cat, mode: updated });
        return 0;
      }
      if (sub === "set") {
        if (!getBoolFlag(parsed, "interactive")) {
          throw new Error(
            "Refusing `trust set` without --interactive. Agents may only call `trust tighten`."
          );
        }
        if (!isTTY && !runtime?.outOfBandConfirmed) {
          throw new Error(
            "Refusing `trust set --interactive` in non-interactive mode (requires TTY or out-of-band confirmation)."
          );
        }
        const cat = assertCategory(
          getStringFlag(parsed, "category") ?? parsed.positionals[2] ?? ""
        );
        const mode = assertTrustMode(
          getStringFlag(parsed, "mode") ?? parsed.positionals[3] ?? ""
        );
        if (!runtime?.outOfBandConfirmed) {
          const confirmed = await promptSecretOutOfBand({
            title: `Confirm trust policy change`,
            label: `Type YES to set ${cat} = ${mode}`,
          });
          if (confirmed.trim().toUpperCase() !== "YES") {
            throw new Error("Trust policy change aborted: confirmation was not YES.");
          }
        }
        const updated = await trust.setPolicyOutOfBand(cat, mode);
        emit("trust", { category: cat, mode: updated });
        return 0;
      }
      throw new Error(
        `Unknown or forbidden trust action "${parsed.positionals[1]}". Allowed: list-policies, check, tighten, set --interactive.`
      );
    }

    // 11. approvals
    if (canonicalCmd === "approvals") {
      const sub = normalizeAction(parsed.positionals[1] || "list_pending");
      if (sub === "list_pending") {
        emit("approvals", await engine.approvals.list_pending());
        return 0;
      }
      if (sub === "audit_log") {
        emit("approvals", await engine.approvals.audit_log(getNumberFlag(parsed, "limit")));
        return 0;
      }
      if (sub === "request") {
        const d = parseJsonFlag(parsed);
        const cat = assertCategory(
          String(getStringFlag(parsed, "category") ?? d.category ?? "")
        );
        emit(
          "approvals",
          await engine.approvals.request({
            category: cat,
            action: String(
              getStringFlag(parsed, "operation") ??
                getStringFlag(parsed, "action") ??
                d.action ??
                d.operation ??
                ""
            ),
            target: getStringFlag(parsed, "target") ?? (d.target as string | undefined),
            preview: String(getStringFlag(parsed, "preview") ?? d.preview ?? ""),
            impact: getStringFlag(parsed, "impact") ?? (d.impact as string | undefined),
            platform: getStringFlag(parsed, "platform") ?? (d.platform as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "record_outcome") {
        const d = parseJsonFlag(parsed);
        const approvalId = String(
          getStringFlag(parsed, "approval-id") ??
            getStringFlag(parsed, "id") ??
            parsed.positionals[2] ??
            d.approval_id ??
            ""
        );
        const outcome = String(
          getStringFlag(parsed, "outcome") ?? parsed.positionals[3] ?? d.outcome ?? ""
        ) as ApprovalOutcome;
        const note = getStringFlag(parsed, "note") ?? (d.note as string | undefined);
        emit(
          "approvals",
          await engine.approvals.record_outcome(approvalId, outcome, note)
        );
        return 0;
      }
      throw new Error(`Unknown approvals action "${parsed.positionals[1]}"`);
    }

    // 12. handoff
    if (canonicalCmd === "handoff") {
      const sub = normalizeAction(parsed.positionals[1] || "latest");
      if (sub === "latest") {
        emit("handoff", await engine.handoff.latest());
        return 0;
      }
      if (sub === "save") {
        const d = parseJsonFlag(parsed);
        emit(
          "handoff",
          await engine.handoff.save({
            summary: String(getStringFlag(parsed, "summary") ?? d.summary ?? ""),
            platform: String(getStringFlag(parsed, "platform") ?? d.platform ?? ""),
            workspace:
              getStringFlag(parsed, "workspace") ?? (d.workspace as string | undefined),
            next_steps:
              getStringArrayFlag(parsed, "next-steps") ??
              (d.next_steps as string[] | undefined),
            open_questions:
              getStringArrayFlag(parsed, "open-questions") ??
              (d.open_questions as string[] | undefined),
            created_at:
              getStringFlag(parsed, "created-at") ?? (d.created_at as string | undefined),
          })
        );
        return 0;
      }
      throw new Error(`Unknown handoff action "${parsed.positionals[1]}"`);
    }

    // 13. transcripts
    if (canonicalCmd === "transcripts") {
      const sub = normalizeAction(parsed.positionals[1] || "search");
      if (sub === "sync") {
        if (getBoolFlag(parsed, "purge-source")) {
          throw new Error(
            "Refusing --purge-source on `transcripts sync`. Use `perry transcripts archive --purge-source` in an interactive TTY."
          );
        }
        emit(
          "transcripts",
          await engine.transcripts.sync({
            scope: getStringFlag(parsed, "scope") as "perry-only" | "all" | undefined,
            approvedPersonalDirs: getStringArrayFlag(parsed, "approved-personal-dirs"),
            sinceMs: getNumberFlag(parsed, "since-ms"),
          })
        );
        return 0;
      }
      if (sub === "archive") {
        const wantPurge = getBoolFlag(parsed, "purge-source");
        let confirmedPurge = false;
        if (wantPurge) {
          if (!isTTY) {
            throw new Error(
              "Refusing --purge-source in non-interactive mode. Run `perry transcripts archive --purge-source` from an interactive TTY."
            );
          }
          confirmedPurge = await confirmOnTty(
            'Type "DELETE" to permanently delete synced source transcript files: ',
            "DELETE",
            stdin,
            stderr
          );
          if (!confirmedPurge) {
            throw new Error("Transcript purge aborted: confirmation phrase did not match.");
          }
        }
        const res = await syncHostTranscripts(store, {
          roots: runtime?.transcriptRoots,
          scope: getStringFlag(parsed, "scope") as "perry-only" | "all" | undefined,
          approvedPersonalDirs: getStringArrayFlag(parsed, "approved-personal-dirs"),
          sinceMs: getNumberFlag(parsed, "since-ms"),
          purgeSource: wantPurge,
          confirmedPurge,
        });
        emit("transcripts", res);
        return 0;
      }
      if (sub === "search") {
        const query = getStringFlag(parsed, "query") ?? parsed.positionals[2] ?? "";
        emit(
          "transcripts",
          await engine.transcripts.search(query, {
            platform: getStringFlag(parsed, "platform") as TranscriptPlatform | undefined,
            limit: getNumberFlag(parsed, "limit"),
          })
        );
        return 0;
      }
      if (sub === "get_digest") {
        const sessionId = getStringFlag(parsed, "session-id") ?? parsed.positionals[2] ?? "";
        const platform = getStringFlag(parsed, "platform") as
          | TranscriptPlatform
          | undefined;
        emit("transcripts", await engine.transcripts.get_digest(sessionId, platform));
        return 0;
      }
      throw new Error(`Unknown transcripts action "${parsed.positionals[1]}"`);
    }

    // 14. notify
    if (canonicalCmd === "notify") {
      const title = getStringFlag(parsed, "title") ?? parsed.positionals[1] ?? "";
      const body = getStringFlag(parsed, "body") ?? parsed.positionals[2] ?? "";
      if (!title || !body) {
        throw new Error("Usage: perry notify --title <title> --body <body>");
      }
      emit("notify", await engine.notify({ title, body }));
      return 0;
    }

    // 15. schedule
    if (canonicalCmd === "schedule") {
      const sub = normalizeAction(parsed.positionals[1] || "get");
      if (sub === "get") {
        emit("schedule", await engine.schedule.get());
        return 0;
      }
      if (sub === "update") {
        const d = parseJsonFlag(parsed);
        const enabledRaw = getStringArrayFlag(parsed, "enabled-rituals");
        const connectorsRaw = getStringArrayFlag(parsed, "approved-background-connectors");
        const patch: Record<string, unknown> = { ...d };
        for (const [flag, field] of [
          ["timezone", "timezone"],
          ["morning-time", "morning_time"],
          ["evening-time", "evening_time"],
          ["weekly-time", "weekly_time"],
          ["quiet-hours-start", "quiet_hours_start"],
          ["quiet-hours-end", "quiet_hours_end"],
        ] as const) {
          const val = getStringFlag(parsed, flag);
          if (val !== undefined) patch[field] = val;
        }
        const weeklyDay = getNumberFlag(parsed, "weekly-day");
        if (weeklyDay !== undefined) patch.weekly_day = weeklyDay;
        const maxPerHour = getNumberFlag(parsed, "max-notifications-per-hour");
        if (maxPerHour !== undefined) patch.max_notifications_per_hour = maxPerHour;
        if (enabledRaw !== undefined) patch.enabled_rituals = enabledRaw;
        if (connectorsRaw !== undefined) patch.approved_background_connectors = connectorsRaw;
        const sidecarEnabled = getOptionalBoolFlag(parsed, "sidecar-enabled");
        if (sidecarEnabled !== undefined) {
          patch.sidecar_enabled = sidecarEnabled;
        }
        if (
          Object.hasOwn(patch, "approved_background_connectors") ||
          Object.hasOwn(patch, "sidecar_enabled")
        ) {
          if (!getBoolFlag(parsed, "interactive")) {
            throw new Error(
              "Refusing to modify approved_background_connectors or sidecar_enabled without --interactive."
            );
          }
          if (!isTTY && !runtime?.outOfBandConfirmed) {
            throw new Error(
              "Refusing `schedule update --interactive` in non-interactive mode (requires TTY or out-of-band confirmation)."
            );
          }
          if (!runtime?.outOfBandConfirmed) {
            const confirmed = await promptSecretOutOfBand({
              title: "Confirm background schedule change",
              label: "Type YES to update approved_background_connectors/sidecar_enabled",
            });
            if (confirmed.trim().toUpperCase() !== "YES") {
              throw new Error("Schedule update aborted: confirmation was not YES.");
            }
          }
        }
        emit("schedule", await engine.schedule.update(patch));
        return 0;
      }
      if (sub === "record_run") {
        const d = parseJsonFlag(parsed);
        const fallbackUsed = getOptionalBoolFlag(parsed, "fallback-used");
        emit(
          "schedule",
          await engine.schedule.record_run({
            ritual_type: (getStringFlag(parsed, "ritual-type") ??
              d.ritual_type) as RitualType,
            local_date: String(getStringFlag(parsed, "local-date") ?? d.local_date ?? ""),
            status: (getStringFlag(parsed, "status") ?? d.status) as RitualRunData["status"],
            summary: getStringFlag(parsed, "summary") ?? (d.summary as string | undefined),
            delivered_via:
              getStringFlag(parsed, "delivered-via") ??
              (d.delivered_via as string | undefined),
            fallback_used:
              fallbackUsed !== undefined
                ? fallbackUsed
                : (d.fallback_used as boolean | undefined),
            ran_at: getStringFlag(parsed, "ran-at") ?? (d.ran_at as string | undefined),
          })
        );
        return 0;
      }
      if (sub === "list_runs") {
        emit(
          "schedule",
          await engine.schedule.list_runs({
            ritual_type: getStringFlag(parsed, "ritual-type") as RitualType | undefined,
            local_date: getStringFlag(parsed, "local-date"),
            limit: getNumberFlag(parsed, "limit"),
          })
        );
        return 0;
      }
      if (sub === "apply") {
        const platform = (getStringFlag(parsed, "platform") ??
          process.platform) as NodeJS.Platform;
        const res = await applyLocalSchedules(store, {
          platform,
          dryRun: getBoolFlag(parsed, "dry-run"),
          configRoot: getStringFlag(parsed, "config-root"),
          perryBin: getStringFlag(parsed, "perry-bin"),
          workspaceDir,
        });
        emit("schedule", res);
        return 0;
      }
      throw new Error(`Unknown schedule action "${parsed.positionals[1]}"`);
    }

    // 16. watchers
    if (canonicalCmd === "watchers") {
      const sub = normalizeAction(parsed.positionals[1] || "list");
      if (sub === "list") {
        const sourceKind = parsed.flags.has("source")
          ? assertWatcherSourceKind(getStringFlag(parsed, "source") ?? "")
          : undefined;
        emit(
          "watchers",
          await engine.watchers.list({
            enabled_only: getBoolFlag(parsed, "enabled-only"),
            ...(sourceKind !== undefined ? { source_kind: sourceKind } : {}),
          })
        );
        return 0;
      }
      if (sub === "get") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.get(id));
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        const input = parseWatcherUpsertPayload(d);
        emit(
          "watchers",
          await engine.watchers.upsert(input, { allowAutoAct: false })
        );
        return 0;
      }
      if (sub === "set_mode") {
        const d = parseJsonFlag(parsed);
        assertAllowedKeys(d, WATCHER_SET_MODE_ALLOWED_KEYS, "watchers.set_mode");
        const dataId = optionalJsonString(d, "id", "watchers.set_mode");
        const dataMode = optionalJsonString(d, "action_mode", "watchers.set_mode");
        optionalJsonBoolean(d, "confirmed_auto_act", "watchers.set_mode");
        const autoAction =
          d.auto_action !== undefined
            ? parseWatcherAutoAction(d.auto_action, "watchers.set_mode.auto_action")
            : undefined;
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? dataId ?? "";
        const mode = assertWatcherActionMode(
          parsed.positionals[3] ?? dataMode ?? ""
        );
        if (mode === "auto_act") {
          if (
            autoAction &&
            (autoAction.category as string | undefined) === "payments"
          ) {
            throw new Error(
              'auto_act is permanently forbidden for category "payments"'
            );
          }
          if (!getBoolFlag(parsed, "interactive")) {
            throw new Error(
              "Refusing `watchers set-mode <id> auto_act` without --interactive. Enabling auto_act via non-interactive CLI is forbidden."
            );
          }
          if (!isTTY && !runtime?.outOfBandConfirmed) {
            throw new Error(
              "Refusing `watchers set-mode <id> auto_act --interactive` in non-interactive mode (requires TTY or out-of-band confirmation)."
            );
          }
          const existing = await engine.watchers.get(id);
          const validatedAutoAction = sanitizeAutoActionFields(
            autoAction,
            existing.watcher.auto_action
          );
          if (!runtime?.outOfBandConfirmed) {
            const promptSecret = runtime?.promptSecret ?? promptSecretOutOfBand;
            const toolsSummary =
              validatedAutoAction.allowed_tools &&
              validatedAutoAction.allowed_tools.length > 0
                ? validatedAutoAction.allowed_tools.join(", ")
                : `(ALL tools in category ${JSON.stringify(validatedAutoAction.category)})`;
            const scopeLabel = [
              `Type YES to enable auto_act for watcher "${existing.watcher.title}" (${id})`,
              `category=${validatedAutoAction.category}`,
              `target_scope=${JSON.stringify(validatedAutoAction.target_scope)}`,
              `instruction=${JSON.stringify(validatedAutoAction.instruction)}`,
              `allowed_tools=[${toolsSummary}]`,
              `max_actions_per_hour=${validatedAutoAction.max_actions_per_hour}`,
            ].join(" | ");
            const confirmed = await promptSecret({
              title: "Confirm watcher auto_act activation",
              label: scopeLabel,
            });
            if (confirmed.trim().toUpperCase() !== "YES") {
              throw new Error(
                "Watcher auto_act change aborted: confirmation was not YES."
              );
            }
          }
        }
        emit(
          "watchers",
          await engine.watchers.set_mode(
            {
              id,
              action_mode: mode,
              ...(autoAction !== undefined ? { auto_action: autoAction } : {}),
              confirmed_auto_act: mode === "auto_act",
            },
            {
              allowAutoAct: mode === "auto_act",
              ...(mode === "auto_act" ? { approvedVia: "cli_tty" as const } : {}),
            }
          )
        );
        return 0;
      }
      if (sub === "pause") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.pause(id));
        return 0;
      }
      if (sub === "resume") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.resume(id));
        return 0;
      }
      if (sub === "delete") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.delete(id));
        return 0;
      }
      if (sub === "due") {
        const platform = parsed.flags.has("platform")
          ? assertWatcherPlatform(getStringFlag(parsed, "platform") ?? "")
          : undefined;
        const sourceKind = parsed.flags.has("source")
          ? assertWatcherSourceKind(getStringFlag(parsed, "source") ?? "")
          : undefined;
        const watcherId = parsed.flags.has("id")
          ? (getStringFlag(parsed, "id") ?? "")
          : undefined;
        emit(
          "watchers",
          await engine.watchers.due({
            ...(platform !== undefined ? { platform } : {}),
            ...(sourceKind !== undefined ? { source_kind: sourceKind } : {}),
            ...(getBoolFlag(parsed, "event-only") ? { event_only: true } : {}),
            ...(getBoolFlag(parsed, "include-event-covered")
              ? { include_event_covered: true }
              : {}),
            ...(watcherId !== undefined ? { watcher_id: watcherId } : {}),
          })
        );
        return 0;
      }
      if (sub === "can_auto_act") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.can_auto_act(id));
        return 0;
      }
      if (sub === "record_check") {
        const d = parseJsonFlag(parsed);
        const input = parseWatcherRecordCheckPayload(d);
        emit("watchers", await engine.watchers.record_check(input));
        return 0;
      }
      if (sub === "ack_deferred") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        const hashes = parsed.flags.has("hashes")
          ? getStringArrayFlag(parsed, "hashes")
          : undefined;
        if (parsed.flags.has("hashes") && (!hashes || hashes.length === 0)) {
          throw new Error(
            "Invalid --hashes value: expected one or more comma-separated SHA-256 hashes."
          );
        }
        emit("watchers", await engine.watchers.ack_deferred(id, hashes));
        return 0;
      }
      if (sub === "flush_deferred") {
        const res = await flushDeferredWatcherAlerts(store, trust);
        if (res.written) {
          await tryAutoCommit(workspaceDir, env, stderr, shouldAutoCommit(env));
        }
        emit("watchers", res);
        return 0;
      }
      if (sub === "gate") {
        const platform = parsed.flags.has("platform")
          ? assertWatcherPlatform(getStringFlag(parsed, "platform") ?? "")
          : "antigravity";
        let watcherId: string | undefined;
        if (parsed.flags.has("id")) {
          const rawId = getStringFlag(parsed, "id");
          if (typeof rawId !== "string" || rawId.trim().length === 0) {
            throw new Error(
              "Invalid --id value: expected a valid watcher UUID."
            );
          }
          watcherId = rawId.trim();
        }
        let model = "flash_lite";
        if (parsed.flags.has("model")) {
          const rawModel = getStringFlag(parsed, "model");
          if (typeof rawModel !== "string" || !SAFE_GATE_MODEL_REGEX.test(rawModel)) {
            throw new Error(
              `Invalid --model "${String(rawModel ?? "")}": expected 1-64 chars [A-Za-z0-9._-] without leading '-'.`
            );
          }
          model = rawModel;
        }
        let agentapiBin = "agentapi";
        if (parsed.flags.has("agentapi-bin")) {
          const rawBin = getStringFlag(parsed, "agentapi-bin");
          const trimmedBin = typeof rawBin === "string" ? rawBin.trim() : "";
          if (
            typeof rawBin !== "string" ||
            trimmedBin.length === 0 ||
            /[\x00-\x1f\x7f]/.test(rawBin) ||
            trimmedBin.startsWith("-")
          ) {
            throw new Error(
              "Invalid --agentapi-bin: must be non-empty without control characters or leading '-'."
            );
          }
          agentapiBin = trimmedBin;
        }
        const runAgentApi = getBoolFlag(parsed, "run-agentapi");

        const dueResult = await engine.watchers.due({
          platform,
          ...(watcherId !== undefined ? { watcher_id: watcherId } : {}),
        });
        const dueIds = dueResult.due.map((w) => w.id);
        const deferredCount = dueResult.deferred_ready.length;

        if (dueIds.length === 0 && deferredCount === 0) {
          if (wantJson) {
            stdout.write(
              `${JSON.stringify({
                should_wake: false,
                due_ids: [],
                deferred_count: 0,
              })}\n`
            );
          }
          return 0;
        }

        const sanitizeGateTitle = (raw: string): string =>
          raw
            .replace(/[\x00-\x1f\x7f\r\n]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120)
            .trimEnd();
        const promptParts: string[] = [];
        if (dueResult.due.length > 0) {
          const items = JSON.stringify(
            dueResult.due.map((w) => ({
              id: w.id,
              title: sanitizeGateTitle(w.watcher.title),
            }))
          );
          promptParts.push(
            `Check only these due Perry watchers (JSON data): ${items}.`
          );
        }
        if (deferredCount > 0) {
          promptParts.push(
            `There ${deferredCount === 1 ? "is 1 deferred watcher alert" : `are ${deferredCount} deferred watcher alerts`} ready to surface.`
          );
        }
        if (dueResult.in_quiet_hours) {
          promptParts.push(
            'Quiet hours are active right now: do NOT send user-facing notifications; record status: "deferred_quiet" with any alerts in deferred_alerts.'
          );
        }
        promptParts.push(
          'If nothing new happened, record status: "ok_silent" (Silence-on-Git), stay silent, never post bare "ok", and send zero messages.',
          "For any auto_act watcher, call perry_watchers (can_auto_act) before taking any action and log executed_actions[] via perry_watchers (record_check)."
        );
        const prompt = promptParts.join(" ");

        if (!runAgentApi) {
          if (wantJson) {
            stdout.write(
              `${JSON.stringify({
                should_wake: true,
                due_ids: dueIds,
                deferred_count: deferredCount,
                prompt,
              })}\n`
            );
          } else {
            stdout.write(`${prompt}\n`);
          }
          return 0;
        }

        try {
          await execFileAsync(
            agentapiBin,
            ["new-conversation", `--model=${model}`, "--", prompt],
            { timeout: 30_000, windowsHide: true }
          );
        } catch (err) {
          const execErr = err as {
            stderr?: string | Buffer;
            code?: unknown;
            message?: string;
          };
          const errStderr =
            typeof execErr.stderr === "string"
              ? execErr.stderr.trim()
              : Buffer.isBuffer(execErr.stderr)
                ? execErr.stderr.toString("utf8").trim()
                : "";
          stderr.write(
            `${redactSecrets(errStderr || execErr.message || String(err))}\n`
          );
          return typeof execErr.code === "number" && execErr.code > 0
            ? execErr.code
            : 1;
        }
        return 0;
      }
      if (sub === "render_setup") {
        const platform = assertWatcherPlatform(
          getStringFlag(parsed, "platform") ?? ""
        );
        let watcherId: string | undefined;
        if (parsed.flags.has("id")) {
          const rawId = getStringFlag(parsed, "id");
          if (typeof rawId !== "string" || rawId.trim().length === 0) {
            throw new Error(
              "Invalid --id value: expected a valid watcher UUID."
            );
          }
          watcherId = rawId.trim();
        } else {
          watcherId = parsed.positionals[2];
        }
        emit(
          "watchers",
          await engine.watchers.render_setup(platform, watcherId, {
            workspaceDir,
          })
        );
        return 0;
      }
      throw new Error(`Unknown watchers action "${parsed.positionals[1]}"`);
    }

    throw new Error(`Unknown command "${cmd}". Run \`perry --help\` for usage.`);
  } catch (err) {
    stderr.write(`${redactSecrets(err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }
}
