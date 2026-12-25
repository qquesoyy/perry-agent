import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  TRUST_CATEGORIES,
  type DeferredBriefingAlert,
  type DeferredWatcherAlert,
  type ProfileData,
  type ScheduleConfig,
  type TranscriptPlatform,
  type TrustCategory,
  type WatcherActionMode,
  type WatcherAutoAction,
  type WatcherData,
  type WatcherSourceKind,
  type WatcherStateData,
  type WatcherStatus,
  type WatcherTriggerMode,
  type WatcherUrgency,
  type WatcherWithState,
} from "../types.js";
import type { VaultStore } from "../vault/store.js";
import { isWithinQuietHours } from "../proactive/notifier.js";
import {
  buildHeadlessAllowlist,
  formatAntigravityAccessGrant,
  hasPaymentToolPattern,
  isPerryToolName,
} from "../proactive/allowlist.js";
import {
  countActiveWatcherGrants,
  issueWatcherGrant,
  resolveWatcherGrantsDir,
} from "../security/watcher-grants.js";
import { DEFAULT_SCHEDULE_CONFIG, getLocalDateAndTime } from "./briefing.js";
import type { TrustManager } from "./trust.js";

export const WATCHER_DEFAULT_INTERVAL_MINUTES = 15;
export const WATCHER_MIN_INTERVAL_MINUTES = 5;
export const WATCHER_MAX_INTERVAL_MINUTES = 1440;
export const WATCHER_HASH_LIMIT = 500;
export const WATCHER_DEFERRED_ALERT_LIMIT = 50;
export const WATCHER_DEFAULT_MAX_ACTIONS_PER_HOUR = 5;
export const WATCHER_MIN_MAX_ACTIONS_PER_HOUR = 1;
export const WATCHER_MAX_MAX_ACTIONS_PER_HOUR = 20;
export const WATCHER_MAX_ERROR_LENGTH = 300;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_PLATFORM_INTERVAL_MINUTES = 15;
const MAX_NOTIFIED_COUNT_PER_CHECK = 100;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const SAFE_TIMEZONE_REGEX = /^[A-Za-z0-9_+\-/]+$/;
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SECRET_TOKEN_RE = /perry_v1_[A-Za-z0-9_-]+/g;

const VALID_SOURCE_KINDS = new Set<WatcherSourceKind>([
  "calendar",
  "email",
  "web",
  "github",
  "tasks",
  "custom",
]);
const VALID_TRIGGER_MODES = new Set<WatcherTriggerMode>([
  "auto",
  "event",
  "schedule",
]);
const VALID_URGENCIES = new Set<WatcherUrgency>(["normal", "urgent"]);
const VALID_ACTION_MODES = new Set<WatcherActionMode>([
  "notify_only",
  "auto_act",
]);
const VALID_STATUSES = new Set<WatcherStatus>([
  "ok_silent",
  "notified",
  "auto_acted",
  "deferred_quiet",
  "rate_limited",
  "error",
]);
const VALID_CATEGORIES = new Set<string>(TRUST_CATEGORIES);
const VALID_PLATFORMS = new Set<TranscriptPlatform>([
  "antigravity",
  "claude",
  "codex",
]);

export interface WatcherAutoActionInput {
  category?: Exclude<TrustCategory, "payments">;
  instruction?: string;
  target_scope?: string;
  allowed_tools?: string[];
  max_actions_per_hour?: number;
  notify_on_action?: boolean;
}

export interface WatcherUpsertInput {
  id?: string;
  title: string;
  enabled?: boolean;
  source_kind: WatcherSourceKind;
  condition: string;
  trigger_mode?: WatcherTriggerMode;
  interval_minutes?: number;
  active_hours?: { start: string; end: string };
  urgency?: WatcherUrgency;
  action_mode?: WatcherActionMode;
  suggested_action?: string;
  auto_action?: WatcherAutoActionInput;
  confirmed_auto_act?: boolean;
  seed_seen_keys?: string[];
}

export interface WatcherSetModeInput {
  id: string;
  action_mode: WatcherActionMode;
  auto_action?: WatcherAutoActionInput;
  confirmed_auto_act?: boolean;
}

export interface WatcherDueInput {
  now?: Date | string;
  platform?: TranscriptPlatform;
  source_kind?: WatcherSourceKind;
  event_only?: boolean;
  include_event_covered?: boolean;
  watcher_id?: string;
}

export interface WatcherDeferredAlertInput {
  item_key: string;
  title: string;
  summary: string;
  suggested_action?: string;
  urgency?: WatcherUrgency;
  detected_at?: string;
}

export interface WatcherExecutedActionInput {
  status: "executed" | "failed";
  target: string;
  preview: string;
  item_key?: string;
  executed_at?: string;
  note?: string;
}

export interface WatcherRecordCheckInput {
  id: string;
  status: WatcherStatus;
  new_seen_keys?: string[];
  deferred_alerts?: WatcherDeferredAlertInput[];
  notified_count?: number;
  executed_actions?: WatcherExecutedActionInput[];
  error?: string;
  checked_at?: string;
  force_touch_checked_at?: boolean;
}

export interface WatcherRecordCheckResult {
  written: boolean;
  audit_warnings?: string[];
  state: WatcherStateData;
}

export interface WatcherCanAutoActResult {
  allowed: boolean;
  reason?: string;
  remaining_this_hour: number;
  category?: Exclude<TrustCategory, "payments">;
  target_scope?: string;
  instruction?: string;
  grant_expires_at?: string;
}

export interface WatcherRenderSetupResult {
  strategy: "event" | "schedule" | "hybrid";
  instructions: string;
  prompt: string;
  recommended_interval_minutes: number;
  sidecar?: Record<string, unknown>;
  warnings?: string[];
}

export interface WatcherFlushInput {
  now?: Date;
  notify?: (
    title: string,
    body: string,
    opts?: {
      schedule?: ScheduleConfig;
      now?: Date;
      recentSentTimestampsMs?: number[];
    }
  ) => Promise<{ sent: boolean; reason?: "quiet_hours" | "rate_limited" }>;
  recentSentTimestampsMs?: number[];
}

export interface WatcherFlushResult {
  sent: number;
  deferred: number;
  reason?: "quiet_hours" | "rate_limited";
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDetectedAt(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (aFinite !== bFinite) return aFinite ? 1 : -1;
  if (aFinite && aMs !== bMs) return aMs - bMs;
  return compareLex(a, b);
}

function assertEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  label: string
): T {
  if (typeof value !== "string" || !allowed.has(value as T)) {
    throw new Error(
      `Invalid ${label}: "${String(value)}". Expected one of: ${[...allowed].join(", ")}`
    );
  }
  return value as T;
}

function assertUuid(value: unknown, label = "watcher id"): string {
  if (typeof value !== "string" || !UUID_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: must be a valid UUID`);
  }
  return value;
}

function assertNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function parseHhMmToMinutes(value: string, label: string): number {
  if (typeof value !== "string" || !HH_MM_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: expected HH:MM (24-hour)`);
  }
  const [hourStr, minStr] = value.split(":");
  return Number(hourStr) * 60 + Number(minStr);
}

function validateActiveHours(
  hours: { start: string; end: string }
): { start: string; end: string } {
  if (typeof hours !== "object" || hours === null || Array.isArray(hours)) {
    throw new Error("Invalid active_hours: expected { start, end }");
  }
  parseHhMmToMinutes(hours.start, "active_hours.start");
  parseHhMmToMinutes(hours.end, "active_hours.end");
  return { start: hours.start, end: hours.end };
}

