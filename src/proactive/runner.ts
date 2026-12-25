import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SCHEDULE_CONFIG,
  buildSessionBriefing,
  getLocalDateAndTime,
} from "../core/briefing.js";
import type { TrustManager } from "../core/trust.js";
import {
  WatcherManager,
  collectDeferredAlerts,
  pushUniqueTimestamp,
} from "../core/watchers.js";
import type {
  ProfileData,
  RitualRunData,
  RitualType,
  ScheduleConfig,
  SessionBriefing,
  VaultEventEnvelope,
  WatcherStateData,
} from "../types.js";
import type { VaultStore } from "../vault/store.js";
import {
  isWithinQuietHours,
  sendOsNotification,
  type NotificationResult,
} from "./notifier.js";

import {
  SAFE_READ_ONLY_PERRY_TOOLS,
  buildHeadlessAllowlist,
  isSafeApprovedTool,
} from "./allowlist.js";

export { SAFE_READ_ONLY_PERRY_TOOLS, buildHeadlessAllowlist, isSafeApprovedTool };

export type CanonicalRitualType = "morning" | "evening" | "weekly" | "reminders";

const VALID_RITUAL_TYPES = new Set<RitualType>([
  "morning",
  "evening",
  "weekly",
  "reminders",
  "deadline",
]);

const ONE_HOUR_MS = 60 * 60 * 1000;
const HEADLESS_TIMEOUT_MS = 60_000;
const HEADLESS_MAX_BUFFER = 2 * 1024 * 1024;
const SAFE_READ_ONLY_PERRY_SET = new Set<string>(SAFE_READ_ONLY_PERRY_TOOLS);
const STALE_LOCK_MS = 60 * 1000;
const LOCK_WAIT_MS = 15;
const LOCK_MAX_WAIT_MS = 10 * 1000;
const inProcessVaultLocks = new Map<string, Promise<void>>();

const RITUAL_TITLES: Record<CanonicalRitualType, string> = {
  morning: "Morning plan",
  evening: "Evening check-in",
  weekly: "Weekly review",
  reminders: "Reminders",
};

export type HeadlessInvoker = (input: {
  ritual: CanonicalRitualType;
  prompt: string;
  allowlist: string[];
  activeEngine: "claude" | "codex";
  localDate: string;
}) => Promise<string>;

export type CliExecFn = (
  file: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number; windowsHide: boolean; cwd?: string }
) => Promise<{ stdout: string; stderr: string }>;

function defaultCliExec(
  file: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number; windowsHide: boolean; cwd?: string }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...opts, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

async function resolvePerryMcpCommand(
  workspaceDir: string,
  explicitBin?: string
): Promise<{ command: string; args: string[] }> {
  let bin: string;
  if (explicitBin !== undefined && explicitBin.trim().length > 0) {
    bin = explicitBin.trim();
  } else {
    const bundled = path.join(workspaceDir, ".perry", "bin", "perry.mjs");
    try {
      await access(bundled);
      bin = bundled;
    } catch {
      bin = "perry";
    }
  }
  const isJsBin = /\.(mjs|cjs|js)$/i.test(bin);
  return {
    command: isJsBin ? process.execPath : bin,
    args: [
      ...(isJsBin ? [bin] : []),
      "mcp",
      "--read-only",
      "--workspace",
      workspaceDir,
    ],
  };
}

