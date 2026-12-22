import type {
  CommsSnapshotData,
  DeferredBriefingAlert,
  HandoffData,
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
const DEFAULT_MORNING_TIME = "08:30";
const DEFAULT_SNAPSHOT_FRESH_MS = 24 * 60 * 60 * 1000;

const PRIORITY_RANK: Record<NonNullable<TaskData["priority"]>, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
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
    const dueMs = Date.parse(task.due_at);
    if (Number.isFinite(dueMs)) {
      const dueLocal = getLocalDateAndTime(new Date(dueMs), timeZone).localDate;
      if (dueLocal <= localDate) return true;
    }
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
  const nowMs = now.getTime();

  const morningTime = schedule?.morning_time ?? DEFAULT_MORNING_TIME;
  const morningEnabled = schedule ? schedule.enabled_rituals.includes("morning") : true;
  const hasMorningRunToday = ritualRuns.some(
    (env) =>
      env.data.ritual_type === "morning" &&
      env.data.local_date === localDate &&
      env.data.status !== "failed"
  );

  const missed_rituals: RitualType[] = [];
  if (morningEnabled && localTime > morningTime && !hasMorningRunToday) {
    missed_rituals.push("morning");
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
  const urgent_tasks = urgentEnvs.slice(0, MAX_URGENT_TASKS).map((env) => env.data);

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
    onboarding_state,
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
