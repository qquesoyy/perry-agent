export const RECORD_KINDS = [
  "profile",
  "onboarding",
  "memory",
  "task",
  "goal",
  "habit",
  "life_log",
  "research",
  "file_ref",
  "comms_snapshot",
  "trust_policy",
  "approval",
  "handoff",
  "ritual_run",
  "schedule",
  "watcher",
  "watcher_state",
] as const;

export type RecordKind = (typeof RECORD_KINDS)[number];

export type TrustMode = "auto" | "ask" | "deny";

export const TRUST_CATEGORIES = [
  "read_only",
  "drafts_and_vault",
  "file_organize",
  "comms_send",
  "calendar_write",
  "file_delete",
  "web_submit",
  "payments",
] as const;

export type TrustCategory = (typeof TRUST_CATEGORIES)[number];

export type TranscriptPlatform = "antigravity" | "claude" | "codex";

export type RitualType = "morning" | "evening" | "weekly" | "deadline" | "reminders";

export type OnboardingState = "not_started" | "in_progress" | "paused" | "completed";

export type ApprovalStatus = "pending" | "executed" | "declined" | "failed";

export interface VaultEventEnvelope<T = Record<string, unknown>> {
  id: string;
  kind: RecordKind;
  timestamp_ms: number;
  schema_ver: number;
  tombstone?: boolean;
  merge_fields?: boolean;
  reset_after_ms?: number;
  field_timestamps?: Record<string, number>;
  data: T;
}

export interface VaultManifest {
  schema_ver: number;
  vault_id: string;
  created_at: string;
  cipher: "aes-256-gcm";
  kdf?: "scrypt";
}

export interface TranscriptMessage {
  role: "user" | "assistant" | "system" | "tool";
  timestamp?: string;
  text: string;
  tool_summary?: string;
}

export interface TranscriptV1 {
  schema_ver: 1;
  source_platform: TranscriptPlatform;
  session_id: string;
  workspace?: string;
  started_at: string;
  ended_at?: string;
  messages: TranscriptMessage[];
  digest: string;
  is_perry_session?: boolean;
}

export interface ProfileData {
  assistant_name?: string;
  user_name?: string;
  language?: string;
  timezone?: string;
  tone?: string;
  roles?: string[];
  daily_rhythm?: string;
  notes?: string;
  [key: string]: unknown;
}

export interface OnboardingTurn {
  module: string;
  question: string;
  answer: string;
  recorded_at: string;
}

export interface OnboardingData {
  state: OnboardingState;
  current_module?: string;
  covered_modules: string[];
  open_branches: string[];
  turns?: OnboardingTurn[];
  summary?: string;
  paused_at?: string;
  completed_at?: string;
  [key: string]: unknown;
}

export interface MemoryData {
  topic: string;
  content: string;
  tags?: string[];
  importance?: "low" | "normal" | "high";
  source?: string;
}

export interface TaskData {
  title: string;
  status: "open" | "waiting" | "snoozed" | "completed";
  due_at?: string;
  snoozed_until?: string;
  snooze_count?: number;
  priority?: "low" | "normal" | "high" | "urgent";
  project?: string;
  waiting_on?: string;
  notes?: string;
  created_at?: string;
  completed_at?: string;
}

export interface GoalData {
  title: string;
  area: "health" | "finance" | "career" | "personal" | "learning" | "relationships" | "other";
  status: "active" | "paused" | "completed" | "archived";
  target_date?: string;
  progress?: number;
  notes?: string;
}

export interface HabitData {
  title: string;
  cadence: "daily" | "weekly" | "custom";
  target_per_period?: number;
  active: boolean;
  notes?: string;
}

export interface LifeLogData {
  area: "goal" | "habit" | "health" | "finance" | "journal";
  date: string;
  summary: string;
  value?: number;
  unit?: string;
  goal_id?: string;
  habit_id?: string;
  tags?: string[];
}

export interface ResearchData {
  title: string;
  status: "active" | "monitoring" | "archived";
  query?: string;
  findings?: string;
  urls?: string[];
  tags?: string[];
}

export interface FileRefData {
  path: string;
  title: string;
  tags?: string[];
  digest?: string;
  mime_type?: string;
  size_bytes?: number;
  registered_at: string;
}

export interface CommsMeeting {
  title: string;
  start_at: string;
  end_at?: string;
  location?: string;
  attendees?: string[];
}

export interface CommsSnapshotData {
  captured_at: string;
  fresh_until?: string;
  source?: string;
  meetings?: CommsMeeting[];
  inbox_summary?: string;
  highlights?: string[];
}

export interface TrustPolicyData {
  category: TrustCategory;
  mode: TrustMode;
  updated_at: string;
  updated_by?: string;
}

