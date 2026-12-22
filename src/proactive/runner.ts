import { createHash } from "node:crypto";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SCHEDULE_CONFIG,
  buildSessionBriefing,
  getLocalDateAndTime,
} from "../core/briefing.js";
import type { TrustManager } from "../core/trust.js";
import type {
  ProfileData,
  RitualRunData,
  RitualType,
  ScheduleConfig,
  SessionBriefing,
  VaultEventEnvelope,
} from "../types.js";
import type { VaultStore } from "../vault/store.js";
import {
  isWithinQuietHours,
  sendOsNotification,
  type NotificationResult,
} from "./notifier.js";

export type CanonicalRitualType = "morning" | "evening" | "weekly" | "reminders";

const VALID_RITUAL_TYPES = new Set<RitualType>([
  "morning",
  "evening",
  "weekly",
  "reminders",
  "deadline",
]);

export const SAFE_READ_ONLY_PERRY_TOOLS: readonly string[] = Object.freeze([
  "perry_session_briefing",
  "perry_tasks",
  "perry_life_tracker",
  "perry_research",
  "perry_memory",
  "perry_comms_snapshot",
  "perry_approvals",
  "perry_handoff",
  "perry_schedule",
]);

const SAFE_READ_ONLY_PERRY_SET = new Set<string>(SAFE_READ_ONLY_PERRY_TOOLS);
const SAFE_TOOL_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ONE_HOUR_MS = 60 * 60 * 1000;
const STALE_LOCK_MS = 60 * 1000;
const LOCK_WAIT_MS = 15;
const LOCK_MAX_WAIT_MS = 10 * 1000;
const inProcessVaultLocks = new Map<string, Promise<void>>();

const ALLOWED_READ_ONLY_VERBS = new Set<string>([
  "list",
  "get",
  "read",
  "search",
  "find",
  "lookup",
  "view",
  "show",
  "count",
  "summarize",
  "digest",
  "check",
  "status",
]);

const FORBIDDEN_TOOL_TOKENS = new Set<string>([
  "write",
  "send",
  "sendmail",
  "deliver",
  "dm",
  "mail",
  "email",
  "message",
  "comment",
  "delete",
  "del",
  "remove",
  "rm",
  "unlink",
  "purge",
  "erase",
  "trash",
  "destroy",
  "drop",
  "dropdb",
  "truncate",
  "alter",
  "replace",
  "cancel",
  "reschedule",
  "close",
  "reopen",
  "complete",
  "resolve",
  "assign",
  "mark",
  "flag",
  "pay",
  "payment",
  "payments",
  "invoice",
  "checkout",
  "wire",
  "charge",
  "purchase",
  "buy",
  "sell",
  "order",
  "withdraw",
  "transfer",
  "refund",
  "exec",
  "execute",
  "eval",
  "spawn",
  "curl",
  "wget",
  "shell",
  "bash",
  "cmd",
  "powershell",
  "terminal",
  "click",
  "submit",
  "post",
  "push",
  "put",
  "patch",
  "update",
  "upsert",
  "create",
  "insert",
  "add",
  "append",
  "modify",
  "edit",
  "set",
  "reply",
  "forward",
  "compose",
  "book",
  "invite",
  "publish",
  "merge",
  "commit",
  "apply",
  "deploy",
  "sign",
  "import",
  "export",
  "subscribe",
  "unsubscribe",
  "trigger",
  "dispatch",
  "invoke",
  "decline",
  "share",
  "enable",
  "disable",
  "and",
  "or",
  "then",
  "loosen",
  "escalate",
  "approve",
  "grant",
  "revoke",
  "archive",
  "forget",
  "clear",
  "reset",
  "sync",
  "notify",
  "call",
  "run",
  "install",
  "uninstall",
  "upload",
  "move",
  "rename",
  "copy",
  "chmod",
  "chown",
]);

const FORBIDDEN_TOOL_SUBSTRINGS: readonly string[] = [
  "sendmail",
  "dropdb",
  "checkout",
  "removetask",
  "deletetask",
  "deletemail",
  "deletefile",
  "removefile",
  "removeitem",
  "deleteitem",
  "sendemail",
  "sendmessage",
  "writefile",
  "unsubscribe",
  "withdraw",
  "truncate",
  "uninstall",
  "reschedule",
  "overwrite",
  "dispatch",
  "broadcast",
  "remove",
  "delete",
  "destroy",
  "unlink",
];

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

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSafeApprovedTool(rawName: string): boolean {
  if (typeof rawName !== "string") return false;
  const name = rawName.trim();
  if (name.length === 0 || name.includes("*") || name.includes("?")) {
    return false;
  }
  if (!SAFE_TOOL_NAME_REGEX.test(name)) {
    return false;
  }

  // Any name mentioning "perry" must match SAFE_READ_ONLY_PERRY_TOOLS verbatim.
  if (name.toLowerCase().includes("perry")) {
    return SAFE_READ_ONLY_PERRY_SET.has(name);
  }

  const allTokens = splitIdentifierTokens(name);
  if (allTokens.length === 0) return false;
  if (allTokens.some((tok) => FORBIDDEN_TOOL_TOKENS.has(tok))) {
    return false;
  }
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (FORBIDDEN_TOOL_SUBSTRINGS.some((sub) => compact.includes(sub))) {
    return false;
  }

  // Third-party connectors must start their tool segment with a read-only verb.
  // Flat single-segment names (<service>_<verb>_<obj>) may place the verb at token index 1.
  const segments = name.split(/[:/.]|__/).filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? name;
  const actionTokens = splitIdentifierTokens(lastSegment);
  if (actionTokens.length === 0) return false;
  return (
    ALLOWED_READ_ONLY_VERBS.has(actionTokens[0]) ||
    (segments.length === 1 &&
      actionTokens.length >= 3 &&
      ALLOWED_READ_ONLY_VERBS.has(actionTokens[1]))
  );
}

export function buildHeadlessAllowlist(approvedReadOnlyTools?: string[]): string[] {
  const result = new Set<string>(SAFE_READ_ONLY_PERRY_TOOLS);
  if (!approvedReadOnlyTools) {
    return [...result];
  }
  for (const raw of approvedReadOnlyTools) {
    if (isSafeApprovedTool(raw)) {
      result.add(raw.trim());
    }
  }
  return [...result];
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

function buildHeadlessPrompt(ritual: CanonicalRitualType, localDate: string): string {
  return [
    `Run the ${ritual} ritual for ${localDate} using read-only MCP access (perry mcp --read-only) and read-only tools only.`,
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
    const existingRuns = await store.list<RitualRunData>("ritual_run");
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

    const recentSentTimestampsMs = extractRecentSentTimestampsMs(existingRuns, nowMs);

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
        prompt: buildHeadlessPrompt(canonicalRitual, localDate),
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

  return { status: resultStatus, summary };
}
