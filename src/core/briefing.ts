import type {
  BriefingGoal,
  BriefingHabit,
  BriefingLifeLog,
  BriefingMemory,
  BriefingProfile,
  BriefingTask,
  CommsSnapshotData,
  DeferredBriefingAlert,
  GoalData,
  HabitData,
  HandoffData,
  LifeLogData,
  MemoryData,
  OnboardingData,
  ProfileData,
  RitualRunData,
  RitualType,
  ScheduleConfig,
  SessionBriefing,
  TaskData,
  WatcherData,
  WatcherStateData,
} from "../types.js";
import type { VaultStore } from "../vault/store.js";
import type { TrustManager } from "./trust.js";

export const MAX_BRIEFING_BULLETS = 7;
const MAX_URGENT_TASKS = 5;
const MAX_KEY_MEMORIES = 8;
const MAX_ACTIVE_GOALS = 5;
const MAX_ACTIVE_HABITS = 5;
const MAX_RECENT_LIFE_LOGS = 5;
const MEMORY_CONTENT_MAX_LEN = 200;
const LIFE_LOG_SUMMARY_MAX_LEN = 160;
const STALE_TASK_DAYS = 3;
const LIFE_LOG_WINDOW_DAYS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MORNING_TIME = "08:30";
const DEFAULT_SNAPSHOT_FRESH_MS = DAY_MS;

const PRIORITY_RANK: Record<NonNullable<TaskData["priority"]>, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

const MEMORY_IMPORTANCE_RANK: Record<
  NonNullable<MemoryData["importance"]>,
  number
> = {
  high: 0,
  normal: 1,
  low: 2,
};

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export const DEFAULT_SCHEDULE_CONFIG: Readonly<ScheduleConfig> = Object.freeze({
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  morning_time: DEFAULT_MORNING_TIME,
  evening_time: "20:30",
  weekly_day: 0,
  weekly_time: "18:00",
  quiet_hours_start: "22:00",
  quiet_hours_end: "08:00",
  max_notifications_per_hour: 3,
  enabled_rituals: ["morning", "evening", "weekly", "reminders"] as RitualType[],
  approved_background_connectors: [],
  sidecar_enabled: false,
});

function createDateFormatter(timeZone?: string): {
  formatter: Intl.DateTimeFormat;
  timeZone: string;
} {
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (timeZone && timeZone.trim().length > 0) {
    try {
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: timeZone.trim(),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      return { formatter, timeZone: timeZone.trim() };
    } catch {
      // Fall back to system local timezone on invalid IANA zone
    }
  }
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: fallbackTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return { formatter, timeZone: fallbackTz };
}

export function getLocalDateAndTime(
  date: Date,
  timeZone?: string
): { localDate: string; localTime: string; timeZone: string } {
  const { formatter, timeZone: effectiveTz } = createDateFormatter(timeZone);
  const parts = formatter.formatToParts(date);
  const lookup = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "00";
  const year = lookup("year");
  const month = lookup("month");
  const day = lookup("day");
  const rawHour = lookup("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = lookup("minute");
  return {
    localDate: `${year}-${month}-${day}`,
    localTime: `${hour}:${minute}`,
    timeZone: effectiveTz,
  };
}

function getLocalWeekday(date: Date, timeZone: string): number {
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
  }).format(date);
  return WEEKDAY_INDEX[short] ?? date.getUTCDay();
}

