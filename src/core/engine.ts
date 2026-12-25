import { randomUUID } from "node:crypto";
import type {
  CommsSnapshotData,
  FileRefData,
  GoalData,
  HabitData,
  HandoffData,
  LifeLogData,
  MemoryData,
  OnboardingData,
  ProfileData,
  ResearchData,
  RitualRunData,
  RitualType,
  ScheduleConfig,
  SessionBriefing,
  TaskData,
  TranscriptPlatform,
  TranscriptV1,
  TrustCategory,
  TrustMode,
  VaultEventEnvelope,
  WatcherSourceKind,
} from "../types.js";
import { redactUrlAndSecrets } from "../adapters/self-update.js";
import { commitVaultChanges, isGitWorkTree } from "../vault/git-sync.js";
import type { VaultStore } from "../vault/store.js";
import {
  DEFAULT_SCHEDULE_CONFIG,
  buildSessionBriefing,
  checkCommsSnapshotFreshness,
  getLocalDateAndTime,
} from "./briefing.js";
import { searchRecords } from "./search.js";
import type {
  ApprovalOutcome,
  ApprovalRequestInput,
  TrustManager,
} from "./trust.js";
import {
  WatcherManager,
  type WatcherDueInput,
  type WatcherRecordCheckInput,
  type WatcherSetModeInput,
  type WatcherUpsertInput,
} from "./watchers.js";

export const ONBOARDING_MODULES = [
  "identity_and_rhythm",
  "work_projects_and_leaks",
  "people_and_comms",
  "calendar_mail_and_tools",
  "goals_habits_health_finance",
  "files_docs_and_interests",
  "trust_and_boundaries",
  "tone_and_proactive_rhythm",
] as const;

const VALID_RITUAL_TYPES = new Set<RitualType>([
  "morning",
  "evening",
  "weekly",
  "deadline",
  "reminders",
]);
const VALID_TASK_STATUSES = new Set<TaskData["status"]>([
  "open",
  "waiting",
  "snoozed",
  "completed",
]);
const VALID_TASK_PRIORITIES = new Set<NonNullable<TaskData["priority"]>>([
  "low",
  "normal",
  "high",
  "urgent",
]);
const VALID_LIFE_LOG_AREAS = new Set<LifeLogData["area"]>([
  "goal",
  "habit",
  "health",
  "finance",
  "journal",
]);
const VALID_GOAL_AREAS = new Set<GoalData["area"]>([
  "health",
  "finance",
  "career",
  "personal",
  "learning",
  "relationships",
  "other",
]);
const VALID_GOAL_STATUSES = new Set<GoalData["status"]>([
  "active",
  "paused",
  "completed",
  "archived",
]);
const VALID_RESEARCH_STATUSES = new Set<ResearchData["status"]>([
  "active",
  "monitoring",
  "archived",
]);
const VALID_RITUAL_RUN_STATUSES = new Set<RitualRunData["status"]>([
  "started",
  "completed",
  "skipped",
  "failed",
]);

function assertEnumValue<T extends string>(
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
const SAFE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface TranscriptSyncOptions {
  scope?: "perry-only" | "all";
  approvedPersonalDirs?: string[];
  sinceMs?: number;
  purgeSource?: boolean;
  confirmedPurge?: boolean;
}

export interface TranscriptSyncResult {
  synced: number;
  skippedWorkSessions: number;
  purged: number;
  status?: string;
}

export interface TranscriptDigestResult {
  source_platform: TranscriptPlatform;
  session_id: string;
  workspace?: string;
  started_at: string;
  ended_at?: string;
  digest: string;
  message_count: number;
}

export interface NotifyInput {
  title: string;
  body: string;
  schedule?: ScheduleConfig;
  now?: Date;
}

export interface NotifyResult {
  sent: boolean;
  reason?: string;
}

export interface PerryEngineDeps {
  autoCommit?: boolean | "auto";
  repoDir?: string;
  workspaceDir?: string;
  onWarning?: (msg: string) => void;
  syncTranscripts?: (opts?: TranscriptSyncOptions) => Promise<TranscriptSyncResult>;
  sendNotification?: (input: NotifyInput) => Promise<NotifyResult>;
}

export interface OnboardingStatusResult extends OnboardingData {
  total_modules: number;
  remaining_modules: string[];
  progress_ratio: number;
}

export interface LifeTrackerSummary {
  entries: VaultEventEnvelope<LifeLogData>[];
  total_by_area: Record<string, number>;
  active_goals: VaultEventEnvelope<GoalData>[];
  active_habits: VaultEventEnvelope<HabitData>[];
}

export interface WeeklyReviewResult {
  week_start: string;
  week_end: string;
  logs_in_window: VaultEventEnvelope<LifeLogData>[];
  counts_by_area: Record<string, number>;
  active_goals: VaultEventEnvelope<GoalData>[];
  completed_tasks: VaultEventEnvelope<TaskData>[];
  open_tasks: VaultEventEnvelope<TaskData>[];
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function sanitizeRecord<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!isUnsafeKey(key) && value !== undefined) {
      clean[key] = value;
    }
  }
  return clean as Partial<T>;
}