export function createCliHeadlessInvoker(opts?: {
  workspaceDir?: string;
  timeoutMs?: number;
  perryBin?: string;
  execImpl?: CliExecFn;
}): HeadlessInvoker {
  const execImpl = opts?.execImpl ?? defaultCliExec;
  const timeout = opts?.timeoutMs ?? HEADLESS_TIMEOUT_MS;
  const resolvedWs = path.resolve(
    opts?.workspaceDir ?? process.env.PERRY_AGENT_HOME ?? process.cwd()
  );

  return async ({ prompt, allowlist, activeEngine }) => {
    const execOpts = {
      timeout,
      maxBuffer: HEADLESS_MAX_BUFFER,
      windowsHide: true,
      ...(resolvedWs ? { cwd: resolvedWs } : {}),
    };

    if (activeEngine === "codex") {
      const { stdout } = await execImpl(
        "codex",
        ["exec", "--sandbox", "read-only", prompt],
        execOpts
      );
      const trimmed = typeof stdout === "string" ? stdout.trim() : "";
      if (trimmed.length === 0) {
        throw new Error("Headless codex returned empty output");
      }
      return trimmed;
    }

    const mappedTools = allowlist.map((tool) =>
      SAFE_READ_ONLY_PERRY_SET.has(tool) ? `mcp__perry-agent__${tool}` : tool
    );
    const mcpServer = await resolvePerryMcpCommand(resolvedWs, opts?.perryBin);
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "perry-mcp-"));
    const mcpConfigPath = path.join(tmpDir, "mcp.json");
    try {
      await writeFile(
        mcpConfigPath,
        JSON.stringify(
          { mcpServers: { "perry-agent": mcpServer } },
          null,
          2
        ),
        { encoding: "utf8", mode: 0o600 }
      );
      const { stdout } = await execImpl(
        "claude",
        [
          "-p",
          prompt,
          "--mcp-config",
          mcpConfigPath,
          "--allowedTools",
          mappedTools.join(","),
          "--output-format",
          "text",
        ],
        execOpts
      );
      const trimmed = typeof stdout === "string" ? stdout.trim() : "";
      if (trimmed.length === 0) {
        throw new Error("Headless claude returned empty output");
      }
      return trimmed;
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

export type NotifyFn = (
  title: string,
  body: string,
  opts?: {
    schedule?: ScheduleConfig;
    now?: Date;
    recentSentTimestampsMs?: number[];
  }
) => Promise<NotificationResult>;

export function canonicalRitualType(ritual: RitualType): CanonicalRitualType {
  if (!VALID_RITUAL_TYPES.has(ritual)) {
    throw new Error(`Invalid ritual type: ${String(ritual)}`);
  }
  return ritual === "deadline" ? "reminders" : ritual;
}

export async function readScheduleConfig(store: VaultStore): Promise<ScheduleConfig> {
  const byDefault = await store.get<ScheduleConfig>("schedule", "default");
  const stored = byDefault?.data ?? (await store.list<ScheduleConfig>("schedule"))[0]?.data;
  return {
    ...DEFAULT_SCHEDULE_CONFIG,
    ...(stored ?? {}),
    enabled_rituals: [
      ...(stored?.enabled_rituals ?? DEFAULT_SCHEDULE_CONFIG.enabled_rituals),
    ],
    approved_background_connectors: [
      ...(stored?.approved_background_connectors ??
        DEFAULT_SCHEDULE_CONFIG.approved_background_connectors ??
        []),
    ],
  };
}

export async function readProfileTimezone(store: VaultStore): Promise<string | undefined> {
  const byDefault = await store.get<ProfileData>("profile", "default");
  if (byDefault) return byDefault.data.timezone;
  const list = await store.list<ProfileData>("profile");
  return list[0]?.data.timezone;
}

async function withInProcessLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessVaultLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  inProcessVaultLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (inProcessVaultLocks.get(key) === tail) {
      inProcessVaultLocks.delete(key);
    }
  }
}

function getPerUserLockDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "perry-agent", "locks");
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (
    env.XDG_RUNTIME_DIR &&
    env.XDG_RUNTIME_DIR.length > 0 &&
    path.isAbsolute(env.XDG_RUNTIME_DIR)
  ) {
    return path.join(env.XDG_RUNTIME_DIR, "perry-agent");
  }
  return path.join(os.tmpdir(), `perry-agent-${uid}`);
}