function parseIsoDateUtcMs(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  return new Date(parseIsoDateUtcMs(isoDate) + deltaDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function diffIsoDays(a: string, b: string): number {
  return Math.round((parseIsoDateUtcMs(a) - parseIsoDateUtcMs(b)) / DAY_MS);
}

function toCanonicalRitual(ritual: RitualType): RitualType {
  return ritual === "deadline" ? "reminders" : ritual;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function buildBriefingProfile(profile: ProfileData | null): BriefingProfile | undefined {
  if (!profile) return undefined;
  const user_name = nonEmptyString(profile.user_name);
  const roles =
    Array.isArray(profile.roles) && profile.roles.length > 0
      ? profile.roles
      : undefined;
  const daily_rhythm = nonEmptyString(profile.daily_rhythm);
  const timezone = nonEmptyString(profile.timezone);
  const notes = nonEmptyString(profile.notes);
  const projection: BriefingProfile = {
    ...(user_name !== undefined ? { user_name } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(daily_rhythm !== undefined ? { daily_rhythm } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
  return Object.keys(projection).length > 0 ? projection : undefined;
}

export function checkCommsSnapshotFreshness(
  snapshot: CommsSnapshotData | null,
  now: Date
): { fresh: boolean; stale_reason?: string } {
  if (!snapshot) {
    return { fresh: false, stale_reason: "missing" };
  }
  const nowMs = now.getTime();
  if (snapshot.fresh_until) {
    const freshUntilMs = Date.parse(snapshot.fresh_until);
    if (Number.isFinite(freshUntilMs)) {
      return freshUntilMs >= nowMs
        ? { fresh: true }
        : { fresh: false, stale_reason: `expired at ${snapshot.fresh_until}` };
    }
  }
  const capturedMs = Date.parse(snapshot.captured_at);
  if (!Number.isFinite(capturedMs)) {
    return { fresh: false, stale_reason: "invalid captured_at timestamp" };
  }
  if (nowMs - capturedMs <= DEFAULT_SNAPSHOT_FRESH_MS) {
    return { fresh: true };
  }
  return { fresh: false, stale_reason: "older than 24 hours" };
}

function truncate(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function getDueLocalDate(dueAt: string, timeZone: string): string | null {
  const trimmed = dueAt.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const dueMs = Date.parse(trimmed);
  if (!Number.isFinite(dueMs)) return null;
  return getLocalDateAndTime(new Date(dueMs), timeZone).localDate;
}

function isUrgentTask(task: TaskData, localDate: string, nowMs: number, timeZone: string): boolean {
  if (task.status === "completed") return false;
  if (task.status === "snoozed" && task.snoozed_until) {
    const snoozedMs = Date.parse(task.snoozed_until);
    if (Number.isFinite(snoozedMs) && snoozedMs > nowMs) {
      return false;
    }
  }
  if (task.priority === "urgent" || task.priority === "high") return true;
  if (task.status === "waiting") return true;
  if (task.due_at) {
    const dueLocal = getDueLocalDate(task.due_at, timeZone);
    if (dueLocal !== null && dueLocal <= localDate) return true;
  }
  return false;
}

async function getSingletonOrLatest<T>(
  store: VaultStore,
  kind: "profile" | "onboarding" | "schedule"
): Promise<T | null> {
  const byDefault = await store.get<T>(kind, "default");
  if (byDefault) return byDefault.data;
  const list = await store.list<T>(kind);
  return list[0]?.data ?? null;
}

export async function buildSessionBriefing(
  store: VaultStore,
  trust: TrustManager,
  now: Date = new Date()
): Promise<SessionBriefing> {
  const [
    profile,
    onboarding,
    schedule,
    memoryEnvs,
    goalEnvs,
    habitEnvs,
    lifeLogEnvs,
    taskEnvs,
    pendingApprovals,
    commsEnvs,
    handoffEnvs,
    ritualRuns,
    watcherEnvs,
    watcherStateEnvs,
  ] = await Promise.all([
    getSingletonOrLatest<ProfileData>(store, "profile"),
    getSingletonOrLatest<OnboardingData>(store, "onboarding"),
    getSingletonOrLatest<ScheduleConfig>(store, "schedule"),
    store.list<MemoryData>("memory"),
    store.list<GoalData>("goal"),
    store.list<HabitData>("habit"),
    store.list<LifeLogData>("life_log"),
    store.list<TaskData>("task"),
    trust.listPending(),
    store.list<CommsSnapshotData>("comms_snapshot"),
    store.list<HandoffData>("handoff"),
    store.list<RitualRunData>("ritual_run"),
    store.list<WatcherData>("watcher"),
    store.list<WatcherStateData>("watcher_state"),
  ]);

  const effectiveTz = profile?.timezone ?? schedule?.timezone;
  const { localDate, localTime, timeZone } = getLocalDateAndTime(now, effectiveTz);
  const localWeekday = getLocalWeekday(now, timeZone);
  const nowMs = now.getTime();

  const enabledRituals = new Set<RitualType>(
    (schedule?.enabled_rituals ?? DEFAULT_SCHEDULE_CONFIG.enabled_rituals).map(
      toCanonicalRitual
    )
  );
  const hasNonFailedRunToday = (target: RitualType): boolean =>
    ritualRuns.some(
      (env) =>
        toCanonicalRitual(env.data.ritual_type) === target &&
        env.data.local_date === localDate &&
        env.data.status !== "failed"
    );

  const morningTime = schedule?.morning_time ?? DEFAULT_SCHEDULE_CONFIG.morning_time;
  const eveningTime = schedule?.evening_time ?? DEFAULT_SCHEDULE_CONFIG.evening_time;
  const weeklyDay = schedule?.weekly_day ?? DEFAULT_SCHEDULE_CONFIG.weekly_day;
  const weeklyTime = schedule?.weekly_time ?? DEFAULT_SCHEDULE_CONFIG.weekly_time;

  const missed_rituals: RitualType[] = [];
  if (
    enabledRituals.has("morning") &&
    localTime > morningTime &&
    !hasNonFailedRunToday("morning")
  ) {
    missed_rituals.push("morning");
  }
  if (
    enabledRituals.has("evening") &&
    localTime > eveningTime &&
    !hasNonFailedRunToday("evening")
  ) {
    missed_rituals.push("evening");
  }
  if (
    enabledRituals.has("weekly") &&
    localWeekday === weeklyDay &&
    localTime > weeklyTime &&
    !hasNonFailedRunToday("weekly")
  ) {
    missed_rituals.push("weekly");
  }
  const missedMorningRitual = missed_rituals.includes("morning");

  const urgentEnvs = taskEnvs.filter((env) =>
    isUrgentTask(env.data, localDate, nowMs, timeZone)
  );
  const parseDueMs = (dueAt?: string): number => {
    if (!dueAt) return Number.POSITIVE_INFINITY;
    const ms = Date.parse(dueAt);
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  urgentEnvs.sort((a, b) => {
    const prioA = PRIORITY_RANK[a.data.priority ?? "normal"];
    const prioB = PRIORITY_RANK[b.data.priority ?? "normal"];
    if (prioA !== prioB) return prioA - prioB;
    const dueA = parseDueMs(a.data.due_at);
    const dueB = parseDueMs(b.data.due_at);
    if (dueA !== dueB) return dueA - dueB;
    return b.timestamp_ms - a.timestamp_ms;
  });
  const urgent_tasks: BriefingTask[] = urgentEnvs
    .slice(0, MAX_URGENT_TASKS)
    .map((env) => {
      let overdue_days: number | undefined;
      if (env.data.due_at) {
        const dueLocal = getDueLocalDate(env.data.due_at, timeZone);
        if (dueLocal !== null && dueLocal < localDate) {
          overdue_days = diffIsoDays(localDate, dueLocal);
        }
      }

      let stale_days: number | undefined;
      if (env.data.status === "open" || env.data.status === "waiting") {
        const createdMs = env.data.created_at ? Date.parse(env.data.created_at) : Number.NaN;
        const baseMs = Number.isFinite(createdMs) ? createdMs : env.timestamp_ms;
        if (Number.isFinite(baseMs)) {
          const createdLocal = getLocalDateAndTime(new Date(baseMs), timeZone).localDate;
          const ageDays = diffIsoDays(localDate, createdLocal);
          if (ageDays >= STALE_TASK_DAYS) {
            stale_days = ageDays;
          }
        }
      }

      return {
        ...env.data,
        id: env.id,
        ...(overdue_days !== undefined ? { overdue_days } : {}),
        ...(stale_days !== undefined ? { stale_days } : {}),
      };
    });

  const user_profile = buildBriefingProfile(profile);
  const onboarding_summary = nonEmptyString(onboarding?.summary);

  const key_memories: BriefingMemory[] = [...memoryEnvs]
    .sort((a, b) => {
      const rankA = MEMORY_IMPORTANCE_RANK[a.data.importance ?? "normal"] ?? 1;
      const rankB = MEMORY_IMPORTANCE_RANK[b.data.importance ?? "normal"] ?? 1;
      if (rankA !== rankB) return rankA - rankB;
      return b.timestamp_ms - a.timestamp_ms;
    })
    .slice(0, MAX_KEY_MEMORIES)
    .map((env) => ({
      id: env.id,
      topic: env.data.topic,
      content: truncate(env.data.content, MEMORY_CONTENT_MAX_LEN),
      ...(env.data.importance !== undefined ? { importance: env.data.importance } : {}),
      ...(env.data.tags !== undefined ? { tags: env.data.tags } : {}),
    }));

  const active_goals: BriefingGoal[] = goalEnvs
    .filter((env) => env.data.status === "active")
    .sort((a, b) => b.timestamp_ms - a.timestamp_ms)
    .slice(0, MAX_ACTIVE_GOALS)
    .map((env) => ({
      id: env.id,
      title: env.data.title,
      area: env.data.area,
      ...(env.data.target_date !== undefined ? { target_date: env.data.target_date } : {}),
      ...(env.data.progress !== undefined ? { progress: env.data.progress } : {}),
    }));

  const active_habits: BriefingHabit[] = habitEnvs
    .filter((env) => env.data.active === true)
    .sort((a, b) => b.timestamp_ms - a.timestamp_ms)
    .slice(0, MAX_ACTIVE_HABITS)
    .map((env) => ({
      id: env.id,
      title: env.data.title,
      cadence: env.data.cadence,
      ...(env.data.target_per_period !== undefined
        ? { target_per_period: env.data.target_per_period }
        : {}),
    }));

  const minLifeLogDate = shiftIsoDate(localDate, -LIFE_LOG_WINDOW_DAYS);
  const recent_life_logs: BriefingLifeLog[] = lifeLogEnvs
    .filter((env) => env.data.date >= minLifeLogDate && env.data.date <= localDate)
    .sort((a, b) => {
      if (a.data.date !== b.data.date) {
        return a.data.date > b.data.date ? -1 : 1;
      }
      return b.timestamp_ms - a.timestamp_ms;
    })
    .slice(0, MAX_RECENT_LIFE_LOGS)
    .map((env) => ({
      id: env.id,
      area: env.data.area,
      date: env.data.date,
      summary: truncate(env.data.summary, LIFE_LOG_SUMMARY_MAX_LEN),
      ...(env.data.value !== undefined ? { value: env.data.value } : {}),
      ...(env.data.unit !== undefined ? { unit: env.data.unit } : {}),
    }));

  const rawSnapshot = commsEnvs[0]?.data ?? null;
  const snapshotFreshness = checkCommsSnapshotFreshness(rawSnapshot, now);
  const comms_snapshot = snapshotFreshness.fresh ? rawSnapshot : null;

  const latest_handoff = handoffEnvs[0]?.data ?? null;
  const onboarding_state = onboarding?.state ?? "not_started";

  const activeWatchers = watcherEnvs.filter((env) => env.data.enabled === true);
  const active_watchers_count = activeWatchers.length;
  const stateByWatcherId = new Map<string, WatcherStateData>();
  for (const env of watcherStateEnvs) {
    stateByWatcherId.set(env.id, env.data);
  }
  const deferred_watcher_alerts: DeferredBriefingAlert[] = [];
  for (const env of activeWatchers) {
    const state = stateByWatcherId.get(env.id);
    if (!state || !Array.isArray(state.deferred_alerts)) continue;
    const acked = new Set(state.acked_deferred_hashes ?? []);
    for (const alert of state.deferred_alerts) {
      if (acked.has(alert.item_hash)) continue;
      deferred_watcher_alerts.push({
        watcher_id: env.id,
        watcher_title: env.data.title,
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
  deferred_watcher_alerts.sort((a, b) => {
    const aMs = Date.parse(a.detected_at);
    const bMs = Date.parse(b.detected_at);
    const aFinite = Number.isFinite(aMs);
    const bFinite = Number.isFinite(bMs);
    if (aFinite !== bFinite) return aFinite ? 1 : -1;
    if (aFinite && aMs !== bMs) return aMs - bMs;
    return a.item_hash < b.item_hash ? -1 : a.item_hash > b.item_hash ? 1 : 0;
  });

  const bullets: string[] = [];
  const pushBullet = (text: string): void => {
    if (bullets.length < MAX_BRIEFING_BULLETS) {
      bullets.push(truncate(text, 120));
    }
  };

  if (missedMorningRitual) {
    pushBullet(`Missed morning plan (${localDate}) — ready to catch up.`);
  }
  if (missed_rituals.includes("evening")) {
    pushBullet(`Missed evening check-in (${localDate}) — ready to wrap up.`);
  }
  if (missed_rituals.includes("weekly")) {
    pushBullet(`Missed weekly review (${localDate}) — ready to catch up.`);
  }
  if (onboarding_state !== "completed") {
    pushBullet(`Onboarding is ${onboarding_state.replace("_", " ")} — continue when ready.`);
  }
  if (pendingApprovals.length > 0) {
    pushBullet(
      `${pendingApprovals.length} pending approval${pendingApprovals.length === 1 ? "" : "s"} awaiting confirmation.`
    );
  }
  if (deferred_watcher_alerts.length > 0) {
    const titles = [...new Set(deferred_watcher_alerts.map((a) => a.watcher_title))];
    const count = deferred_watcher_alerts.length;
    const scopeLabel =
      titles.length === 1
        ? truncate(titles[0], 30)
        : `${titles.length} watchers`;
    pushBullet(
      `${count} deferred watcher alert${count === 1 ? "" : "s"} (${scopeLabel}) — ask for details.`
    );
  }
  if (comms_snapshot) {
    const meetingCount = comms_snapshot.meetings?.length ?? 0;
    const inboxPart = comms_snapshot.inbox_summary
      ? `; ${truncate(comms_snapshot.inbox_summary, 60)}`
      : "";
    pushBullet(
      `Today's snapshot: ${meetingCount} meeting${meetingCount === 1 ? "" : "s"}${inboxPart}`
    );
  }
  if (latest_handoff) {
    pushBullet(
      `Last handoff (${latest_handoff.platform}): ${truncate(latest_handoff.summary, 80)}`
    );
  }
  for (const task of urgent_tasks) {
    const tag =
      task.status === "waiting"
        ? task.waiting_on
          ? `waiting on ${task.waiting_on}`
          : "waiting"
        : task.priority ?? "open";
    pushBullet(`${truncate(task.title, 75)} (${tag})`);
  }

  return {
    assistant_name: profile?.assistant_name ?? "Perry",
    ...(profile?.tone !== undefined ? { tone: profile.tone } : {}),
    ...(profile?.language !== undefined ? { language: profile.language } : {}),
    ...(user_profile !== undefined ? { user_profile } : {}),
    onboarding_state,
    ...(onboarding_summary !== undefined ? { onboarding_summary } : {}),
    key_memories,
    active_goals,
    active_habits,
    recent_life_logs,
    urgent_tasks,
    pending_approvals: pendingApprovals,
    comms_snapshot,
    latest_handoff,
    missed_rituals,
    missedMorningRitual,
    active_watchers_count,
    deferred_watcher_alerts,
    bullets: bullets.slice(0, MAX_BRIEFING_BULLETS),
    generated_at: now.toISOString(),
  };
}