function resolveRecordId(providedId?: string): string {
  if (providedId === undefined) return randomUUID();
  if (typeof providedId !== "string" || !UUID_REGEX.test(providedId)) {
    throw new Error("Invalid record id: must be a valid UUID");
  }
  return providedId;
}

function assertSafeId(id: string, label: string): void {
  if (typeof id !== "string" || !SAFE_ID_REGEX.test(id)) {
    throw new Error(`Invalid ${label}: must be a safe opaque identifier`);
  }
}

function assertNonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertHhMm(value: string, label: string): void {
  if (!HH_MM_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: expected HH:MM (24-hour)`);
  }
}

function addUnique(items: string[], additions: string[]): string[] {
  const out = [...items];
  for (const entry of additions) {
    const trimmed = entry.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function buildOnboardingStatus(data: OnboardingData): OnboardingStatusResult {
  const coveredSet = new Set(data.covered_modules);
  const remaining_modules = ONBOARDING_MODULES.filter((mod) => !coveredSet.has(mod));
  const coveredCanonicalCount = ONBOARDING_MODULES.length - remaining_modules.length;
  return {
    ...data,
    total_modules: ONBOARDING_MODULES.length,
    remaining_modules,
    progress_ratio: coveredCanonicalCount / ONBOARDING_MODULES.length,
  };
}

function defaultOnboardingData(): OnboardingData {
  return {
    state: "not_started",
    covered_modules: [],
    open_branches: [],
    turns: [],
  };
}

export class PerryEngine {
  private readonly store: VaultStore;
  private readonly trustManager: TrustManager;
  private readonly watcherManager: WatcherManager;
  private readonly autoCommit: boolean | "auto";
  private readonly repoDir?: string;
  private readonly onWarning?: (msg: string) => void;
  private isGitRepoPromise?: Promise<boolean>;
  private readonly syncTranscriptsDep?: (
    opts?: TranscriptSyncOptions
  ) => Promise<TranscriptSyncResult>;
  private readonly sendNotificationDep?: (input: NotifyInput) => Promise<NotifyResult>;
  private commitChain: Promise<void> = Promise.resolve();

  constructor(store: VaultStore, trust: TrustManager, deps?: PerryEngineDeps) {
    this.store = store;
    this.trustManager = trust;
    this.watcherManager = new WatcherManager(store, trust, {
      workspaceDir: deps?.workspaceDir ?? deps?.repoDir,
    });
    this.autoCommit =
      deps?.autoCommit === true || deps?.autoCommit === "auto"
        ? deps.autoCommit
        : false;
    this.repoDir = deps?.repoDir;
    this.onWarning = deps?.onWarning;
    if (
      this.autoCommit !== false &&
      (typeof this.repoDir !== "string" || this.repoDir.trim().length === 0)
    ) {
      throw new Error(
        `PerryEngine requires a non-empty repoDir when autoCommit is ${String(this.autoCommit)}`
      );
    }
    this.syncTranscriptsDep = deps?.syncTranscripts;
    this.sendNotificationDep = deps?.sendNotification;
  }

  private async afterWrite(): Promise<boolean> {
    if (this.autoCommit === false || !this.repoDir) return false;
    const repoDir = this.repoDir;
    const next = this.commitChain.then(async () => {
      if (this.autoCommit === "auto") {
        if (!this.isGitRepoPromise) {
          this.isGitRepoPromise = isGitWorkTree(repoDir);
        }
        if (!(await this.isGitRepoPromise)) {
          return false;
        }
      }
      try {
        const result = await commitVaultChanges(repoDir);
        return result.committed;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const firstLine = redactUrlAndSecrets(raw).replace(/\s+/g, " ").trim();
        const warnMsg = `Warning: perry auto-commit failed (vault write succeeded): ${firstLine}`;
        if (this.onWarning) {
          this.onWarning(warnMsg);
        } else {
          process.stderr.write(`${warnMsg}\n`);
        }
        return false;
      }
    });
    this.commitChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async sessionBriefing(now: Date = new Date()): Promise<SessionBriefing> {
    return buildSessionBriefing(this.store, this.trustManager, now);
  }

  readonly profile = {
    get: async (): Promise<ProfileData> => {
      const env = await this.store.get<ProfileData>("profile", "default");
      return { assistant_name: "Perry", ...(env?.data ?? {}) };
    },
    patch: async (patch: Partial<ProfileData>): Promise<ProfileData> => {
      const clean = sanitizeRecord(patch);
      await this.store.put<Partial<ProfileData>>("profile", "default", clean, {
        mergeFields: true,
      });
      await this.afterWrite();
      return this.profile.get();
    },
  };

  readonly onboarding = {
    status: async (): Promise<OnboardingStatusResult> => {
      const env = await this.store.get<OnboardingData>("onboarding", "default");
      return buildOnboardingStatus(env?.data ?? defaultOnboardingData());
    },
    record_turn: async (input: {
      module: string;
      question: string;
      answer: string;
      open_branches?: string[];
      recorded_at?: string;
    }): Promise<OnboardingData> => {
      const mod = assertNonEmpty(input.module, "module");
      const question = assertNonEmpty(input.question, "question");
      const answer = assertNonEmpty(input.answer, "answer");
      const env = await this.store.get<OnboardingData>("onboarding", "default");
      const current = env?.data ?? defaultOnboardingData();
      const updated: OnboardingData = {
        ...current,
        state: current.state === "completed" ? "completed" : "in_progress",
        current_module: mod,
        covered_modules: addUnique(current.covered_modules, [mod]),
        open_branches:
          input.open_branches !== undefined
            ? addUnique([], input.open_branches)
            : current.open_branches,
        turns: [
          ...(current.turns ?? []),
          {
            module: mod,
            question,
            answer,
            recorded_at: input.recorded_at ?? new Date().toISOString(),
          },
        ],
      };
      await this.store.put("onboarding", "default", updated, { mergeFields: true });
      await this.afterWrite();
      return updated;
    },
    pause: async (input?: {
      current_module?: string;
      open_branches?: string[];
      summary?: string;
    }): Promise<OnboardingData> => {
      const env = await this.store.get<OnboardingData>("onboarding", "default");
      const current = env?.data ?? defaultOnboardingData();
      const updated: OnboardingData = {
        ...current,
        state: "paused",
        paused_at: new Date().toISOString(),
        ...(input?.current_module !== undefined
          ? { current_module: input.current_module }
          : {}),
        ...(input?.open_branches !== undefined
          ? { open_branches: addUnique([], input.open_branches) }
          : {}),
        ...(input?.summary !== undefined ? { summary: input.summary } : {}),
      };
      await this.store.put("onboarding", "default", updated, { mergeFields: true });
      await this.afterWrite();
      return updated;
    },
    complete: async (input?: { summary?: string }): Promise<OnboardingData> => {
      const env = await this.store.get<OnboardingData>("onboarding", "default");
      const current = env?.data ?? defaultOnboardingData();
      const updated: OnboardingData = {
        ...current,
        state: "completed",
        open_branches: [],
        completed_at: new Date().toISOString(),
        ...(input?.summary !== undefined ? { summary: input.summary } : {}),
      };
      await this.store.put("onboarding", "default", updated, { mergeFields: true });
      await this.afterWrite();
      return updated;
    },
  };

  readonly memory = {
    search: async (
      query = "",
      opts?: { limit?: number; sinceMs?: number; tag?: string }
    ): Promise<VaultEventEnvelope<MemoryData>[]> => {
      let records = await this.store.list<MemoryData>("memory");
      if (opts?.tag) {
        const needle = opts.tag.toLowerCase();
        records = records.filter((env) =>
          (env.data.tags ?? []).some((t) => t.toLowerCase() === needle)
        );
      }
      return searchRecords(records, query, {
        limit: opts?.limit,
        sinceMs: opts?.sinceMs,
      });
    },
    upsert: async (
      input: { id?: string } & MemoryData
    ): Promise<VaultEventEnvelope<MemoryData>> => {
      const id = resolveRecordId(input.id);
      const existing =
        input.id !== undefined
          ? await this.store.get<MemoryData>("memory", id)
          : null;
      const base = existing?.data;
      const data: MemoryData = {
        ...base,
        topic: assertNonEmpty(input.topic, "topic"),
        content: assertNonEmpty(input.content, "content"),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.importance !== undefined ? { importance: input.importance } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
      };
      const saved = await this.store.put("memory", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    forget: async (id: string): Promise<{ forgotten: boolean; id: string }> => {
      assertSafeId(id, "memory id");
      const existing = await this.store.get<MemoryData>("memory", id);
      if (!existing) {
        return { forgotten: false, id };
      }
      await this.store.put<MemoryData>(
        "memory",
        id,
        { topic: "", content: "" },
        { tombstone: true }
      );
      await this.afterWrite();
      return { forgotten: true, id };
    },
  };

  readonly tasks = {
    list: async (filter?: {
      status?: TaskData["status"];
      priority?: TaskData["priority"];
      project?: string;
      query?: string;
      includeCompleted?: boolean;
      limit?: number;
    }): Promise<VaultEventEnvelope<TaskData>[]> => {
      let records = await this.store.list<TaskData>("task");
      if (filter?.status !== undefined) {
        const status = assertEnumValue(
          filter.status,
          VALID_TASK_STATUSES,
          "task status"
        );
        records = records.filter((env) => env.data.status === status);
      } else if (!filter?.includeCompleted) {
        records = records.filter((env) => env.data.status !== "completed");
      }
      if (filter?.priority !== undefined) {
        const priority = assertEnumValue(
          filter.priority,
          VALID_TASK_PRIORITIES,
          "task priority"
        );
        records = records.filter((env) => env.data.priority === priority);
      }
      if (filter?.project) {
        const needle = filter.project.toLowerCase();
        records = records.filter(
          (env) => env.data.project?.toLowerCase() === needle
        );
      }
      return searchRecords(records, filter?.query ?? "", { limit: filter?.limit });
    },
    upsert: async (
      input: { id?: string } & Omit<
        TaskData,
        "status" | "created_at" | "snooze_count"
      > & {
        status?: TaskData["status"];
      }
    ): Promise<VaultEventEnvelope<TaskData>> => {
      const id = resolveRecordId(input.id);
      if (input.due_at !== undefined && !Number.isFinite(Date.parse(input.due_at))) {
        throw new Error("Invalid due_at timestamp");
      }
      if (input.status !== undefined) {
        assertEnumValue(input.status, VALID_TASK_STATUSES, "task status");
      }
      if (input.priority !== undefined) {
        assertEnumValue(input.priority, VALID_TASK_PRIORITIES, "task priority");
      }
      const existing =
        input.id !== undefined
          ? await this.store.get<TaskData>("task", id)
          : null;
      const base = existing?.data;
      const data: TaskData = {
        ...base,
        title: assertNonEmpty(input.title, "title"),
        status: input.status ?? base?.status ?? "open",
        created_at:
          base?.created_at ??
          (existing
            ? new Date(existing.timestamp_ms).toISOString()
            : new Date().toISOString()),
        ...(base?.snooze_count !== undefined
          ? { snooze_count: base.snooze_count }
          : {}),
        ...(input.due_at !== undefined ? { due_at: input.due_at } : {}),
        ...(input.snoozed_until !== undefined
          ? { snoozed_until: input.snoozed_until }
          : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.project !== undefined ? { project: input.project } : {}),
        ...(input.waiting_on !== undefined ? { waiting_on: input.waiting_on } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.completed_at !== undefined
          ? { completed_at: input.completed_at }
          : {}),
      };
      const saved = await this.store.put("task", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    complete: async (
      id: string,
      completedAt?: string
    ): Promise<VaultEventEnvelope<TaskData>> => {
      assertSafeId(id, "task id");
      const existing = await this.store.get<TaskData>("task", id);
      if (!existing) {
        throw new Error(`Task not found: ${id}`);
      }
      const updated: TaskData = {
        ...existing.data,
        status: "completed",
        completed_at: completedAt ?? new Date().toISOString(),
      };
      const saved = await this.store.put("task", id, updated, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    snooze: async (
      id: string,
      snoozedUntil: string
    ): Promise<VaultEventEnvelope<TaskData>> => {
      assertSafeId(id, "task id");
      if (!Number.isFinite(Date.parse(snoozedUntil))) {
        throw new Error("Invalid snoozedUntil timestamp");
      }
      const existing = await this.store.get<TaskData>("task", id);
      if (!existing) {
        throw new Error(`Task not found: ${id}`);
      }
      const updated: TaskData = {
        ...existing.data,
        status: "snoozed",
        snoozed_until: snoozedUntil,
        snooze_count: (existing.data.snooze_count ?? 0) + 1,
      };
      const saved = await this.store.put("task", id, updated, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
  };

  readonly lifeTracker = {
    log: async (
      input: { id?: string } & Omit<LifeLogData, "date"> & { date?: string }
    ): Promise<VaultEventEnvelope<LifeLogData>> => {
      const id = resolveRecordId(input.id);
      const area = assertEnumValue(input.area, VALID_LIFE_LOG_AREAS, "life log area");
      const profile = await this.profile.get();
      const date = input.date ?? getLocalDateAndTime(new Date(), profile.timezone).localDate;
      const data: LifeLogData = {
        area,
        date,
        summary: assertNonEmpty(input.summary, "summary"),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.unit !== undefined ? { unit: input.unit } : {}),
        ...(input.goal_id !== undefined ? { goal_id: input.goal_id } : {}),
        ...(input.habit_id !== undefined ? { habit_id: input.habit_id } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
      };
      const saved = await this.store.put("life_log", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    summary: async (opts?: {
      since?: string;
      until?: string;
      area?: LifeLogData["area"];
    }): Promise<LifeTrackerSummary> => {
      if (opts?.area !== undefined) {
        assertEnumValue(opts.area, VALID_LIFE_LOG_AREAS, "life log area");
      }
      const [logs, goals, habits] = await Promise.all([
        this.store.list<LifeLogData>("life_log"),
        this.store.list<GoalData>("goal"),
        this.store.list<HabitData>("habit"),
      ]);
      const entries = logs.filter((env) => {
        if (opts?.area && env.data.area !== opts.area) return false;
        if (opts?.since && env.data.date < opts.since) return false;
        if (opts?.until && env.data.date > opts.until) return false;
        return true;
      });
      const total_by_area: Record<string, number> = {};
      for (const env of entries) {
        total_by_area[env.data.area] = (total_by_area[env.data.area] ?? 0) + 1;
      }
      return {
        entries,
        total_by_area,
        active_goals: goals.filter((env) => env.data.status === "active"),
        active_habits: habits.filter((env) => env.data.active),
      };
    },
    upsert_goal: async (
      input: { id?: string } & Omit<GoalData, "status"> & {
        status?: GoalData["status"];
      }
    ): Promise<VaultEventEnvelope<GoalData>> => {
      const id = resolveRecordId(input.id);
      const area = assertEnumValue(input.area, VALID_GOAL_AREAS, "goal area");
      if (input.status !== undefined) {
        assertEnumValue(input.status, VALID_GOAL_STATUSES, "goal status");
      }
      const existing =
        input.id !== undefined
          ? await this.store.get<GoalData>("goal", id)
          : null;
      const base = existing?.data;
      const data: GoalData = {
        ...base,
        title: assertNonEmpty(input.title, "title"),
        area,
        status: input.status ?? base?.status ?? "active",
        ...(input.target_date !== undefined ? { target_date: input.target_date } : {}),
        ...(input.progress !== undefined ? { progress: input.progress } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      };
      const saved = await this.store.put("goal", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    weekly_review: async (opts?: {
      weekEnding?: string;
      now?: Date;
    }): Promise<WeeklyReviewResult> => {
      const profile = await this.profile.get();
      const weekEnd =
        opts?.weekEnding ??
        getLocalDateAndTime(opts?.now ?? new Date(), profile.timezone).localDate;
      if (!ISO_DATE_REGEX.test(weekEnd)) {
        throw new Error("Invalid weekEnding date: expected YYYY-MM-DD");
      }
      const weekStart = shiftIsoDate(weekEnd, -6);

      const [logs, goals, tasks] = await Promise.all([
        this.store.list<LifeLogData>("life_log"),
        this.store.list<GoalData>("goal"),
        this.store.list<TaskData>("task"),
      ]);

      const logs_in_window = logs.filter(
        (env) => env.data.date >= weekStart && env.data.date <= weekEnd
      );
      const counts_by_area: Record<string, number> = {};
      for (const env of logs_in_window) {
        counts_by_area[env.data.area] = (counts_by_area[env.data.area] ?? 0) + 1;
      }

      const completed_tasks = tasks.filter((env) => {
        if (env.data.status !== "completed" || !env.data.completed_at) return false;
        const doneMs = Date.parse(env.data.completed_at);
        if (!Number.isFinite(doneMs)) return false;
        const doneDate = getLocalDateAndTime(
          new Date(doneMs),
          profile.timezone
        ).localDate;
        return doneDate >= weekStart && doneDate <= weekEnd;
      });
      const open_tasks = tasks.filter((env) => env.data.status !== "completed");

      return {
        week_start: weekStart,
        week_end: weekEnd,
        logs_in_window,
        counts_by_area,
        active_goals: goals.filter((env) => env.data.status === "active"),
        completed_tasks,
        open_tasks,
      };
    },
  };

  readonly research = {
    list: async (filter?: {
      status?: ResearchData["status"];
      query?: string;
      limit?: number;
    }): Promise<VaultEventEnvelope<ResearchData>[]> => {
      let records = await this.store.list<ResearchData>("research");
      if (filter?.status !== undefined) {
        const status = assertEnumValue(
          filter.status,
          VALID_RESEARCH_STATUSES,
          "research status"
        );
        records = records.filter((env) => env.data.status === status);
      }
      return searchRecords(records, filter?.query ?? "", { limit: filter?.limit });
    },
    upsert: async (
      input: { id?: string } & Omit<ResearchData, "status"> & {
        status?: ResearchData["status"];
      }
    ): Promise<VaultEventEnvelope<ResearchData>> => {
      const id = resolveRecordId(input.id);
      if (input.status !== undefined) {
        assertEnumValue(input.status, VALID_RESEARCH_STATUSES, "research status");
      }
      const existing =
        input.id !== undefined
          ? await this.store.get<ResearchData>("research", id)
          : null;
      const base = existing?.data;
      const data: ResearchData = {
        ...base,
        title: assertNonEmpty(input.title, "title"),
        status: input.status ?? base?.status ?? "active",
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.findings !== undefined ? { findings: input.findings } : {}),
        ...(input.urls !== undefined ? { urls: input.urls } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
      };
      const saved = await this.store.put("research", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    archive: async (id: string): Promise<VaultEventEnvelope<ResearchData>> => {
      assertSafeId(id, "research id");
      const existing = await this.store.get<ResearchData>("research", id);
      if (!existing) {
        throw new Error(`Research item not found: ${id}`);
      }
      const updated: ResearchData = {
        ...existing.data,
        status: "archived",
      };
      const saved = await this.store.put("research", id, updated, {
        mergeFields: false,
      });
      await this.afterWrite();
      return saved;
    },
  };

  readonly filesIndex = {
    register: async (
      input: { id?: string } & Omit<FileRefData, "registered_at"> & {
        registered_at?: string;
      }
    ): Promise<VaultEventEnvelope<FileRefData>> => {
      const id = resolveRecordId(input.id);
      const existing =
        input.id !== undefined
          ? await this.store.get<FileRefData>("file_ref", id)
          : null;
      const base = existing?.data;
      const data: FileRefData = {
        ...base,
        path: assertNonEmpty(input.path, "path"),
        title: assertNonEmpty(input.title, "title"),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.digest !== undefined ? { digest: input.digest } : {}),
        ...(input.mime_type !== undefined ? { mime_type: input.mime_type } : {}),
        ...(input.size_bytes !== undefined ? { size_bytes: input.size_bytes } : {}),
        registered_at:
          input.registered_at ?? base?.registered_at ?? new Date().toISOString(),
      };
      const saved = await this.store.put("file_ref", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    search: async (
      query = "",
      opts?: { tag?: string; limit?: number }
    ): Promise<VaultEventEnvelope<FileRefData>[]> => {
      let records = await this.store.list<FileRefData>("file_ref");
      if (opts?.tag) {
        const needle = opts.tag.toLowerCase();
        records = records.filter((env) =>
          (env.data.tags ?? []).some((t) => t.toLowerCase() === needle)
        );
      }
      return searchRecords(records, query, { limit: opts?.limit });
    },
    remove: async (id: string): Promise<{ removed: boolean; id: string }> => {
      assertSafeId(id, "file_ref id");
      const existing = await this.store.get<FileRefData>("file_ref", id);
      if (!existing) {
        return { removed: false, id };
      }
      await this.store.put<FileRefData>(
        "file_ref",
        id,
        { path: "", title: "", registered_at: new Date().toISOString() },
        { tombstone: true }
      );
      await this.afterWrite();
      return { removed: true, id };
    },
  };

  readonly commsSnapshot = {
    save: async (
      input: Omit<CommsSnapshotData, "captured_at"> & { captured_at?: string }
    ): Promise<VaultEventEnvelope<CommsSnapshotData>> => {
      const id = randomUUID();
      const data: CommsSnapshotData = {
        captured_at: input.captured_at ?? new Date().toISOString(),
        ...(input.fresh_until !== undefined ? { fresh_until: input.fresh_until } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
        ...(input.meetings !== undefined ? { meetings: input.meetings } : {}),
        ...(input.inbox_summary !== undefined
          ? { inbox_summary: input.inbox_summary }
          : {}),
        ...(input.highlights !== undefined ? { highlights: input.highlights } : {}),
      };
      const saved = await this.store.put("comms_snapshot", id, data, {
        mergeFields: false,
      });
      await this.afterWrite();
      return saved;
    },
    get: async (
      now: Date = new Date()
    ): Promise<{
      snapshot: CommsSnapshotData | null;
      fresh: boolean;
      stale_reason?: string;
    }> => {
      const list = await this.store.list<CommsSnapshotData>("comms_snapshot");
      const snapshot = list[0]?.data ?? null;
      const freshness = checkCommsSnapshotFreshness(snapshot, now);
      return { snapshot, ...freshness };
    },
  };

  // Defense-in-depth: agent-facing trust API intentionally exposes ONLY
  // check, list_policies, and tighten (never setPolicyOutOfBand / loosen).
  readonly trust = {
    check: async (
      category: TrustCategory
    ): Promise<{ mode: TrustMode; allowed: boolean }> => {
      return this.trustManager.check(category);
    },
    list_policies: async (): Promise<Record<TrustCategory, TrustMode>> => {
      return this.trustManager.listPolicies();
    },
    tighten: async (
      category: TrustCategory,
      mode: TrustMode
    ): Promise<TrustMode> => {
      const before = await this.trustManager.check(category);
      const result = await this.trustManager.tighten(category, mode);
      if (result !== before.mode) {
        await this.afterWrite();
      }
      return result;
    },
  };

  readonly approvals = {
    request: async (input: ApprovalRequestInput) => {
      const record = await this.trustManager.requestApproval(input);
      await this.afterWrite();
      return record;
    },
    record_outcome: async (
      approvalId: string,
      outcome: ApprovalOutcome,
      note?: string
    ) => {
      const record = await this.trustManager.recordOutcome(approvalId, outcome, note);
      await this.afterWrite();
      return record;
    },
    list_pending: async () => {
      return this.trustManager.listPending();
    },
    audit_log: async (limit?: number) => {
      return this.trustManager.auditLog(limit);
    },
  };

  readonly handoff = {
    save: async (
      input: Omit<HandoffData, "created_at"> & { created_at?: string }
    ): Promise<VaultEventEnvelope<HandoffData>> => {
      const id = randomUUID();
      const data: HandoffData = {
        summary: assertNonEmpty(input.summary, "summary"),
        platform: assertNonEmpty(input.platform, "platform"),
        ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
        ...(input.next_steps !== undefined ? { next_steps: input.next_steps } : {}),
        ...(input.open_questions !== undefined
          ? { open_questions: input.open_questions }
          : {}),
        created_at: input.created_at ?? new Date().toISOString(),
      };
      const saved = await this.store.put("handoff", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    latest: async (): Promise<HandoffData | null> => {
      const list = await this.store.list<HandoffData>("handoff");
      return list[0]?.data ?? null;
    },
  };

  readonly transcripts = {
    sync: async (opts?: TranscriptSyncOptions): Promise<TranscriptSyncResult> => {
      if (!this.syncTranscriptsDep) {
        return {
          synced: 0,
          skippedWorkSessions: 0,
          purged: 0,
          status: "sync_not_configured",
        };
      }
      const res = await this.syncTranscriptsDep(opts);
      if (res.synced > 0) {
        await this.afterWrite();
      }
      return res;
    },
    search: async (
      query = "",
      opts?: { platform?: TranscriptPlatform; limit?: number }
    ): Promise<TranscriptDigestResult[]> => {
      const limit = opts?.limit;
      if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
        return [];
      }
      const all = await this.store.listTranscripts();
      const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const results: TranscriptDigestResult[] = [];
      for (const tx of all) {
        if (opts?.platform && tx.source_platform !== opts.platform) continue;
        if (terms.length > 0) {
          const haystack = [
            tx.session_id,
            tx.source_platform,
            tx.workspace ?? "",
            tx.digest,
            ...tx.messages.map((m) => `${m.text} ${m.tool_summary ?? ""}`),
          ]
            .join(" ")
            .toLowerCase();
          if (!terms.every((t) => haystack.includes(t))) continue;
        }
        results.push({
          source_platform: tx.source_platform,
          session_id: tx.session_id,
          ...(tx.workspace !== undefined ? { workspace: tx.workspace } : {}),
          started_at: tx.started_at,
          ...(tx.ended_at !== undefined ? { ended_at: tx.ended_at } : {}),
          digest: tx.digest,
          message_count: tx.messages.length,
        });
        if (limit !== undefined && results.length >= limit) break;
      }
      return results;
    },
    get_digest: async (
      sessionId: string,
      platform?: TranscriptPlatform
    ): Promise<TranscriptV1 | null> => {
      const all = await this.store.listTranscripts();
      const matches = all.filter(
        (tx) =>
          tx.session_id === sessionId &&
          (platform === undefined || tx.source_platform === platform)
      );
      if (matches.length === 0) return null;
      let latest = matches[0];
      let latestTs = Date.parse(latest.ended_at ?? latest.started_at);
      if (!Number.isFinite(latestTs)) latestTs = Number.NEGATIVE_INFINITY;
      for (let i = 1; i < matches.length; i += 1) {
        const candidate = matches[i];
        let candTs = Date.parse(candidate.ended_at ?? candidate.started_at);
        if (!Number.isFinite(candTs)) candTs = Number.NEGATIVE_INFINITY;
        if (candTs >= latestTs) {
          latest = candidate;
          latestTs = candTs;
        }
      }
      return latest;
    },
  };

  async notify(input: NotifyInput): Promise<NotifyResult> {
    if (!this.sendNotificationDep) {
      return { sent: false, reason: "notifier_not_configured" };
    }
    const schedule = input.schedule ?? (await this.schedule.get());
    return this.sendNotificationDep({ ...input, schedule });
  }

  readonly schedule = {
    get: async (): Promise<ScheduleConfig> => {
      const env = await this.store.get<ScheduleConfig>("schedule", "default");
      return {
        ...DEFAULT_SCHEDULE_CONFIG,
        enabled_rituals: [...DEFAULT_SCHEDULE_CONFIG.enabled_rituals],
        approved_background_connectors: [
          ...(DEFAULT_SCHEDULE_CONFIG.approved_background_connectors ?? []),
        ],
        ...(env?.data ?? {}),
      };
    },
    update: async (patch: Partial<ScheduleConfig>): Promise<ScheduleConfig> => {
      const current = await this.schedule.get();
      const next: ScheduleConfig = {
        ...current,
        enabled_rituals: [...current.enabled_rituals],
        approved_background_connectors: [
          ...(current.approved_background_connectors ?? []),
        ],
      };

      if (patch.timezone !== undefined) {
        next.timezone = assertNonEmpty(patch.timezone, "timezone");
      }
      if (patch.morning_time !== undefined) {
        assertHhMm(patch.morning_time, "morning_time");
        next.morning_time = patch.morning_time;
      }
      if (patch.evening_time !== undefined) {
        assertHhMm(patch.evening_time, "evening_time");
        next.evening_time = patch.evening_time;
      }
      if (patch.weekly_time !== undefined) {
        assertHhMm(patch.weekly_time, "weekly_time");
        next.weekly_time = patch.weekly_time;
      }
      if (patch.quiet_hours_start !== undefined) {
        assertHhMm(patch.quiet_hours_start, "quiet_hours_start");
        next.quiet_hours_start = patch.quiet_hours_start;
      }
      if (patch.quiet_hours_end !== undefined) {
        assertHhMm(patch.quiet_hours_end, "quiet_hours_end");
        next.quiet_hours_end = patch.quiet_hours_end;
      }
      if (patch.weekly_day !== undefined) {
        if (
          !Number.isInteger(patch.weekly_day) ||
          patch.weekly_day < 0 ||
          patch.weekly_day > 6
        ) {
          throw new Error("Invalid weekly_day: expected integer 0..6");
        }
        next.weekly_day = patch.weekly_day;
      }
      if (patch.max_notifications_per_hour !== undefined) {
        if (
          !Number.isInteger(patch.max_notifications_per_hour) ||
          patch.max_notifications_per_hour < 0
        ) {
          throw new Error("Invalid max_notifications_per_hour: expected integer >= 0");
        }
        next.max_notifications_per_hour = patch.max_notifications_per_hour;
      }
      if (patch.enabled_rituals !== undefined) {
        if (!Array.isArray(patch.enabled_rituals)) {
          throw new Error("Invalid enabled_rituals: expected array");
        }
        for (const r of patch.enabled_rituals) {
          if (!VALID_RITUAL_TYPES.has(r)) {
            throw new Error(`Invalid ritual type: ${String(r)}`);
          }
        }
        next.enabled_rituals = [...patch.enabled_rituals];
      }
      if (patch.approved_background_connectors !== undefined) {
        if (!Array.isArray(patch.approved_background_connectors)) {
          throw new Error(
            "Invalid approved_background_connectors: expected array"
          );
        }
        const validated: string[] = [];
        for (const entry of patch.approved_background_connectors) {
          const connector = assertNonEmpty(
            entry,
            "approved_background_connectors entry"
          );
          if (connector.includes("*")) {
            throw new Error(
              `Wildcard connector grant forbidden: ${connector}`
            );
          }
          validated.push(connector);
        }
        next.approved_background_connectors = validated;
      }
      if (patch.sidecar_enabled !== undefined) {
        if (typeof patch.sidecar_enabled !== "boolean") {
          throw new Error("Invalid sidecar_enabled: expected boolean");
        }
        next.sidecar_enabled = patch.sidecar_enabled;
      }

      await this.store.put("schedule", "default", next, { mergeFields: false });
      await this.afterWrite();
      return next;
    },
    record_run: async (
      input: Omit<RitualRunData, "ran_at"> & { ran_at?: string }
    ): Promise<VaultEventEnvelope<RitualRunData>> => {
      if (!VALID_RITUAL_TYPES.has(input.ritual_type)) {
        throw new Error(`Invalid ritual type: ${String(input.ritual_type)}`);
      }
      assertEnumValue(input.status, VALID_RITUAL_RUN_STATUSES, "ritual run status");
      if (!ISO_DATE_REGEX.test(input.local_date)) {
        throw new Error("Invalid local_date: expected YYYY-MM-DD");
      }
      const id = randomUUID();
      const data: RitualRunData = {
        ritual_type: input.ritual_type,
        local_date: input.local_date,
        status: input.status,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.delivered_via !== undefined
          ? { delivered_via: input.delivered_via }
          : {}),
        ...(input.fallback_used !== undefined
          ? { fallback_used: input.fallback_used }
          : {}),
        ran_at: input.ran_at ?? new Date().toISOString(),
      };
      const saved = await this.store.put("ritual_run", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    list_runs: async (filter?: {
      ritual_type?: RitualType;
      local_date?: string;
      limit?: number;
    }): Promise<VaultEventEnvelope<RitualRunData>[]> => {
      let runs = await this.store.list<RitualRunData>("ritual_run");
      if (filter?.ritual_type !== undefined) {
        if (!VALID_RITUAL_TYPES.has(filter.ritual_type)) {
          throw new Error(`Invalid ritual type: ${String(filter.ritual_type)}`);
        }
        runs = runs.filter((env) => env.data.ritual_type === filter.ritual_type);
      }
      if (filter?.local_date) {
        runs = runs.filter((env) => env.data.local_date === filter.local_date);
      }
      if (filter?.limit !== undefined) {
        return filter.limit <= 0 ? [] : runs.slice(0, filter.limit);
      }
      return runs;
    },
  };

  readonly watchers = {
    list: async (opts?: {
      enabled_only?: boolean;
      source_kind?: WatcherSourceKind;
    }) => {
      return this.watcherManager.list(opts);
    },
    get: async (id: string) => {
      return this.watcherManager.get(id);
    },
    upsert: async (
      input: WatcherUpsertInput,
      opts?: {
        allowAutoAct?: boolean;
        approvedVia?: "interactive_chat" | "cli_tty";
        now?: Date;
      }
    ) => {
      const result = await this.watcherManager.upsert(input, opts);
      await this.afterWrite();
      return result;
    },
    set_mode: async (
      input: WatcherSetModeInput,
      opts?: {
        allowAutoAct?: boolean;
        approvedVia?: "interactive_chat" | "cli_tty";
        now?: Date;
      }
    ) => {
      const result = await this.watcherManager.setMode(input, opts);
      await this.afterWrite();
      return result;
    },
    pause: async (id: string, now?: Date) => {
      const result = await this.watcherManager.pause(id, now);
      await this.afterWrite();
      return result;
    },
    resume: async (id: string, now?: Date) => {
      const result = await this.watcherManager.resume(id, now);
      await this.afterWrite();
      return result;
    },
    delete: async (id: string) => {
      const result = await this.watcherManager.delete(id);
      await this.afterWrite();
      return result;
    },
    due: async (opts?: WatcherDueInput) => {
      return this.watcherManager.due(opts);
    },
    can_auto_act: async (id: string, now?: Date) => {
      return this.watcherManager.canAutoAct(id, now);
    },
    record_check: async (input: WatcherRecordCheckInput) => {
      const result = await this.watcherManager.recordCheck(input);
      const committed = result.written ? await this.afterWrite() : false;
      return { ...result, committed };
    },
    ack_deferred: async (id: string, itemHashes?: string[]) => {
      const result = await this.watcherManager.ackDeferred(id, itemHashes);
      if (result.written) {
        await this.afterWrite();
      }
      return result;
    },
    render_setup: async (
      platform: TranscriptPlatform,
      watcherId?: string,
      opts?: { workspaceDir?: string }
    ) => {
      return this.watcherManager.renderSetup(platform, watcherId, opts);
    },
  };
}