async function ensurePerUserLockDir(): Promise<string> {
  const lockDir = getPerUserLockDir();
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(lockDir);
  if (!dirStat.isDirectory()) {
    throw new Error(`Ritual lock directory is not a real directory: ${lockDir}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error(`Ritual lock directory is not owned by current user: ${lockDir}`);
    }
    if ((dirStat.mode & 0o077) !== 0) {
      throw new Error(
        `Ritual lock directory must not be accessible to group/others: ${lockDir}`
      );
    }
  }
  return lockDir;
}

async function withFileLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = await ensurePerUserLockDir();
  const lockHash = createHash("sha256").update(lockKey).digest("hex").slice(0, 32);
  const lockPath = path.join(lockDir, `perry-ritual-${lockHash}.lock`);
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.close();
      } catch (closeErr) {
        await unlink(lockPath).catch(() => {});
        throw closeErr;
      }
      acquired = true;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const st = await lstat(lockPath);
        if (st.isFile() && Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch (statErr) {
        if ((statErr as { code?: unknown }).code === "ENOENT") {
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ritual lock (${lockHash})`);
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

async function withVaultRitualLock<T>(
  vaultId: string,
  fn: () => Promise<T>
): Promise<T> {
  return withInProcessLock(vaultId, () => withFileLock(vaultId, fn));
}

function buildHeadlessPrompt(
  ritual: CanonicalRitualType,
  localDate: string,
  activeEngine?: "claude" | "codex"
): string {
  const mcpBoundary =
    activeEngine === "codex"
      ? "Codex runs with `exec --sandbox read-only` and no per-invocation `--mcp-config`, so use only read-only Perry/external MCP tools preconfigured in Codex (or state honestly when data is unavailable)."
      : "Claude runs with a temporary read-only MCP config (`perry mcp --read-only --workspace <dir>`) and read-only tools only.";
  return [
    `Run the ${ritual} ritual for ${localDate} using read-only access only.`,
    mcpBoundary,
    "Summarize concisely for mobile (short bullets, no wide tables).",
    "Never send messages, modify external systems, delete files, write to perry_schedule/perry_approvals/perry_memory, or loosen trust policies; runRitual records ritual_run automatically.",
  ].join(" ");
}

function formatDeterministicSummary(
  ritual: CanonicalRitualType,
  briefing: SessionBriefing,
  localDate: string,
  fallbackFrom?: "claude" | "codex"
): string {
  const lines: string[] = [];

  if (ritual === "reminders") {
    if (briefing.pending_approvals.length > 0) {
      const count = briefing.pending_approvals.length;
      lines.push(
        `- ${count} pending approval${count === 1 ? "" : "s"} awaiting confirmation.`
      );
    }
    for (const task of briefing.urgent_tasks) {
      const tag =
        task.status === "waiting"
          ? task.waiting_on
            ? `waiting on ${task.waiting_on}`
            : "waiting"
          : task.priority ?? "due";
      lines.push(`- ${task.title} (${tag})`);
    }
  } else if (briefing.bullets.length > 0) {
    for (const bullet of briefing.bullets) {
      lines.push(`- ${bullet}`);
    }
  } else {
    lines.push(`- No urgent items or pending approvals for ${localDate}.`);
  }

  if (fallbackFrom) {
    lines.push(
      `Fallback (${fallbackFrom} unavailable): switch engine between Antigravity, Claude, or Codex.`
    );
  }

  return lines.join("\n");
}

export function extractRecentSentTimestampsMs(
  runs: VaultEventEnvelope<RitualRunData>[],
  nowMs: number
): number[] {
  const timestamps: number[] = [];
  for (const env of runs) {
    if (env.data.status !== "completed" && env.data.status !== "started") continue;
    if (
      env.data.delivered_via === "quiet_hours" ||
      env.data.delivered_via === "rate_limited" ||
      env.data.delivered_via === "suppressed"
    ) {
      continue;
    }
    const parsedRanAt = Date.parse(env.data.ran_at);
    const ts = Number.isFinite(parsedRanAt) ? parsedRanAt : env.timestamp_ms;
    if (Number.isFinite(ts) && ts <= nowMs && nowMs - ts < ONE_HOUR_MS) {
      timestamps.push(ts);
    }
  }
  return timestamps;
}

export function extractRecentWatcherNotificationTimestampsMs(
  states: VaultEventEnvelope<WatcherStateData>[],
  nowMs: number
): number[] {
  const timestamps: number[] = [];
  for (const env of states) {
    const rawList = env.data?.recent_notification_timestamps_ms;
    if (!Array.isArray(rawList)) continue;
    const perWatcher = new Set<number>();
    for (const ts of rawList) {
      if (
        typeof ts === "number" &&
        Number.isFinite(ts) &&
        ts >= 0 &&
        ts <= nowMs &&
        nowMs - ts < ONE_HOUR_MS
      ) {
        perWatcher.add(ts);
      }
    }
    timestamps.push(...perWatcher);
  }
  return timestamps;
}

export async function flushDeferredWatcherAlerts(
  store: VaultStore,
  trust: TrustManager,
  opts?: { now?: Date; notify?: NotifyFn }
): Promise<{
  flushed: number;
  skipped_reason?: "quiet_hours" | "rate_limited" | "empty";
  written: boolean;
}> {
  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();
  const manifest = await store.ensureInitialized();
  const notifyFn = opts?.notify ?? sendOsNotification;

  return withVaultRitualLock(manifest.vault_id, async () => {
    const [schedule, profileTz] = await Promise.all([
      readScheduleConfig(store),
      readProfileTimezone(store),
    ]);
    const effectiveTz = profileTz?.trim() || schedule.timezone;
    const { timeZone } = getLocalDateAndTime(now, effectiveTz);
    const effectiveSchedule: ScheduleConfig = { ...schedule, timezone: timeZone };
    const inQuietHours = isWithinQuietHours(
      now,
      effectiveSchedule.quiet_hours_start,
      effectiveSchedule.quiet_hours_end,
      effectiveSchedule.timezone
    );

    const manager = new WatcherManager(store, trust);
    const enabledWatchers = await manager.list({ enabled_only: true });
    const hasAnyDeferred = enabledWatchers.some((entry) => {
      const acked = new Set(entry.state.acked_deferred_hashes);
      return entry.state.deferred_alerts.some((a) => !acked.has(a.item_hash));
    });
    if (!hasAnyDeferred) {
      return { flushed: 0, skipped_reason: "empty", written: false };
    }

    const readyAlerts = collectDeferredAlerts(enabledWatchers, inQuietHours);
    if (readyAlerts.length === 0) {
      return { flushed: 0, skipped_reason: "quiet_hours", written: false };
    }

    const [existingRuns, existingStates] = await Promise.all([
      store.list<RitualRunData>("ritual_run"),
      store.list<WatcherStateData>("watcher_state"),
    ]);
    const recentSentTimestampsMs = [
      ...extractRecentSentTimestampsMs(existingRuns, nowMs),
      ...extractRecentWatcherNotificationTimestampsMs(existingStates, nowMs),
    ];
    const maxPerHour = effectiveSchedule.max_notifications_per_hour;
    if (
      !Number.isFinite(maxPerHour) ||
      maxPerHour <= 0 ||
      recentSentTimestampsMs.length >= maxPerHour
    ) {
      return { flushed: 0, skipped_reason: "rate_limited", written: false };
    }

    const scheduleForNotify: ScheduleConfig = inQuietHours
      ? {
          ...effectiveSchedule,
          quiet_hours_start: "00:00",
          quiet_hours_end: "00:00",
        }
      : effectiveSchedule;

    const deliveredByWatcher = new Map<
      string,
      { hashes: string[]; timestamps: number[] }
    >();
    let flushed = 0;
    let skippedReason: "quiet_hours" | "rate_limited" | undefined;
    let written = false;
    let notifyError: unknown;
    let hasNotifyError = false;

    try {
      for (const alert of readyAlerts) {
        if (recentSentTimestampsMs.length >= maxPerHour) {
          skippedReason = "rate_limited";
          break;
        }
        const title = `${alert.watcher_title}: ${alert.title}`;
        const body = alert.suggested_action
          ? `${alert.summary}\nSuggested: ${alert.suggested_action}`
          : alert.summary;
        const notifyResult = await notifyFn(title, body, {
          schedule: scheduleForNotify,
          now,
          recentSentTimestampsMs,
        });
        if (!notifyResult.sent) {
          skippedReason = notifyResult.reason;
          break;
        }
        const ts = pushUniqueTimestamp(recentSentTimestampsMs, nowMs);
        flushed += 1;
        let bucket = deliveredByWatcher.get(alert.watcher_id);
        if (!bucket) {
          bucket = { hashes: [], timestamps: [] };
          deliveredByWatcher.set(alert.watcher_id, bucket);
        }
        bucket.hashes.push(alert.item_hash);
        bucket.timestamps.push(ts);
      }
    } catch (err) {
      notifyError = err;
      hasNotifyError = true;
    }

    let firstPersistError: unknown;
    let hasPersistError = false;
    for (const [watcherId, bucket] of deliveredByWatcher.entries()) {
      try {
        const ackRes = await manager.ackDeferred(watcherId, bucket.hashes, {
          notificationTimestampsMs: bucket.timestamps,
          refMs: nowMs,
        });
        if (ackRes.written) {
          written = true;
        }
      } catch (err) {
        if (!hasPersistError) {
          firstPersistError = err;
          hasPersistError = true;
        }
      }
    }

    if (hasNotifyError) {
      throw notifyError;
    }
    if (hasPersistError) {
      throw firstPersistError;
    }

    if (flushed === 0) {
      return {
        flushed: 0,
        ...(skippedReason ? { skipped_reason: skippedReason } : {}),
        written,
      };
    }
    return { flushed, written };
  });
}

function makeRitualRunId(canonicalRitual: CanonicalRitualType, localDate: string): string {
  const digest = createHash("sha256")
    .update(`${canonicalRitual}|${localDate}`)
    .digest("hex")
    .slice(0, 32);
  return `ritual-${digest}`;
}

export async function runRitual(
  store: VaultStore,
  trust: TrustManager,
  ritual: RitualType,
  opts?: {
    now?: Date;
    activeEngine?: "claude" | "codex" | "deterministic";
    approvedReadOnlyTools?: string[];
    invokeHeadless?: HeadlessInvoker;
    notify?: NotifyFn;
  }
): Promise<{
  status: "sent" | "skipped_duplicate" | "skipped_empty" | "fallback_sent";
  summary?: string;
  reason?: "quiet_hours" | "rate_limited";
}> {
  const canonicalRitual = canonicalRitualType(ritual);
  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();

  const manifest = await store.ensureInitialized();
  const [schedule, profileTz] = await Promise.all([
    readScheduleConfig(store),
    readProfileTimezone(store),
  ]);

  const effectiveTz = profileTz?.trim() || schedule.timezone;
  const { localDate, timeZone } = getLocalDateAndTime(now, effectiveTz);
  const effectiveSchedule: ScheduleConfig = { ...schedule, timezone: timeZone };
  const runId = makeRitualRunId(canonicalRitual, localDate);
  const ranAt = now.toISOString();

  // Serialize dedup check, quiet-hours/rate-limit check, and "started" persistence
  // across concurrent calls and processes without polluting vault/ with lock files.
  const gate = await withVaultRitualLock(manifest.vault_id, async (): Promise<
    | {
        proceed: false;
        result: {
          status: "skipped_duplicate" | "skipped_empty";
          reason?: "quiet_hours" | "rate_limited";
        };
      }
    | {
        proceed: true;
        briefing: SessionBriefing;
        recentSentTimestampsMs: number[];
      }
  > => {
    const [existingRuns, existingWatcherStates] = await Promise.all([
      store.list<RitualRunData>("ritual_run"),
      store.list<WatcherStateData>("watcher_state"),
    ]);
    const alreadyRan = existingRuns.some((env) => {
      if (!VALID_RITUAL_TYPES.has(env.data.ritual_type)) return false;
      return (
        canonicalRitualType(env.data.ritual_type) === canonicalRitual &&
        env.data.local_date === localDate &&
        env.data.status !== "failed"
      );
    });
    if (alreadyRan) {
      return { proceed: false, result: { status: "skipped_duplicate" } };
    }

    const briefing = await buildSessionBriefing(store, trust, now);

    if (
      canonicalRitual === "reminders" &&
      briefing.urgent_tasks.length === 0 &&
      briefing.pending_approvals.length === 0
    ) {
      return { proceed: false, result: { status: "skipped_empty" } };
    }

    const recentSentTimestampsMs = [
      ...extractRecentSentTimestampsMs(existingRuns, nowMs),
      ...extractRecentWatcherNotificationTimestampsMs(existingWatcherStates, nowMs),
    ];

    // Enforce quiet hours and rate limit BEFORE recording "started" or invoking headless AI,
    // so suppressed rituals do not burn quota and can retry cleanly once the window opens.
    if (
      isWithinQuietHours(
        now,
        effectiveSchedule.quiet_hours_start,
        effectiveSchedule.quiet_hours_end,
        effectiveSchedule.timezone
      )
    ) {
      return {
        proceed: false,
        result: { status: "skipped_empty", reason: "quiet_hours" },
      };
    }
    const maxPerHour = effectiveSchedule.max_notifications_per_hour;
    if (
      !Number.isFinite(maxPerHour) ||
      maxPerHour <= 0 ||
      recentSentTimestampsMs.length >= maxPerHour
    ) {
      return {
        proceed: false,
        result: { status: "skipped_empty", reason: "rate_limited" },
      };
    }

    // Persist deduplication marker BEFORE invoking headless AI or delivering the notification.
    await store.put<RitualRunData>(
      "ritual_run",
      runId,
      {
        ritual_type: canonicalRitual,
        local_date: localDate,
        status: "started",
        ran_at: ranAt,
      },
      { mergeFields: false }
    );

    return { proceed: true, briefing, recentSentTimestampsMs };
  });

  if (!gate.proceed) {
    if (canonicalRitual === "reminders") {
      const flushRes = await flushDeferredWatcherAlerts(store, trust, {
        now,
        notify: opts?.notify,
      });
      if (flushRes.flushed > 0) {
        return {
          status: "sent",
          summary: `Flushed ${flushRes.flushed} deferred watcher alert${flushRes.flushed === 1 ? "" : "s"}.`,
        };
      }
      if (
        gate.result.status === "skipped_empty" &&
        !gate.result.reason &&
        (flushRes.skipped_reason === "quiet_hours" ||
          flushRes.skipped_reason === "rate_limited")
      ) {
        return { status: "skipped_empty", reason: flushRes.skipped_reason };
      }
    }
    return gate.result;
  }
  const { briefing, recentSentTimestampsMs } = gate;

  const activeEngine = opts?.activeEngine ?? "deterministic";
  const allowlist = buildHeadlessAllowlist(
    opts?.approvedReadOnlyTools ?? schedule.approved_background_connectors
  );

  let summary: string;
  let fallbackUsed = false;
  let resultStatus: "sent" | "fallback_sent" = "sent";

  if (opts?.invokeHeadless && activeEngine !== "deterministic") {
    try {
      const response = await opts.invokeHeadless({
        ritual: canonicalRitual,
        prompt: buildHeadlessPrompt(canonicalRitual, localDate, activeEngine),
        allowlist,
        activeEngine,
        localDate,
      });
      const trimmed = typeof response === "string" ? response.trim() : "";
      if (trimmed.length === 0) {
        throw new Error("Empty headless response");
      }
      summary = trimmed;
    } catch {
      fallbackUsed = true;
      resultStatus = "fallback_sent";
      summary = formatDeterministicSummary(
        canonicalRitual,
        briefing,
        localDate,
        activeEngine
      );
    }
  } else {
    summary = formatDeterministicSummary(canonicalRitual, briefing, localDate);
  }

  const title = `${briefing.assistant_name} — ${RITUAL_TITLES[canonicalRitual]} (${localDate})`;
  const notifyFn = opts?.notify ?? sendOsNotification;

  let notifyResult: NotificationResult;
  try {
    notifyResult = await notifyFn(title, summary, {
      schedule: effectiveSchedule,
      now,
      recentSentTimestampsMs,
    });
  } catch (err) {
    await store.put<RitualRunData>(
      "ritual_run",
      runId,
      {
        ritual_type: canonicalRitual,
        local_date: localDate,
        status: "failed",
        summary,
        fallback_used: fallbackUsed,
        ran_at: ranAt,
      },
      { mergeFields: false }
    );
    throw err;
  }

  if (!notifyResult.sent) {
    await store.put<RitualRunData>(
      "ritual_run",
      runId,
      {
        ritual_type: canonicalRitual,
        local_date: localDate,
        status: "failed",
        summary,
        delivered_via: notifyResult.reason ?? "suppressed",
        fallback_used: fallbackUsed,
        ran_at: ranAt,
      },
      { mergeFields: false }
    );
    if (canonicalRitual === "reminders") {
      const flushRes = await flushDeferredWatcherAlerts(store, trust, {
        now,
        notify: opts?.notify,
      });
      if (flushRes.flushed > 0) {
        return {
          status: "sent",
          summary: `Flushed ${flushRes.flushed} deferred watcher alert${flushRes.flushed === 1 ? "" : "s"}.`,
        };
      }
    }
    return {
      status: "skipped_empty",
      ...(notifyResult.reason ? { reason: notifyResult.reason } : {}),
    };
  }

  await store.put<RitualRunData>(
    "ritual_run",
    runId,
    {
      ritual_type: canonicalRitual,
      local_date: localDate,
      status: "completed",
      summary,
      delivered_via: "os_notification",
      fallback_used: fallbackUsed,
      ran_at: ranAt,
    },
    { mergeFields: false }
  );

  if (canonicalRitual === "reminders") {
    try {
      await flushDeferredWatcherAlerts(store, trust, {
        now,
        notify: opts?.notify,
      });
    } catch {
      // Reminders ritual is already completed and deduplicated; un-acked
      // deferred watcher alerts remain queued for the next reminders run.
    }
  }

  return { status: resultStatus, summary };
}