export interface ApprovalRecord {
  approval_id: string;
  status: ApprovalStatus;
  category: TrustCategory;
  action: string;
  target?: string;
  preview: string;
  impact?: string;
  requested_at: string;
  resolved_at?: string;
  outcome_note?: string;
  platform?: TranscriptPlatform | string;
}

export interface HandoffData {
  summary: string;
  platform: TranscriptPlatform | string;
  workspace?: string;
  next_steps?: string[];
  open_questions?: string[];
  created_at: string;
}

export interface RitualRunData {
  ritual_type: RitualType;
  local_date: string;
  status: "started" | "completed" | "skipped" | "failed";
  summary?: string;
  delivered_via?: string;
  fallback_used?: boolean;
  ran_at: string;
}

export interface ScheduleConfig {
  timezone: string;
  morning_time: string;
  evening_time: string;
  weekly_day: number;
  weekly_time: string;
  quiet_hours_start: string;
  quiet_hours_end: string;
  max_notifications_per_hour: number;
  enabled_rituals: RitualType[];
  approved_background_connectors?: string[];
  sidecar_enabled?: boolean;
}

export type WatcherSourceKind =
  | "calendar"
  | "email"
  | "web"
  | "github"
  | "tasks"
  | "custom";

export type WatcherTriggerMode = "auto" | "event" | "schedule";

export type WatcherUrgency = "normal" | "urgent";

export type WatcherActionMode = "notify_only" | "auto_act";

export type WatcherStatus =
  | "ok_silent"
  | "notified"
  | "auto_acted"
  | "deferred_quiet"
  | "rate_limited"
  | "error";

export interface WatcherAutoAction {
  category: Exclude<TrustCategory, "payments">;
  instruction: string;
  target_scope: string;
  allowed_tools?: string[];
  max_actions_per_hour: number;
  notify_on_action: boolean;
  approved_at: string;
  approved_via: "interactive_chat" | "cli_tty";
}

export interface WatcherData {
  title: string;
  enabled: boolean;
  source_kind: WatcherSourceKind;
  condition: string;
  trigger_mode: WatcherTriggerMode;
  interval_minutes: number;
  active_hours?: { start: string; end: string };
  urgency: WatcherUrgency;
  action_mode: WatcherActionMode;
  suggested_action?: string;
  auto_action?: WatcherAutoAction;
  created_at: string;
  updated_at: string;
}

export interface DeferredWatcherAlert {
  item_hash: string;
  title: string;
  summary: string;
  detected_at: string;
  suggested_action?: string;
  urgency?: WatcherUrgency;
}

export interface WatcherStateData {
  watcher_id: string;
  last_checked_at?: string;
  last_status: WatcherStatus;
  seen_hashes: string[];
  acked_deferred_hashes: string[];
  deferred_alerts: DeferredWatcherAlert[];
  recent_action_timestamps_ms: number[];
  recent_notification_timestamps_ms: number[];
  last_error?: string;
}

export interface WatcherWithState {
  id: string;
  watcher: WatcherData;
  state: WatcherStateData;
}

export interface DeferredBriefingAlert {
  watcher_id: string;
  watcher_title: string;
  item_hash: string;
  title: string;
  summary: string;
  detected_at: string;
  suggested_action?: string;
  urgency?: WatcherUrgency;
}

export interface BriefingTask extends TaskData {
  id: string;
  overdue_days?: number;
  stale_days?: number;
}

export interface BriefingProfile {
  user_name?: string;
  roles?: string[];
  daily_rhythm?: string;
  timezone?: string;
  notes?: string;
}

export interface BriefingMemory {
  id: string;
  topic: string;
  content: string;
  importance?: MemoryData["importance"];
  tags?: string[];
}

export interface BriefingGoal {
  id: string;
  title: string;
  area: GoalData["area"];
  target_date?: string;
  progress?: number;
}

export interface BriefingHabit {
  id: string;
  title: string;
  cadence: HabitData["cadence"];
  target_per_period?: number;
}

export interface BriefingLifeLog {
  id: string;
  area: LifeLogData["area"];
  date: string;
  summary: string;
  value?: number;
  unit?: string;
}

export interface SessionBriefing {
  assistant_name: string;
  tone?: string;
  language?: string;
  user_profile?: BriefingProfile;
  onboarding_state: OnboardingState;
  onboarding_summary?: string;
  key_memories: BriefingMemory[];
  active_goals: BriefingGoal[];
  active_habits: BriefingHabit[];
  recent_life_logs: BriefingLifeLog[];
  urgent_tasks: BriefingTask[];
  pending_approvals: ApprovalRecord[];
  comms_snapshot?: CommsSnapshotData | null;
  latest_handoff?: HandoffData | null;
  missed_rituals: RitualType[];
  missedMorningRitual: boolean;
  active_watchers_count?: number;
  deferred_watcher_alerts?: DeferredBriefingAlert[];
  bullets: string[];
  generated_at: string;
}