function isWithinActiveHours(
  now: Date,
  activeHours: { start: string; end: string },
  timezone?: string
): boolean {
  const startMin = parseHhMmToMinutes(activeHours.start, "active_hours.start");
  const endMin = parseHhMmToMinutes(activeHours.end, "active_hours.end");
  if (startMin === endMin) return true;
  const { localTime } = getLocalDateAndTime(now, timezone);
  const currentMin = parseHhMmToMinutes(localTime, "localTime");
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

function parseExactToolList(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error("Invalid allowed_tools: expected array of exact tool names");
  }
  if (raw.length === 0) {
    throw new Error(
      "allowed_tools cannot be empty; provide a narrow non-empty list of exact tool names or omit allowed_tools"
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("Invalid allowed_tools entry: expected string");
    }
    const trimmed = item.trim();
    if (
      trimmed.length === 0 ||
      trimmed !== item ||
      trimmed.includes("*") ||
      trimmed.includes("?") ||
      !SAFE_TOOL_NAME_RE.test(trimmed)
    ) {
      throw new Error(
        `Invalid or wildcard tool name in allowed_tools: "${item}"`
      );
    }
    if (isPerryToolName(trimmed)) {
      throw new Error(
        `Perry control tool is forbidden in auto_action.allowed_tools: "${trimmed}"`
      );
    }
    if (hasPaymentToolPattern(trimmed)) {
      throw new Error(
        `Payment tool is forbidden in auto_action.allowed_tools: "${trimmed}"`
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sameStringSet(a?: string[], b?: string[]): boolean {
  const setA = new Set(a ?? []);
  const setB = new Set(b ?? []);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

function assertBoundedInt(
  value: unknown,
  min: number,
  max: number,
  label: string
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`Invalid ${label}: expected integer ${min}..${max}`);
  }
  return value;
}

function sanitizeLastError(raw: string): string | undefined {
  const cleaned = raw
    .replace(SECRET_TOKEN_RE, "[REDACTED]")
    .trim()
    .slice(0, WATCHER_MAX_ERROR_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function hashWatcherItemKey(
  sourceKind: WatcherSourceKind,
  itemKey: string
): string {
  assertEnum(sourceKind, VALID_SOURCE_KINDS, "source_kind");
  const normalized = assertNonEmpty(itemKey, "item_key");
  return createHash("sha256")
    .update(`${sourceKind}|${normalized}`, "utf8")
    .digest("hex");
}

function defaultState(watcherId: string): WatcherStateData {
  return {
    watcher_id: watcherId,
    last_status: "ok_silent",
    seen_hashes: [],
    acked_deferred_hashes: [],
    deferred_alerts: [],
    recent_action_timestamps_ms: [],
    recent_notification_timestamps_ms: [],
  };
}

function normalizeState(
  watcherId: string,
  raw: WatcherStateData | undefined
): WatcherStateData {
  if (!raw) return defaultState(watcherId);
  return {
    watcher_id: watcherId,
    ...(raw.last_checked_at !== undefined
      ? { last_checked_at: raw.last_checked_at }
      : {}),
    last_status: raw.last_status ?? "ok_silent",
    seen_hashes: Array.isArray(raw.seen_hashes) ? [...raw.seen_hashes] : [],
    acked_deferred_hashes: Array.isArray(raw.acked_deferred_hashes)
      ? [...raw.acked_deferred_hashes]
      : [],
    deferred_alerts: Array.isArray(raw.deferred_alerts)
      ? raw.deferred_alerts.map((a) => ({ ...a }))
      : [],
    recent_action_timestamps_ms: Array.isArray(raw.recent_action_timestamps_ms)
      ? [...raw.recent_action_timestamps_ms]
      : [],
    recent_notification_timestamps_ms: Array.isArray(
      raw.recent_notification_timestamps_ms
    )
      ? [...raw.recent_notification_timestamps_ms]
      : [],
    ...(raw.last_error !== undefined ? { last_error: raw.last_error } : {}),
  };
}

function appendUniqueHashes(
  existing: string[],
  additions: string[],
  limit: number
): { hashes: string[]; addedCount: number } {
  const seen = new Set(existing);
  const out = [...existing];
  let addedCount = 0;
  for (const hash of additions) {
    if (!seen.has(hash)) {
      seen.add(hash);
      out.push(hash);
      addedCount += 1;
    }
  }
  return {
    hashes: out.length > limit ? out.slice(-limit) : out,
    addedCount,
  };
}

function pruneTimestamps24h(timestamps: number[], refMs: number): number[] {
  const unique = new Set<number>();
  let maxMs = refMs;
  for (const ts of timestamps) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > maxMs) {
      maxMs = ts;
    }
  }
  for (const ts of timestamps) {
    if (
      typeof ts === "number" &&
      Number.isFinite(ts) &&
      ts >= 0 &&
      ts <= maxMs &&
      maxMs - ts <= DAY_MS
    ) {
      unique.add(ts);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export function pushUniqueTimestamp(
  timestamps: number[],
  candidateMs: number
): number {
  const existing = new Set(timestamps);
  let ts = candidateMs;
  while (existing.has(ts) && ts > 0) {
    ts -= 1;
  }
  timestamps.push(ts);
  return ts;
}

function countInLastHour(timestamps: number[], nowMs: number): number {
  const unique = new Set<number>();
  for (const ts of timestamps) {
    if (
      typeof ts === "number" &&
      Number.isFinite(ts) &&
      ts >= 0 &&
      ts <= nowMs &&
      nowMs - ts < HOUR_MS
    ) {
      unique.add(ts);
    }
  }
  return unique.size;
}

function isNativeEventCovered(
  platform: TranscriptPlatform | undefined,
  sourceKind: WatcherSourceKind
): boolean {
  if (platform === "codex") {
    return sourceKind === "email" || sourceKind === "github";
  }
  if (platform === "claude") {
    return sourceKind === "github";
  }
  return false;
}

function parseDateArg(value: Date | string | undefined, label: string): Date {
  if (value === undefined) return new Date();
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new Error(`Invalid ${label}: invalid Date`);
    }
    return value;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${label}: expected ISO timestamp`);
  }
  return new Date(ms);
}

function buildCronForInterval(intervalMinutes: number): string {
  if (intervalMinutes >= 1440) {
    return "0 9 * * *";
  }
  if (intervalMinutes >= 60 && intervalMinutes % 60 === 0) {
    const hours = Math.max(1, Math.min(23, Math.floor(intervalMinutes / 60)));
    return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
  }
  if (intervalMinutes < 60) {
    return `*/${intervalMinutes} * * * *`;
  }
  return "0 * * * *";
}

function assertValidTimezone(timezone: string): string {
  if (
    typeof timezone !== "string" ||
    timezone.length === 0 ||
    !SAFE_TIMEZONE_REGEX.test(timezone)
  ) {
    throw new Error(`Invalid timezone: "${String(timezone)}"`);
  }
  new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  return timezone;
}

function buildWatchersPrompt(
  platform: TranscriptPlatform,
  timezone: string,
  schedule: ScheduleConfig,
  watcherId?: string
): string {
  const scopeArg = watcherId ? ` (watcher_id: ${watcherId})` : "";
  const accessClause =
    platform === "antigravity"
      ? "using the perry-agent MCP server and narrow Antigravity access_grants"
      : "using isolated --watcher-mode MCP access (perry mcp --watcher-mode)";
  return [
    `Run the Perry watchers sweep on ${platform}${scopeArg} ${accessClause}.`,
    `Call perry_watchers (action: "due", platform: "${platform}") first, respecting quiet hours (${schedule.quiet_hours_start}-${schedule.quiet_hours_end} ${timezone}) for notifications.`,
    "Follow Silence-on-Git: when nothing is new, do not notify and do not write changes; call record_check with status \"ok_silent\".",
    "For approved auto_act watchers, always call can_auto_act first (allowed even during quiet hours), execute only within target_scope, defer reports to deferred_alerts during quiet hours, and log every executed action via record_check.executed_actions[].",
  ].join(" ");
}

export function generateAntigravityWatchersSidecar(
  watchers: WatcherWithState[],
  schedule: ScheduleConfig,
  timezone: string,
  workspaceDir?: string,
  opts?: { watcherId?: string; perryBin?: string }
): Record<string, unknown> {
  const tz = assertValidTimezone(timezone);
  parseHhMmToMinutes(schedule.quiet_hours_start, "quiet_hours_start");
  parseHhMmToMinutes(schedule.quiet_hours_end, "quiet_hours_end");

  const activeWatchers = watchers.filter((w) => w.watcher.enabled);
  const intervalSource = activeWatchers.length > 0 ? activeWatchers : watchers;
  const recommendedInterval =
    intervalSource.length > 0
      ? Math.max(
          MIN_PLATFORM_INTERVAL_MINUTES,
          Math.min(...intervalSource.map((w) => w.watcher.interval_minutes))
        )
      : MIN_PLATFORM_INTERVAL_MINUTES;
  const cronExpr = buildCronForInterval(recommendedInterval);

  const resolvedWs =
    workspaceDir && workspaceDir.trim().length > 0
      ? path.resolve(workspaceDir)
      : undefined;
  const bin =
    opts?.perryBin !== undefined && opts.perryBin.trim().length > 0
      ? opts.perryBin.trim()
      : resolvedWs
        ? path.join(resolvedWs, ".perry", "bin", "perry.mjs")
        : "perry";
  if (/[\x00-\x1f\x7f]/.test(bin) || bin.startsWith("-")) {
    throw new Error("Invalid perryBin: must not contain control characters or start with '-'");
  }
  const isJsBin = /\.(mjs|cjs|js)$/i.test(bin);
  const gateArgs = [
    `CRON_TZ=${tz} ${cronExpr}`,
    ...(isJsBin ? [process.execPath, bin] : [bin]),
    "watchers",
    "gate",
    "--platform",
    "antigravity",
    ...(resolvedWs ? ["--workspace", resolvedWs] : []),
    ...(opts?.watcherId ? ["--id", opts.watcherId] : []),
    "--run-agentapi",
  ];

  const grantSet = new Set<string>();
  for (const tool of buildHeadlessAllowlist(schedule.approved_background_connectors)) {
    if (isPerryToolName(tool)) continue;
    const formatted = formatAntigravityAccessGrant(tool);
    if (formatted !== null) {
      grantSet.add(formatted);
    }
  }
  const perryWatchersGrant = formatAntigravityAccessGrant("perry_watchers");
  if (perryWatchersGrant !== null) {
    grantSet.add(perryWatchersGrant);
  }
  for (const item of activeWatchers) {
    if (
      item.watcher.action_mode === "auto_act" &&
      item.watcher.auto_action &&
      (item.watcher.auto_action.category as string) !== "payments"
    ) {
      for (const tool of item.watcher.auto_action.allowed_tools ?? []) {
        if (
          tool.length > 0 &&
          !tool.includes("*") &&
          !tool.includes("?") &&
          !isPerryToolName(tool) &&
          !hasPaymentToolPattern(tool) &&
          SAFE_TOOL_NAME_RE.test(tool)
        ) {
          const formatted = formatAntigravityAccessGrant(tool);
          if (formatted !== null) {
            grantSet.add(formatted);
          }
        }
      }
    }
  }

  const agentPermissions: {
    workspace_uris?: string[];
    access_grants: string[];
  } = {
    ...(resolvedWs ? { workspace_uris: [pathToFileURL(resolvedWs).href] } : {}),
    access_grants: [...grantSet],
  };

  return {
    builtin: "schedule",
    display_name: "Perry Watchers",
    description:
      "Deterministic zero-LLM watcher pre-gate that wakes Antigravity only when a watcher is due or deferred alerts are ready.",
    restart_policy: "always",
    args: gateArgs,
    agent_permissions: agentPermissions,
  };
}

export function sanitizeAutoActionFields(
  input: WatcherAutoActionInput | undefined,
  existing: WatcherAutoAction | undefined
): {
  category: Exclude<TrustCategory, "payments">;
  instruction: string;
  target_scope: string;
  allowed_tools?: string[];
  max_actions_per_hour: number;
  notify_on_action: boolean;
} {
  const categoryRaw = input?.category ?? existing?.category;
  if (typeof categoryRaw !== "string" || !VALID_CATEGORIES.has(categoryRaw)) {
    throw new Error(
      `Invalid auto_action.category: "${String(categoryRaw)}"`
    );
  }
  if ((categoryRaw as string) === "payments") {
    throw new Error("auto_act is permanently forbidden for category \"payments\"");
  }
  const instruction = assertNonEmpty(
    input?.instruction ?? existing?.instruction,
    "auto_action.instruction"
  );
  const target_scope = assertNonEmpty(
    input?.target_scope ?? existing?.target_scope,
    "auto_action.target_scope"
  );
  const allowedTools =
    input !== undefined && Object.hasOwn(input, "allowed_tools")
      ? parseExactToolList(input.allowed_tools)
      : existing?.allowed_tools !== undefined
        ? parseExactToolList(existing.allowed_tools)
        : undefined;
  const max_actions_per_hour = assertBoundedInt(
    input?.max_actions_per_hour ??
      existing?.max_actions_per_hour ??
      WATCHER_DEFAULT_MAX_ACTIONS_PER_HOUR,
    WATCHER_MIN_MAX_ACTIONS_PER_HOUR,
    WATCHER_MAX_MAX_ACTIONS_PER_HOUR,
    "auto_action.max_actions_per_hour"
  );
  const notifyRaw =
    input?.notify_on_action ?? existing?.notify_on_action ?? true;
  if (typeof notifyRaw !== "boolean") {
    throw new Error("Invalid auto_action.notify_on_action: expected boolean");
  }
  return {
    category: categoryRaw as Exclude<TrustCategory, "payments">,
    instruction,
    target_scope,
    ...(allowedTools && allowedTools.length > 0
      ? { allowed_tools: allowedTools }
      : {}),
    max_actions_per_hour,
    notify_on_action: notifyRaw,
  };
}

export function collectDeferredAlerts(
  watchers: WatcherWithState[],
  inQuietHours: boolean
): DeferredBriefingAlert[] {
  const alerts: DeferredBriefingAlert[] = [];
  for (const entry of watchers) {
    if (!entry.watcher.enabled) continue;
    const acked = new Set(entry.state.acked_deferred_hashes);
    for (const alert of entry.state.deferred_alerts) {
      if (acked.has(alert.item_hash)) continue;
      const effectiveUrgency = alert.urgency ?? entry.watcher.urgency;
      if (inQuietHours && effectiveUrgency !== "urgent") continue;
      alerts.push({
        watcher_id: entry.id,
        watcher_title: entry.watcher.title,
        item_hash: alert.item_hash,
        title: alert.title,
        summary: alert.summary,
        detected_at: alert.detected_at,
        ...(alert.suggested_action !== undefined
          ? { suggested_action: alert.suggested_action }
          : {}),
        ...(alert.urgency !== undefined ? { urgency: alert.urgency } : {}),
      });
    }
  }
  alerts.sort((a, b) => {
    const cmp = compareDetectedAt(a.detected_at, b.detected_at);
    if (cmp !== 0) return cmp;
    return compareLex(a.item_hash, b.item_hash);
  });
  return alerts;
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

async function assertSafeRuntimeDir(dirPath: string): Promise<void> {
  const dirStat = await lstat(dirPath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Watcher check-clock directory is not a real directory: ${dirPath}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error(`Watcher check-clock directory is not owned by current user: ${dirPath}`);
    }
    if ((dirStat.mode & 0o077) !== 0) {
      throw new Error(`Watcher check-clock directory must not be accessible to group/others: ${dirPath}`);
    }
  }
}

async function readCheckClockMap(filePath: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let st;
  try {
    await assertSafeRuntimeDir(path.dirname(filePath));
    st = await lstat(filePath);
  } catch {
    return out;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return out;
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: FileHandle | undefined;
  let raw: string;
  try {
    fh = await open(filePath, openFlags);
    const fstat = await fh.stat();
    if (!fstat.isFile() || fstat.dev !== st.dev || fstat.ino !== st.ino) {
      return out;
    }
    raw = (await fh.readFile()).toString("utf8");
  } catch {
    return out;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return out;
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (
      UUID_REGEX.test(key) &&
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0
    ) {
      out.set(key, value);
    }
  }
  return out;
}

async function writeCheckClockMap(
  filePath: string,
  clock: Map<string, number>
): Promise<void> {
  const dir = path.dirname(filePath);
  let tmpPath: string | undefined;
  let fh: FileHandle | undefined;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await assertSafeRuntimeDir(dir);
    try {
      const existing = await lstat(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        return;
      }
    } catch (err) {
      if (!isErrno(err, "ENOENT")) return;
    }
    tmpPath = path.join(
      dir,
      `${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
    );
    fh = await open(tmpPath, "wx", 0o600);
    await fh.writeFile(JSON.stringify(Object.fromEntries(clock)), "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmpPath, filePath);
    tmpPath = undefined;
  } catch {
    // Best-effort local cache; never fail watcher checks on unwritable/unsafe runtime dir
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
    if (tmpPath) {
      await unlink(tmpPath).catch(() => {});
    }
  }
}

export class WatcherManager {
  private readonly store: VaultStore;
  private readonly trust: TrustManager;
  private readonly grantsDir?: string;
  private readonly checkClockPath?: string;
  private readonly workspaceDir?: string;

  constructor(
    store: VaultStore,
    trust: TrustManager,
    opts?: { grantsDir?: string; checkClockPath?: string; workspaceDir?: string }
  ) {
    this.store = store;
    this.trust = trust;
    this.grantsDir = opts?.grantsDir;
    this.checkClockPath = opts?.checkClockPath;
    this.workspaceDir = opts?.workspaceDir;
  }

  private async resolveCheckClockPath(): Promise<string> {
    if (this.checkClockPath !== undefined) {
      return this.checkClockPath;
    }
    const manifest = await this.store.ensureInitialized();
    const digest = createHash("sha256")
      .update(manifest.vault_id, "utf8")
      .digest("hex")
      .slice(0, 16);
    return path.join(
      path.dirname(resolveWatcherGrantsDir()),
      `watcher-checks-${digest}.json`
    );
  }

  private async loadLocalCheckClock(): Promise<Map<string, number>> {
    try {
      const clockPath = await this.resolveCheckClockPath();
      return await readCheckClockMap(clockPath);
    } catch {
      return new Map<string, number>();
    }
  }

  private async setLocalCheckTime(id: string, checkedAtMs: number): Promise<void> {
    if (!UUID_REGEX.test(id) || !Number.isFinite(checkedAtMs) || checkedAtMs < 0) {
      return;
    }
    try {
      const clockPath = await this.resolveCheckClockPath();
      const clock = await readCheckClockMap(clockPath);
      clock.set(id, checkedAtMs);
      await writeCheckClockMap(clockPath, clock);
    } catch {
      // Best-effort local cache
    }
  }

  private async clearLocalCheckTime(id: string): Promise<void> {
    if (!UUID_REGEX.test(id)) return;
    try {
      const clockPath = await this.resolveCheckClockPath();
      const clock = await readCheckClockMap(clockPath);
      if (!clock.delete(id)) return;
      await writeCheckClockMap(clockPath, clock);
    } catch {
      // Best-effort local cache
    }
  }

  private async readScheduleAndTimezone(): Promise<{
    schedule: ScheduleConfig;
    timezone: string;
  }> {
    const [scheduleDefault, profileDefault] = await Promise.all([
      this.store.get<ScheduleConfig>("schedule", "default"),
      this.store.get<ProfileData>("profile", "default"),
    ]);
    const storedSchedule =
      scheduleDefault?.data ??
      (await this.store.list<ScheduleConfig>("schedule"))[0]?.data;
    const storedProfileTz =
      profileDefault?.data.timezone ??
      (await this.store.list<ProfileData>("profile"))[0]?.data.timezone;
    const schedule: ScheduleConfig = {
      ...DEFAULT_SCHEDULE_CONFIG,
      ...(storedSchedule ?? {}),
      enabled_rituals: [
        ...(storedSchedule?.enabled_rituals ??
          DEFAULT_SCHEDULE_CONFIG.enabled_rituals),
      ],
      approved_background_connectors: [
        ...(storedSchedule?.approved_background_connectors ??
          DEFAULT_SCHEDULE_CONFIG.approved_background_connectors ??
          []),
      ],
    };
    const effectiveTz = storedProfileTz?.trim() || schedule.timezone;
    const { timeZone } = getLocalDateAndTime(new Date(), effectiveTz);
    return { schedule: { ...schedule, timezone: timeZone }, timezone: timeZone };
  }

  async list(opts?: {
    enabled_only?: boolean;
    source_kind?: WatcherSourceKind;
  }): Promise<WatcherWithState[]> {
    if (opts?.source_kind !== undefined) {
      assertEnum(opts.source_kind, VALID_SOURCE_KINDS, "source_kind");
    }
    const [watcherEnvs, stateEnvs] = await Promise.all([
      this.store.list<WatcherData>("watcher"),
      this.store.list<WatcherStateData>("watcher_state"),
    ]);
    const stateById = new Map<string, WatcherStateData>();
    for (const env of stateEnvs) {
      stateById.set(env.id, env.data);
    }
    const results: WatcherWithState[] = [];
    for (const env of watcherEnvs) {
      if (opts?.enabled_only && !env.data.enabled) continue;
      if (opts?.source_kind && env.data.source_kind !== opts.source_kind) continue;
      results.push({
        id: env.id,
        watcher: env.data,
        state: normalizeState(env.id, stateById.get(env.id)),
      });
    }
    return results;
  }

  async get(id: string): Promise<WatcherWithState> {
    assertUuid(id);
    const [watcherEnv, stateEnv] = await Promise.all([
      this.store.get<WatcherData>("watcher", id),
      this.store.get<WatcherStateData>("watcher_state", id),
    ]);
    if (!watcherEnv) {
      throw new Error(`Watcher not found: ${id}`);
    }
    return {
      id,
      watcher: watcherEnv.data,
      state: normalizeState(id, stateEnv?.data),
    };
  }

  async upsert(
    input: WatcherUpsertInput,
    opts?: {
      allowAutoAct?: boolean;
      approvedVia?: "interactive_chat" | "cli_tty";
      now?: Date;
    }
  ): Promise<{ watcher: WatcherData; state: WatcherStateData; id: string }> {
    const id = input.id !== undefined ? assertUuid(input.id) : randomUUID();
    const now = opts?.now ?? new Date();
    const nowIso = now.toISOString();

    const [existingWatcherEnv, existingStateEnv] = await Promise.all([
      input.id !== undefined
        ? this.store.get<WatcherData>("watcher", id)
        : Promise.resolve(null),
      input.id !== undefined
        ? this.store.get<WatcherStateData>("watcher_state", id)
        : Promise.resolve(null),
    ]);
    const existing = existingWatcherEnv?.data;

    const title = assertNonEmpty(input.title, "title");
    const sourceKind = assertEnum(
      input.source_kind,
      VALID_SOURCE_KINDS,
      "source_kind"
    );
    const condition = assertNonEmpty(input.condition, "condition");
    const triggerMode =
      input.trigger_mode !== undefined
        ? assertEnum(input.trigger_mode, VALID_TRIGGER_MODES, "trigger_mode")
        : existing?.trigger_mode ?? "auto";
    const intervalMinutes = assertBoundedInt(
      input.interval_minutes ??
        existing?.interval_minutes ??
        WATCHER_DEFAULT_INTERVAL_MINUTES,
      WATCHER_MIN_INTERVAL_MINUTES,
      WATCHER_MAX_INTERVAL_MINUTES,
      "interval_minutes"
    );
    const activeHours =
      input.active_hours !== undefined
        ? validateActiveHours(input.active_hours)
        : existing?.active_hours;
    const urgency =
      input.urgency !== undefined
        ? assertEnum(input.urgency, VALID_URGENCIES, "urgency")
        : existing?.urgency ?? "normal";
    const enabled = input.enabled ?? existing?.enabled ?? true;
    if (typeof enabled !== "boolean") {
      throw new Error("Invalid enabled: expected boolean");
    }
    const suggestedAction =
      input.suggested_action !== undefined
        ? input.suggested_action.trim() || undefined
        : existing?.suggested_action;

    const actionMode: WatcherActionMode =
      input.action_mode !== undefined
        ? assertEnum(input.action_mode, VALID_ACTION_MODES, "action_mode")
        : existing?.action_mode ?? "notify_only";

    let autoAction: WatcherAutoAction | undefined;
    if (actionMode === "notify_only") {
      if (input.auto_action !== undefined) {
        throw new Error(
          "auto_action is only allowed when action_mode is \"auto_act\""
        );
      }
      autoAction = undefined;
    } else {
      if (opts?.allowAutoAct === false && input.action_mode === "auto_act") {
        throw new Error(
          "Enabling auto_act via non-interactive CLI is forbidden; use interactive MCP chat (confirmed_auto_act: true) or 'perry watchers set-mode <id> auto_act --interactive'"
        );
      }
      const nextAuto = sanitizeAutoActionFields(
        input.auto_action,
        existing?.auto_action
      );
      const prevAuto = existing?.auto_action;
      const requiresFreshConfirmation =
        !existing ||
        existing.action_mode !== "auto_act" ||
        !prevAuto ||
        existing.source_kind !== sourceKind ||
        existing.condition !== condition ||
        prevAuto.category !== nextAuto.category ||
        prevAuto.instruction !== nextAuto.instruction ||
        prevAuto.target_scope !== nextAuto.target_scope ||
        !sameStringSet(prevAuto.allowed_tools, nextAuto.allowed_tools) ||
        nextAuto.max_actions_per_hour > prevAuto.max_actions_per_hour;

      if (requiresFreshConfirmation) {
        if (opts?.allowAutoAct === false) {
          throw new Error(
            "Enabling or widening auto_act requires interactive confirmation (MCP confirmed_auto_act: true or CLI 'perry watchers set-mode <id> auto_act --interactive')"
          );
        }
        if (input.confirmed_auto_act !== true) {
          throw new Error(
            "Enabling or modifying auto_act scope requires confirmed_auto_act: true after user confirmation"
          );
        }
        autoAction = {
          ...nextAuto,
          approved_at: nowIso,
          approved_via: opts?.approvedVia ?? "interactive_chat",
        };
      } else {
        autoAction = {
          ...nextAuto,
          approved_at: prevAuto!.approved_at,
          approved_via: prevAuto!.approved_via,
        };
      }
    }

    const watcher: WatcherData = {
      title,
      enabled,
      source_kind: sourceKind,
      condition,
      trigger_mode: triggerMode,
      interval_minutes: intervalMinutes,
      ...(activeHours !== undefined ? { active_hours: activeHours } : {}),
      urgency,
      action_mode: actionMode,
      ...(suggestedAction !== undefined
        ? { suggested_action: suggestedAction }
        : {}),
      ...(autoAction !== undefined ? { auto_action: autoAction } : {}),
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    };

    let seedHashes: string[] = [];
    if (input.seed_seen_keys !== undefined) {
      if (!Array.isArray(input.seed_seen_keys)) {
        throw new Error("Invalid seed_seen_keys: expected array");
      }
      seedHashes = input.seed_seen_keys.map((key) =>
        hashWatcherItemKey(sourceKind, key)
      );
    }

    await this.store.put("watcher", id, watcher, { mergeFields: false });

    const currentState = normalizeState(id, existingStateEnv?.data);
    let nextState = currentState;
    let shouldWriteState = !existingStateEnv;
    if (seedHashes.length > 0) {
      const merged = appendUniqueHashes(
        currentState.seen_hashes,
        seedHashes,
        WATCHER_HASH_LIMIT
      );
      if (merged.addedCount > 0) {
        nextState = {
          ...currentState,
          seen_hashes: merged.hashes,
        };
        shouldWriteState = true;
      }
    }

    if (shouldWriteState) {
      await this.store.put("watcher_state", id, nextState, {
        mergeFields: true,
      });
    }

    if (
      existing !== undefined &&
      ((existing.enabled === false && enabled === true) ||
        existing.interval_minutes !== intervalMinutes)
    ) {
      await this.clearLocalCheckTime(id);
    }

    return { id, watcher, state: nextState };
  }

  async setMode(
    input: WatcherSetModeInput,
    opts?: {
      allowAutoAct?: boolean;
      approvedVia?: "interactive_chat" | "cli_tty";
      now?: Date;
    }
  ): Promise<{ watcher: WatcherData; id: string }> {
    const { watcher: existing, id } = await this.get(input.id);
    const mode = assertEnum(
      input.action_mode,
      VALID_ACTION_MODES,
      "action_mode"
    );
    const nowIso = (opts?.now ?? new Date()).toISOString();

    let nextWatcher: WatcherData;
    if (mode === "notify_only") {
      const { auto_action: _dropped, ...rest } = existing;
      nextWatcher = {
        ...rest,
        action_mode: "notify_only",
        updated_at: nowIso,
      };
    } else {
      if (opts?.allowAutoAct === false) {
        throw new Error(
          "Enabling auto_act via non-interactive CLI is forbidden; use interactive MCP chat (confirmed_auto_act: true) or 'perry watchers set-mode <id> auto_act --interactive'"
        );
      }
      if (input.confirmed_auto_act !== true) {
        throw new Error(
          "Enabling auto_act requires confirmed_auto_act: true after user confirmation"
        );
      }
      const nextAuto = sanitizeAutoActionFields(
        input.auto_action,
        existing.auto_action
      );
      nextWatcher = {
        ...existing,
        action_mode: "auto_act",
        auto_action: {
          ...nextAuto,
          approved_at: nowIso,
          approved_via: opts?.approvedVia ?? "interactive_chat",
        },
        updated_at: nowIso,
      };
    }

    await this.store.put("watcher", id, nextWatcher, { mergeFields: false });
    return { id, watcher: nextWatcher };
  }

  async pause(id: string, now: Date = new Date()): Promise<WatcherData> {
    const { watcher } = await this.get(id);
    const next: WatcherData = {
      ...watcher,
      enabled: false,
      updated_at: now.toISOString(),
    };
    await this.store.put("watcher", id, next, { mergeFields: false });
    return next;
  }

  async resume(id: string, now: Date = new Date()): Promise<WatcherData> {
    const { watcher } = await this.get(id);
    const next: WatcherData = {
      ...watcher,
      enabled: true,
      updated_at: now.toISOString(),
    };
    await this.store.put("watcher", id, next, { mergeFields: false });
    await this.clearLocalCheckTime(id);
    return next;
  }

  async delete(id: string): Promise<{ deleted: true; id: string }> {
    assertUuid(id);
    const existing = await this.store.get<WatcherData>("watcher", id);
    if (!existing) {
      throw new Error(`Watcher not found: ${id}`);
    }
    const nowIso = new Date().toISOString();
    await this.store.put<WatcherData>(
      "watcher",
      id,
      {
        title: "",
        enabled: false,
        source_kind: existing.data.source_kind,
        condition: "",
        trigger_mode: "auto",
        interval_minutes: WATCHER_DEFAULT_INTERVAL_MINUTES,
        urgency: "normal",
        action_mode: "notify_only",
        created_at: nowIso,
        updated_at: nowIso,
      },
      { tombstone: true, mergeFields: false }
    );
    await this.store.put<WatcherStateData>("watcher_state", id, defaultState(id), {
      tombstone: true,
      mergeFields: false,
    });
    await this.clearLocalCheckTime(id);
    return { deleted: true, id };
  }

  async due(opts?: WatcherDueInput): Promise<{
    due: WatcherWithState[];
    deferred_ready: DeferredBriefingAlert[];
    in_quiet_hours: boolean;
    local_date: string;
  }> {
    if (opts?.platform !== undefined) {
      assertEnum(opts.platform, VALID_PLATFORMS, "platform");
    }
    if (opts?.source_kind !== undefined) {
      assertEnum(opts.source_kind, VALID_SOURCE_KINDS, "source_kind");
    }
    if (opts?.watcher_id !== undefined) {
      assertUuid(opts.watcher_id);
    }
    const now = parseDateArg(opts?.now, "now");
    const nowMs = now.getTime();
    const { schedule, timezone } = await this.readScheduleAndTimezone();
    const { localDate } = getLocalDateAndTime(now, timezone);
    const inQuietHours = isWithinQuietHours(
      now,
      schedule.quiet_hours_start,
      schedule.quiet_hours_end,
      timezone
    );

    const [enabled, localClock] = await Promise.all([
      this.list({
        enabled_only: true,
        source_kind: opts?.source_kind,
      }),
      this.loadLocalCheckClock(),
    ]);
    const due: WatcherWithState[] = [];

    for (const item of enabled) {
      if (opts?.watcher_id && item.id !== opts.watcher_id) continue;
      const { watcher, state } = item;
      const coveredByEvent = isNativeEventCovered(
        opts?.platform,
        watcher.source_kind
      );

      if (opts?.event_only) {
        const isEventWatcher =
          watcher.trigger_mode === "event" ||
          (watcher.trigger_mode === "auto" && coveredByEvent);
        if (!isEventWatcher) continue;
      } else if (
        !opts?.include_event_covered &&
        opts?.platform &&
        watcher.trigger_mode === "auto" &&
        coveredByEvent
      ) {
        continue;
      }

      if (
        watcher.action_mode === "notify_only" &&
        watcher.active_hours &&
        !isWithinActiveHours(now, watcher.active_hours, timezone)
      ) {
        continue;
      }

      const vaultLastCheckedMs = state.last_checked_at
        ? Date.parse(state.last_checked_at)
        : NaN;
      const localLastCheckedMs = localClock.get(item.id);
      const validVaultMs = Number.isFinite(vaultLastCheckedMs)
        ? vaultLastCheckedMs
        : -Infinity;
      const validLocalMs =
        localLastCheckedMs !== undefined &&
        Number.isFinite(localLastCheckedMs) &&
        localLastCheckedMs <= nowMs
          ? localLastCheckedMs
          : -Infinity;
      const effectiveLastCheckedMs = Math.max(validVaultMs, validLocalMs);
      if (
        Number.isFinite(effectiveLastCheckedMs) &&
        nowMs >= effectiveLastCheckedMs &&
        nowMs - effectiveLastCheckedMs < watcher.interval_minutes * 60_000
      ) {
        continue;
      }

      due.push(item);
    }

    const deferred_ready = collectDeferredAlerts(enabled, inQuietHours);
    return {
      due,
      deferred_ready,
      in_quiet_hours: inQuietHours,
      local_date: localDate,
    };
  }

  async listDeferredReady(now: Date = new Date()): Promise<{
    alerts: DeferredBriefingAlert[];
    in_quiet_hours: boolean;
    timezone: string;
  }> {
    const { schedule, timezone } = await this.readScheduleAndTimezone();
    const inQuietHours = isWithinQuietHours(
      now,
      schedule.quiet_hours_start,
      schedule.quiet_hours_end,
      timezone
    );
    const enabled = await this.list({ enabled_only: true });
    return {
      alerts: collectDeferredAlerts(enabled, inQuietHours),
      in_quiet_hours: inQuietHours,
      timezone,
    };
  }

  async canAutoAct(
    id: string,
    now: Date = new Date()
  ): Promise<WatcherCanAutoActResult> {
    const { watcher, state } = await this.get(id);
    if (!watcher.enabled) {
      return {
        allowed: false,
        reason: "watcher_paused",
        remaining_this_hour: 0,
      };
    }
    if (watcher.action_mode !== "auto_act" || !watcher.auto_action) {
      return {
        allowed: false,
        reason: "notify_only",
        remaining_this_hour: 0,
      };
    }
    const { category, max_actions_per_hour, target_scope, instruction, allowed_tools } =
      watcher.auto_action;
    if ((category as string) === "payments") {
      return {
        allowed: false,
        reason: "payments_forbidden",
        remaining_this_hour: 0,
      };
    }
    const trustCheck = await this.trust.check(category);
    if (trustCheck.mode === "deny") {
      return {
        allowed: false,
        reason: "trust_denied",
        remaining_this_hour: 0,
        category,
      };
    }

    const nowMs = now.getTime();
    const usedThisHour = countInLastHour(state.recent_action_timestamps_ms, nowMs);
    const activeGrants = await countActiveWatcherGrants(id, nowMs, this.grantsDir);
    const remaining = Math.max(0, max_actions_per_hour - usedThisHour - activeGrants);
    if (usedThisHour + activeGrants >= max_actions_per_hour) {
      return {
        allowed: false,
        reason: "rate_limited",
        remaining_this_hour: 0,
        category,
      };
    }

    const grant = await issueWatcherGrant({
      watcherId: id,
      category,
      allowedTools: allowed_tools,
      nowMs,
      grantsDir: this.grantsDir,
    });

    return {
      allowed: true,
      remaining_this_hour: remaining,
      category,
      target_scope,
      instruction,
      grant_expires_at: new Date(grant.expires_at_ms).toISOString(),
    };
  }

  async recordCheck(
    input: WatcherRecordCheckInput
  ): Promise<WatcherRecordCheckResult> {
    const { watcher, state } = await this.get(input.id);
    const status = assertEnum(input.status, VALID_STATUSES, "watcher status");
    const checkedDate = parseDateArg(input.checked_at, "checked_at");
    const checkedAtIso = checkedDate.toISOString();
    const checkedAtMs = checkedDate.getTime();

    const priorSeenSet = new Set(state.seen_hashes);
    const ackedSet = new Set(state.acked_deferred_hashes);

    const newSeenHashes: string[] = [];
    if (input.new_seen_keys !== undefined) {
      if (!Array.isArray(input.new_seen_keys)) {
        throw new Error("Invalid new_seen_keys: expected array");
      }
      for (const key of input.new_seen_keys) {
        newSeenHashes.push(hashWatcherItemKey(watcher.source_kind, key));
      }
    }
    const mergedSeen = appendUniqueHashes(
      state.seen_hashes,
      newSeenHashes,
      WATCHER_HASH_LIMIT
    );

    const alertMap = new Map<string, DeferredWatcherAlert>();
    for (const existingAlert of state.deferred_alerts) {
      if (!ackedSet.has(existingAlert.item_hash)) {
        alertMap.set(existingAlert.item_hash, existingAlert);
      }
    }
    if (input.deferred_alerts !== undefined) {
      if (!Array.isArray(input.deferred_alerts)) {
        throw new Error("Invalid deferred_alerts: expected array");
      }
      for (const rawAlert of input.deferred_alerts) {
        const itemHash = hashWatcherItemKey(
          watcher.source_kind,
          rawAlert.item_key
        );
        if (priorSeenSet.has(itemHash) || ackedSet.has(itemHash)) {
          continue;
        }
        const title = assertNonEmpty(rawAlert.title, "deferred_alert.title");
        const summary = assertNonEmpty(
          rawAlert.summary,
          "deferred_alert.summary"
        );
        const detectedAt = rawAlert.detected_at
          ? parseDateArg(rawAlert.detected_at, "deferred_alert.detected_at").toISOString()
          : checkedAtIso;
        const urgency =
          rawAlert.urgency !== undefined
            ? assertEnum(rawAlert.urgency, VALID_URGENCIES, "deferred_alert.urgency")
            : undefined;
        const suggestedAction = rawAlert.suggested_action?.trim() || undefined;
        const nextAlert: DeferredWatcherAlert = {
          item_hash: itemHash,
          title,
          summary,
          detected_at: detectedAt,
          ...(suggestedAction !== undefined
            ? { suggested_action: suggestedAction }
            : {}),
          ...(urgency !== undefined ? { urgency } : {}),
        };
        const existingAlert = alertMap.get(itemHash);
        if (
          !existingAlert ||
          compareDetectedAt(detectedAt, existingAlert.detected_at) > 0 ||
          existingAlert.title !== nextAlert.title ||
          existingAlert.summary !== nextAlert.summary ||
          existingAlert.suggested_action !== nextAlert.suggested_action ||
          existingAlert.urgency !== nextAlert.urgency
        ) {
          alertMap.set(itemHash, nextAlert);
        }
      }
    }

    const nextDeferredAlerts = [...alertMap.values()]
      .sort((a, b) => {
        const cmp = compareDetectedAt(a.detected_at, b.detected_at);
        if (cmp !== 0) return cmp;
        return compareLex(a.item_hash, b.item_hash);
      })
      .slice(-WATCHER_DEFERRED_ALERT_LIMIT);

    const deferredChanged =
      nextDeferredAlerts.length !== state.deferred_alerts.length ||
      nextDeferredAlerts.some((alert, idx) => {
        const prev = state.deferred_alerts[idx];
        return (
          !prev ||
          alert.item_hash !== prev.item_hash ||
          alert.title !== prev.title ||
          alert.summary !== prev.summary ||
          alert.detected_at !== prev.detected_at ||
          alert.suggested_action !== prev.suggested_action ||
          alert.urgency !== prev.urgency
        );
      });

    const notifiedCount = input.notified_count ?? 0;
    if (
      !Number.isInteger(notifiedCount) ||
      notifiedCount < 0 ||
      notifiedCount > MAX_NOTIFIED_COUNT_PER_CHECK
    ) {
      throw new Error(
        `Invalid notified_count: expected integer 0..${MAX_NOTIFIED_COUNT_PER_CHECK}`
      );
    }

    const nextNotificationTs = pruneTimestamps24h(
      state.recent_notification_timestamps_ms,
      checkedAtMs
    );
    for (let i = 0; i < notifiedCount; i += 1) {
      pushUniqueTimestamp(nextNotificationTs, checkedAtMs);
    }

    const executedActions = input.executed_actions ?? [];
    if (!Array.isArray(executedActions)) {
      throw new Error("Invalid executed_actions: expected array");
    }

    const nextActionTs = pruneTimestamps24h(
      state.recent_action_timestamps_ms,
      checkedAtMs
    );
    const auditWarnings: string[] = [];
    const addWarning = (w: string): void => {
      if (!auditWarnings.includes(w)) {
        auditWarnings.push(w);
      }
    };

    if (executedActions.length > 0) {
      if (!watcher.enabled) addWarning("watcher_paused");
      if (watcher.action_mode !== "auto_act" || !watcher.auto_action) {
        addWarning("watcher_not_auto_act");
      } else {
        const trustCheck = await this.trust.check(watcher.auto_action.category);
        if (trustCheck.mode === "deny") {
          addWarning("trust_denied");
        }
      }
      const maxActions =
        watcher.auto_action?.max_actions_per_hour ??
        WATCHER_DEFAULT_MAX_ACTIONS_PER_HOUR;
      const auditCategory: TrustCategory =
        watcher.auto_action?.category ?? "drafts_and_vault";

      // Validate and stage every executed_action BEFORE writing any audit record.
      const stagedActionTs = [...nextActionTs];
      const preparedActions: Array<{
        status: "executed" | "failed";
        target: string;
        preview: string;
        executed_at: string;
        note?: string;
      }> = [];
      for (const actionEntry of executedActions) {
        if (
          typeof actionEntry !== "object" ||
          actionEntry === null ||
          Array.isArray(actionEntry)
        ) {
          throw new Error("Invalid executed_action: expected object");
        }
        if (actionEntry.status !== "executed" && actionEntry.status !== "failed") {
          throw new Error(
            `Invalid executed_action.status: "${String(actionEntry.status)}"`
          );
        }
        const target = assertNonEmpty(
          actionEntry.target,
          "executed_action.target"
        );
        const preview = assertNonEmpty(
          actionEntry.preview,
          "executed_action.preview"
        );
        const executedAtIso = actionEntry.executed_at
          ? parseDateArg(
              actionEntry.executed_at,
              "executed_action.executed_at"
            ).toISOString()
          : checkedAtIso;
        const executedAtMs = Date.parse(executedAtIso);

        if (
          watcher.auto_action &&
          countInLastHour(stagedActionTs, executedAtMs) >= maxActions
        ) {
          addWarning("rate_limit_exceeded");
        }
        pushUniqueTimestamp(stagedActionTs, executedAtMs);

        const noteParts: string[] = [];
        if (actionEntry.note && actionEntry.note.trim().length > 0) {
          noteParts.push(actionEntry.note.trim());
        }
        if (actionEntry.item_key !== undefined) {
          noteParts.push(
            `hash:${hashWatcherItemKey(watcher.source_kind, actionEntry.item_key)}`
          );
        }
        if (auditWarnings.length > 0) {
          noteParts.push(`warnings:${auditWarnings.join(",")}`);
        }
        preparedActions.push({
          status: actionEntry.status,
          target,
          preview,
          executed_at: executedAtIso,
          ...(noteParts.length > 0 ? { note: noteParts.join(" | ") } : {}),
        });
      }

      nextActionTs.length = 0;
      nextActionTs.push(...stagedActionTs);

      for (const prepared of preparedActions) {
        await this.trust.recordDirectOutcome({
          category: auditCategory,
          action: `watcher_auto_act:${input.id}`,
          status: prepared.status,
          target: prepared.target,
          preview: prepared.preview,
          executed_at: prepared.executed_at,
          ...(prepared.note !== undefined ? { note: prepared.note } : {}),
        });
      }
    }

    const sanitizedError =
      input.error !== undefined ? sanitizeLastError(input.error) : undefined;

    const isSilentNoop =
      status === "ok_silent" &&
      !input.force_touch_checked_at &&
      mergedSeen.addedCount === 0 &&
      !deferredChanged &&
      executedActions.length === 0 &&
      notifiedCount === 0 &&
      state.last_status !== "error";

    if (isSilentNoop) {
      await this.setLocalCheckTime(input.id, checkedAtMs);
      return { written: false, state };
    }

    const nextLastError =
      status === "error"
        ? sanitizedError !== undefined
          ? sanitizedError
          : state.last_error
        : undefined;

    const nextState: WatcherStateData = {
      watcher_id: input.id,
      last_checked_at: checkedAtIso,
      last_status: status,
      seen_hashes: mergedSeen.hashes,
      acked_deferred_hashes: state.acked_deferred_hashes,
      deferred_alerts: nextDeferredAlerts,
      recent_action_timestamps_ms: nextActionTs.sort((a, b) => a - b),
      recent_notification_timestamps_ms: nextNotificationTs.sort((a, b) => a - b),
      ...(nextLastError !== undefined ? { last_error: nextLastError } : {}),
    };

    await this.store.put("watcher_state", input.id, nextState, {
      mergeFields: true,
    });

    return {
      written: true,
      ...(auditWarnings.length > 0 ? { audit_warnings: auditWarnings } : {}),
      state: nextState,
    };
  }

  async ackDeferred(
    id: string,
    itemHashes?: string[],
    opts?: { notificationTimestampsMs?: number[]; refMs?: number }
  ): Promise<{ remaining: number; written: boolean }> {
    const { state } = await this.get(id);
    if (itemHashes !== undefined && !Array.isArray(itemHashes)) {
      throw new Error("Invalid item_hashes: expected array");
    }
    const extraTsRaw = opts?.notificationTimestampsMs;
    if (extraTsRaw !== undefined) {
      if (!Array.isArray(extraTsRaw)) {
        throw new Error("Invalid notificationTimestampsMs: expected array");
      }
      for (const ts of extraTsRaw) {
        if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) {
          throw new Error(
            "Invalid notificationTimestampsMs entry: expected finite non-negative number"
          );
        }
      }
    }
    const targets =
      itemHashes && itemHashes.length > 0
        ? itemHashes.map((h) => {
            if (typeof h !== "string" || !SHA256_HEX_RE.test(h)) {
              throw new Error(
                "Invalid item_hash: expected lowercase 64-char hex SHA-256"
              );
            }
            return h;
          })
        : state.deferred_alerts.map((a) => a.item_hash);

    const extraTs = extraTsRaw ?? [];
    if (targets.length === 0 && extraTs.length === 0) {
      return { remaining: state.deferred_alerts.length, written: false };
    }

    const mergedAcked = appendUniqueHashes(
      state.acked_deferred_hashes,
      targets,
      WATCHER_HASH_LIMIT
    );
    const ackedSet = new Set(mergedAcked.hashes);
    const remainingAlerts = state.deferred_alerts.filter(
      (a) => !ackedSet.has(a.item_hash)
    );

    const refMs =
      typeof opts?.refMs === "number" && Number.isFinite(opts.refMs)
        ? opts.refMs
        : Date.now();
    const prevNotificationTs = state.recent_notification_timestamps_ms;
    const nextNotificationTs =
      extraTs.length > 0
        ? pruneTimestamps24h([...prevNotificationTs, ...extraTs], refMs)
        : prevNotificationTs;
    const notifTsChanged =
      extraTs.length > 0 &&
      (nextNotificationTs.length !== prevNotificationTs.length ||
        nextNotificationTs.some((ts, idx) => ts !== prevNotificationTs[idx]));

    if (
      mergedAcked.addedCount === 0 &&
      remainingAlerts.length === state.deferred_alerts.length &&
      !notifTsChanged
    ) {
      return { remaining: remainingAlerts.length, written: false };
    }

    // Preserve last_checked_at, last_status, and last_error because
    // reduceWatcherStateRevisions takes those scalars from the latest revision.
    const nextState: WatcherStateData = {
      watcher_id: id,
      ...(state.last_checked_at !== undefined
        ? { last_checked_at: state.last_checked_at }
        : {}),
      last_status: state.last_status,
      seen_hashes: state.seen_hashes,
      acked_deferred_hashes: mergedAcked.hashes,
      deferred_alerts: remainingAlerts,
      recent_action_timestamps_ms: state.recent_action_timestamps_ms,
      recent_notification_timestamps_ms: nextNotificationTs,
      ...(state.last_error !== undefined ? { last_error: state.last_error } : {}),
    };

    await this.store.put("watcher_state", id, nextState, {
      mergeFields: true,
    });
    return { remaining: remainingAlerts.length, written: true };
  }

  async renderSetup(
    platform: TranscriptPlatform,
    watcherId?: string,
    opts?: { workspaceDir?: string }
  ): Promise<WatcherRenderSetupResult> {
    assertEnum(platform, VALID_PLATFORMS, "platform");
    const targetWatchers =
      watcherId !== undefined
        ? [await this.get(watcherId)]
        : await this.list({ enabled_only: true });
    const { schedule, timezone } = await this.readScheduleAndTimezone();

    const recommendedInterval =
      targetWatchers.length > 0
        ? Math.max(
            MIN_PLATFORM_INTERVAL_MINUTES,
            Math.min(...targetWatchers.map((w) => w.watcher.interval_minutes))
          )
        : MIN_PLATFORM_INTERVAL_MINUTES;

    const eventWatchers = targetWatchers.filter(
      (w) =>
        w.watcher.trigger_mode === "event" ||
        (w.watcher.trigger_mode === "auto" &&
          isNativeEventCovered(platform, w.watcher.source_kind))
    );
    const scheduleWatchers = targetWatchers.filter(
      (w) => !eventWatchers.includes(w)
    );

    const strategy: WatcherRenderSetupResult["strategy"] =
      platform === "antigravity"
        ? "schedule"
        : eventWatchers.length > 0 && scheduleWatchers.length > 0
          ? "hybrid"
          : eventWatchers.length > 0
            ? "event"
            : "schedule";

    const prompt = buildWatchersPrompt(platform, timezone, schedule, watcherId);

    if (platform === "antigravity") {
      const sidecar = generateAntigravityWatchersSidecar(
        targetWatchers,
        schedule,
        timezone,
        opts?.workspaceDir ?? this.workspaceDir,
        { watcherId }
      );
      const droppedTools: string[] = [];
      const droppedSet = new Set<string>();
      for (const item of targetWatchers) {
        if (!item.watcher.enabled) continue;
        if (item.watcher.action_mode !== "auto_act" || !item.watcher.auto_action) {
          continue;
        }
        for (const tool of item.watcher.auto_action.allowed_tools ?? []) {
          if (
            !isPerryToolName(tool) &&
            !hasPaymentToolPattern(tool) &&
            !tool.includes("*") &&
            !tool.includes("?") &&
            SAFE_TOOL_NAME_RE.test(tool) &&
            formatAntigravityAccessGrant(tool) === null &&
            !droppedSet.has(tool)
          ) {
            droppedSet.add(tool);
            droppedTools.push(tool);
          }
        }
      }
      const warnings =
        droppedTools.length > 0
          ? [
              `Omitted unconvertible bare allowed_tools from Antigravity access_grants: ${droppedTools.join(", ")}. Use <server>/<tool>, <server>.<tool>, or mcp__<server>__<tool> for unattended Antigravity runs.`,
            ]
          : undefined;
      const instructions = [
        `Antigravity setup (zero-spam, ${timezone}):`,
        "- Cloud / Phone: Do NOT create a 15-minute LLM watcher cron in cloud chat. Use 1-2 daily check-ins (morning focus / evening check-in) plus in-chat catch-up, or native event triggers / silent external webhooks for instant alerts.",
        `- Desktop: Review and enable the generated pre-gate sidecar.json (disabled by default, every ${recommendedInterval} min). It runs \`perry watchers gate\` deterministically with zero LLM cost and wakes a conversation only when a watcher is due or deferred alerts are ready.`,
        "- Confirm the narrow mcp(...) access_grants in the Antigravity UI before enabling.",
        ...(warnings ? [`- Warning: ${warnings[0]}`] : []),
      ].join("\n");
      return {
        strategy,
        instructions,
        prompt,
        recommended_interval_minutes: recommendedInterval,
        sidecar,
        ...(warnings ? { warnings } : {}),
      };
    }

    if (platform === "claude") {
      const instructions = [
        `Claude setup (${strategy}):`,
        "- Event-triggered GitHub watchers: create a Claude Cloud Routine triggered by GitHub events (or HTTP API) with Mobile Push enabled.",
        `- All other watchers (calendar, email, web, tasks, custom): create one shared Claude Cloud Routine (/schedule) every ${recommendedInterval} min in ${timezone} using official connectors and Mobile Push.`,
        "- If using an isolated `perry mcp --watcher-mode` profile, register it explicitly as a separate stdio MCP server and keep the Silence-on-Git rule (send nothing when there are no new items).",
      ].join("\n");
      return {
        strategy,
        instructions,
        prompt,
        recommended_interval_minutes: recommendedInterval,
      };
    }

    const instructions = [
      `Codex setup (${strategy} — event triggers and cron schedules are separate automations in Codex):`,
      "- Event-Triggered Automation (Scheduled section): use native Gmail or GitHub triggers for email/github watchers (instant delivery into Scheduled inbox).",
      `- Scheduled Automation (single sweep): run every ${recommendedInterval} min in ${timezone} for calendar, web, tasks, and custom watchers; register an isolated \`perry mcp --watcher-mode\` stdio profile explicitly if used.`,
      "- Speed tip: to get near-instant alerts for a calendar, tracker, or other service without custom scripts, turn on that service's built-in email notifications to Gmail so Codex's native Gmail trigger catches them automatically.",
    ].join("\n");
    return {
      strategy,
      instructions,
      prompt,
      recommended_interval_minutes: recommendedInterval,
    };
  }
}
