import { TRUST_CATEGORIES, type TrustCategory, type TrustMode } from "../types.js";
import type { PerryEngine } from "../core/engine.js";
import { TRUST_MODES, type ApprovalOutcome } from "../core/trust.js";
import type {
  WatcherAutoActionInput,
  WatcherDeferredAlertInput,
  WatcherExecutedActionInput,
} from "../core/watchers.js";

export interface McpToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: McpToolInputSchema;
}

const PLATFORMS = ["antigravity", "claude", "codex"] as const;
const RITUAL_TYPES = ["morning", "evening", "weekly", "deadline", "reminders"] as const;
const TASK_STATUSES = ["open", "waiting", "snoozed", "completed"] as const;
const TASK_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
const MEMORY_IMPORTANCE = ["low", "normal", "high"] as const;
const LIFE_LOG_AREAS = ["goal", "habit", "health", "finance", "journal"] as const;
const GOAL_AREAS = [
  "health",
  "finance",
  "career",
  "personal",
  "learning",
  "relationships",
  "other",
] as const;
const ALL_LIFE_AREAS = Array.from(new Set([...LIFE_LOG_AREAS, ...GOAL_AREAS]));
const GOAL_STATUSES = ["active", "paused", "completed", "archived"] as const;
const RESEARCH_STATUSES = ["active", "monitoring", "archived"] as const;
const APPROVAL_OUTCOMES = ["executed", "declined", "failed"] as const;
const TRANSCRIPT_SCOPES = ["perry-only", "all"] as const;
const WATCHER_SOURCE_KINDS = [
  "calendar",
  "email",
  "web",
  "github",
  "tasks",
  "custom",
] as const;
const WATCHER_TRIGGER_MODES = ["auto", "event", "schedule"] as const;
const WATCHER_URGENCIES = ["normal", "urgent"] as const;
const WATCHER_ACTION_MODES = ["notify_only", "auto_act"] as const;
const WATCHER_STATUSES = [
  "ok_silent",
  "notified",
  "auto_acted",
  "deferred_quiet",
  "rate_limited",
  "error",
] as const;
const WATCHER_EXEC_STATUSES = ["executed", "failed"] as const;
const AUTO_ACT_TRUST_CATEGORIES = TRUST_CATEGORIES.filter(
  (c): c is Exclude<TrustCategory, "payments"> => c !== "payments"
);

export const READ_ONLY_MCP_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    perry_session_briefing: new Set([""]),
    perry_tasks: new Set(["list"]),
    perry_life_tracker: new Set(["summary", "weekly_review"]),
    perry_research: new Set(["list"]),
    perry_memory: new Set(["search"]),
    perry_comms_snapshot: new Set(["get"]),
    perry_approvals: new Set(["list_pending", "audit_log"]),
    perry_handoff: new Set(["latest"]),
    perry_schedule: new Set(["get", "list_runs"]),
    perry_watchers: new Set(["list", "get", "due", "render_setup"]),
  });

export const WATCHER_MODE_MCP_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    ...READ_ONLY_MCP_ACTIONS,
    perry_watchers: new Set([
      "list",
      "get",
      "due",
      "render_setup",
      "can_auto_act",
      "record_check",
      "ack_deferred",
    ]),
  });

export interface DispatchMcpToolOptions {
  readOnly?: boolean;
  watcherMode?: boolean;
}

function isAllowedMcpCall(
  actionMap: Readonly<Record<string, ReadonlySet<string>>>,
  name: string,
  args: Record<string, unknown>
): boolean {
  if (!Object.hasOwn(actionMap, name)) {
    return false;
  }
  if (name === "perry_session_briefing") {
    return Object.keys(args).length === 0;
  }
  const action = typeof args.action === "string" ? args.action : "";
  return actionMap[name].has(action);
}

const RITUAL_STATUSES = ["started", "completed", "skipped", "failed"] as const;

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "perry_session_briefing",
    description:
      "Return the compact mobile-first session briefing: assistant identity, onboarding state, urgent tasks/follow-ups, fresh comms snapshot, latest cross-AI handoff, missed rituals, and pending approvals.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "perry_profile",
    description: "Read or merge-patch the user profile record.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "patch"] },
        patch: {
          type: "object",
          description: "Fields to merge into the profile (required for patch).",
          properties: {
            assistant_name: { type: "string" },
            user_name: { type: "string" },
            language: { type: "string" },
            timezone: { type: "string" },
            tone: { type: "string" },
            roles: { type: "array", items: { type: "string" } },
            daily_rhythm: { type: "string" },
            notes: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_onboarding",
    description: "Manage interactive deep onboarding progress across sessions and platforms.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "record_turn", "pause", "complete"] },
        module: { type: "string" },
        question: { type: "string" },
        answer: { type: "string" },
        open_branches: { type: "array", items: { type: "string" } },
        recorded_at: { type: "string" },
        current_module: { type: "string" },
        summary: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_memory",
    description: "Search, upsert, or forget long-term memory facts, people, preferences, and decisions.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "upsert", "forget"] },
        id: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
        since_ms: { type: "number" },
        tag: { type: "string" },
        topic: { type: "string" },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        importance: { type: "string", enum: [...MEMORY_IMPORTANCE] },
        source: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_tasks",
    description: "List, create/update, complete, or snooze tasks, deadlines, and follow-ups.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "upsert", "complete", "snooze"] },
        id: { type: "string" },
        title: { type: "string" },
        status: { type: "string", enum: [...TASK_STATUSES] },
        due_at: { type: "string" },
        snoozed_until: { type: "string" },
        priority: { type: "string", enum: [...TASK_PRIORITIES] },
        project: { type: "string" },
        waiting_on: { type: "string" },
        notes: { type: "string" },
        completed_at: { type: "string" },
        query: { type: "string" },
        include_completed: { type: "boolean" },
        limit: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_life_tracker",
    description: "Log goals, habits, health, finance, or journal entries; summarize or build weekly review.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["log", "summary", "upsert_goal", "weekly_review"] },
        id: { type: "string" },
        area: { type: "string", enum: ALL_LIFE_AREAS },
        date: { type: "string" },
        summary: { type: "string" },
        value: { type: "number" },
        unit: { type: "string" },
        goal_id: { type: "string" },
        habit_id: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        since: { type: "string" },
        until: { type: "string" },
        title: { type: "string" },
        status: { type: "string", enum: [...GOAL_STATUSES] },
        target_date: { type: "string" },
        progress: { type: "number" },
        notes: { type: "string" },
        week_ending: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_research",
    description: "List, upsert, or archive ongoing research notes, comparisons, and monitored topics.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "upsert", "archive"] },
        id: { type: "string" },
        title: { type: "string" },
        status: { type: "string", enum: [...RESEARCH_STATUSES] },
        query: { type: "string" },
        findings: { type: "string" },
        urls: { type: "array", items: { type: "string" } },
        tags: { type: "array", items: { type: "string" } },
        limit: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_files_index",
    description: "Register, search, or remove metadata and digests of approved local documents.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["register", "search", "remove"] },
        id: { type: "string" },
        path: { type: "string" },
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        digest: { type: "string" },
        mime_type: { type: "string" },
        size_bytes: { type: "number" },
        registered_at: { type: "string" },
        query: { type: "string" },
        tag: { type: "string" },
        limit: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_comms_snapshot",
    description: "Save or retrieve the encrypted cache of meetings and inbox highlights with freshness metadata.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "get"] },
        captured_at: { type: "string" },
        fresh_until: { type: "string" },
        source: { type: "string" },
        meetings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              start_at: { type: "string" },
              end_at: { type: "string" },
              location: { type: "string" },
              attendees: { type: "array", items: { type: "string" } },
            },
            required: ["title", "start_at"],
            additionalProperties: false,
          },
        },
        inbox_summary: { type: "string" },
        highlights: { type: "array", items: { type: "string" } },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_trust",
    description:
      "Check trust policies, list all policies, or tighten a category (auto -> ask -> deny ONLY). Loosening policies is forbidden via MCP.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["check", "list_policies", "tighten"] },
        category: { type: "string", enum: [...TRUST_CATEGORIES] },
        mode: { type: "string", enum: [...TRUST_MODES] },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_approvals",
    description:
      "Immutable approval intent and audit ledger: request pending approval, record outcome, list pending, or inspect audit log.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["request", "record_outcome", "list_pending", "audit_log"],
        },
        category: { type: "string", enum: [...TRUST_CATEGORIES] },
        operation: {
          type: "string",
          description: "External action description to approve (required for request).",
        },
        target: { type: "string" },
        preview: { type: "string" },
        impact: { type: "string" },
        platform: { type: "string" },
        approval_id: { type: "string" },
        outcome: { type: "string", enum: [...APPROVAL_OUTCOMES] },
        note: { type: "string" },
        limit: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_handoff",
    description: "Save or read the latest cross-AI/cross-device session handoff summary.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "latest"] },
        summary: { type: "string" },
        platform: { type: "string" },
        workspace: { type: "string" },
        next_steps: { type: "array", items: { type: "string" } },
        open_questions: { type: "array", items: { type: "string" } },
        created_at: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_transcripts",
    description:
      "Sync (non-destructively, perry-only over MCP), search, or retrieve normalized cross-platform transcript digests.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["sync", "search", "get_digest"] },
        scope: { type: "string", enum: [...TRANSCRIPT_SCOPES] },
        approved_personal_dirs: { type: "array", items: { type: "string" } },
        since_ms: { type: "number" },
        query: { type: "string" },
        platform: { type: "string", enum: [...PLATFORMS] },
        limit: { type: "number" },
        session_id: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_notify",
    description: "Send a short OS desktop notification respecting quiet hours and rate limits.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_schedule",
    description:
      "Get/update ritual schedule config (approved_background_connectors and sidecar_enabled require interactive CLI), append a ritual run record (deduplication is handled by runRitual), or list ritual runs.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "update", "record_run", "list_runs"] },
        timezone: { type: "string" },
        morning_time: { type: "string" },
        evening_time: { type: "string" },
        weekly_day: { type: "integer", minimum: 0, maximum: 6 },
        weekly_time: { type: "string" },
        quiet_hours_start: { type: "string" },
        quiet_hours_end: { type: "string" },
        max_notifications_per_hour: { type: "integer", minimum: 0 },
        enabled_rituals: {
          type: "array",
          items: { type: "string", enum: [...RITUAL_TYPES] },
        },
        approved_background_connectors: { type: "array", items: { type: "string" } },
        sidecar_enabled: { type: "boolean" },
        ritual_type: { type: "string", enum: [...RITUAL_TYPES] },
        local_date: { type: "string" },
        status: { type: "string", enum: [...RITUAL_STATUSES] },
        summary: { type: "string" },
        delivered_via: { type: "string" },
        fallback_used: { type: "boolean" },
        ran_at: { type: "string" },
        limit: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "perry_watchers",
    description:
      "Manage universal encrypted watchers across Antigravity, Claude, and Codex (list, get, upsert, set_mode, pause, resume, delete, due, can_auto_act, record_check, ack_deferred, render_setup). Enabling or widening auto_act requires confirmed_auto_act: true in interactive chat; payments are permanently forbidden.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "get",
            "upsert",
            "set_mode",
            "pause",
            "resume",
            "delete",
            "due",
            "can_auto_act",
            "record_check",
            "ack_deferred",
            "render_setup",
          ],
        },
        id: { type: "string" },
        watcher_id: { type: "string" },
        enabled_only: { type: "boolean" },
        enabled: { type: "boolean" },
        title: { type: "string" },
        source_kind: { type: "string", enum: [...WATCHER_SOURCE_KINDS] },
        condition: { type: "string" },
        trigger_mode: { type: "string", enum: [...WATCHER_TRIGGER_MODES] },
        interval_minutes: { type: "integer", minimum: 5, maximum: 1440 },
        active_hours: {
          type: "object",
          properties: {
            start: { type: "string" },
            end: { type: "string" },
          },
          required: ["start", "end"],
          additionalProperties: false,
        },
        urgency: { type: "string", enum: [...WATCHER_URGENCIES] },
        action_mode: { type: "string", enum: [...WATCHER_ACTION_MODES] },
        suggested_action: { type: "string" },
        auto_action: {
          type: "object",
          properties: {
            category: { type: "string", enum: [...AUTO_ACT_TRUST_CATEGORIES] },
            instruction: { type: "string" },
            target_scope: { type: "string" },
            allowed_tools: { type: "array", items: { type: "string" } },
            max_actions_per_hour: { type: "integer", minimum: 1, maximum: 20 },
            notify_on_action: { type: "boolean" },
          },
          additionalProperties: false,
        },
        confirmed_auto_act: { type: "boolean" },
        seed_seen_keys: { type: "array", items: { type: "string" } },
        now: { type: "string" },
        platform: { type: "string", enum: [...PLATFORMS] },
        event_only: { type: "boolean" },
        include_event_covered: { type: "boolean" },
        status: { type: "string", enum: [...WATCHER_STATUSES] },
        new_seen_keys: { type: "array", items: { type: "string" } },
        deferred_alerts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              item_key: { type: "string" },
              title: { type: "string" },
              summary: { type: "string" },
              suggested_action: { type: "string" },
              urgency: { type: "string", enum: [...WATCHER_URGENCIES] },
              detected_at: { type: "string" },
            },
            required: ["item_key", "title", "summary"],
            additionalProperties: false,
          },
        },
        notified_count: { type: "integer", minimum: 0 },
        executed_actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              status: { type: "string", enum: [...WATCHER_EXEC_STATUSES] },
              target: { type: "string" },
              preview: { type: "string" },
              item_key: { type: "string" },
              executed_at: { type: "string" },
              note: { type: "string" },
            },
            required: ["status", "target", "preview"],
            additionalProperties: false,
          },
        },
        error: { type: "string" },
        checked_at: { type: "string" },
        force_touch_checked_at: { type: "boolean" },
        item_hashes: { type: "array", items: { type: "string" } },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing or invalid required string field: ${field}`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Invalid string field: ${field}`);
  }
  return value;
}

function optionalNumber(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid number field: ${field}`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid boolean field: ${field}`);
  }
  return value;
}

function optionalStringArray(args: Record<string, unknown>, field: string): string[] | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Invalid string array field: ${field}`);
  }
  return value;
}

function requireEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[]
): T {
  const value = requireString(args, field);
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${field}: "${value}". Expected one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[]
): T | undefined {
  const value = optionalString(args, field);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${field}: "${value}". Expected one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function requirePlainObject(
  args: Record<string, unknown>,
  field: string
): Record<string, unknown> {
  const value = args[field];
  if (!isPlainObject(value)) {
    throw new Error(`Missing or invalid required object field: ${field}`);
  }
  return value;
}

const TOOL_BY_NAME = new Map<string, McpToolDefinition>(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool])
);

const PROFILE_PATCH_ALLOWED_KEYS = new Set([
  "assistant_name",
  "user_name",
  "language",
  "timezone",
  "tone",
  "roles",
  "daily_rhythm",
  "notes",
]);

const MEETING_ALLOWED_KEYS = new Set([
  "title",
  "start_at",
  "end_at",
  "location",
  "attendees",
]);

const ACTIVE_HOURS_ALLOWED_KEYS = new Set(["start", "end"]);
const AUTO_ACTION_ALLOWED_KEYS = new Set([
  "category",
  "instruction",
  "target_scope",
  "allowed_tools",
  "max_actions_per_hour",
  "notify_on_action",
]);
const DEFERRED_ALERT_ALLOWED_KEYS = new Set([
  "item_key",
  "title",
  "summary",
  "suggested_action",
  "urgency",
  "detected_at",
]);
const EXECUTED_ACTION_ALLOWED_KEYS = new Set([
  "status",
  "target",
  "preview",
  "item_key",
  "executed_at",
  "note",
]);

function optionalActiveHours(
  args: Record<string, unknown>
): { start: string; end: string } | undefined {
  const value = args.active_hours;
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error("Invalid object field: active_hours");
  }
  assertAllowedKeys(value, ACTIVE_HOURS_ALLOWED_KEYS, "perry_watchers.active_hours");
  return {
    start: requireString(value, "start"),
    end: requireString(value, "end"),
  };
}

function optionalAutoAction(
  args: Record<string, unknown>
): WatcherAutoActionInput | undefined {
  const value = args.auto_action;
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error("Invalid object field: auto_action");
  }
  assertAllowedKeys(value, AUTO_ACTION_ALLOWED_KEYS, "perry_watchers.auto_action");
  if (Object.hasOwn(value, "category") && value.category === "payments") {
    throw new Error('auto_act is permanently forbidden for category "payments"');
  }
  const category = optionalEnum(value, "category", AUTO_ACT_TRUST_CATEGORIES);
  const instruction = optionalString(value, "instruction");
  const target_scope = optionalString(value, "target_scope");
  const allowed_tools = optionalStringArray(value, "allowed_tools");
  const max_actions_per_hour = optionalNumber(value, "max_actions_per_hour");
  const notify_on_action = optionalBoolean(value, "notify_on_action");
  return {
    ...(category !== undefined ? { category } : {}),
    ...(instruction !== undefined ? { instruction } : {}),
    ...(target_scope !== undefined ? { target_scope } : {}),
    ...(allowed_tools !== undefined ? { allowed_tools } : {}),
    ...(max_actions_per_hour !== undefined ? { max_actions_per_hour } : {}),
    ...(notify_on_action !== undefined ? { notify_on_action } : {}),
  };
}

function optionalDeferredAlerts(
  args: Record<string, unknown>
): WatcherDeferredAlertInput[] | undefined {
  const value = args.deferred_alerts;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("Invalid array field: deferred_alerts");
  }
  return value.map((item) => {
    if (!isPlainObject(item)) {
      throw new Error("Each deferred_alert must be an object");
    }
    assertAllowedKeys(
      item,
      DEFERRED_ALERT_ALLOWED_KEYS,
      "perry_watchers.deferred_alerts[]"
    );
    const item_key = requireString(item, "item_key");
    const title = requireString(item, "title");
    const summary = requireString(item, "summary");
    const suggested_action = optionalString(item, "suggested_action");
    const urgency = optionalEnum(item, "urgency", WATCHER_URGENCIES);
    const detected_at = optionalString(item, "detected_at");
    return {
      item_key,
      title,
      summary,
      ...(suggested_action !== undefined ? { suggested_action } : {}),
      ...(urgency !== undefined ? { urgency } : {}),
      ...(detected_at !== undefined ? { detected_at } : {}),
    };
  });
}

function optionalExecutedActions(
  args: Record<string, unknown>
): WatcherExecutedActionInput[] | undefined {
  const value = args.executed_actions;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("Invalid array field: executed_actions");
  }
  return value.map((item) => {
    if (!isPlainObject(item)) {
      throw new Error("Each executed_action must be an object");
    }
    assertAllowedKeys(
      item,
      EXECUTED_ACTION_ALLOWED_KEYS,
      "perry_watchers.executed_actions[]"
    );
    const status = requireEnum(item, "status", WATCHER_EXEC_STATUSES);
    const target = requireString(item, "target");
    const preview = requireString(item, "preview");
    const item_key = optionalString(item, "item_key");
    const executed_at = optionalString(item, "executed_at");
    const note = optionalString(item, "note");
    return {
      status,
      target,
      preview,
      ...(item_key !== undefined ? { item_key } : {}),
      ...(executed_at !== undefined ? { executed_at } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  });
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string> | Record<string, unknown>,
  label: string
): void {
  for (const key of Object.keys(obj)) {
    const allowed =
      allowedKeys instanceof Set
        ? allowedKeys.has(key)
        : Object.prototype.hasOwnProperty.call(allowedKeys, key);
    if (!allowed) {
      throw new Error(`Unexpected property "${key}" in ${label}`);
    }
  }
}

function parseProfilePatch(rawPatch: Record<string, unknown>): Record<string, unknown> {
  assertAllowedKeys(rawPatch, PROFILE_PATCH_ALLOWED_KEYS, "perry_profile.patch");
  const clean: Record<string, unknown> = {};
  for (const field of [
    "assistant_name",
    "user_name",
    "language",
    "timezone",
    "tone",
    "daily_rhythm",
    "notes",
  ] as const) {
    const val = optionalString(rawPatch, field);
    if (val !== undefined) clean[field] = val;
  }
  const roles = optionalStringArray(rawPatch, "roles");
  if (roles !== undefined) clean.roles = roles;
  return clean;
}

function optionalMeetings(args: Record<string, unknown>) {
  const value = args.meetings;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("Invalid array field: meetings");
  }
  return value.map((item) => {
    if (!isPlainObject(item)) {
      throw new Error("Each meeting must be an object");
    }
    assertAllowedKeys(item, MEETING_ALLOWED_KEYS, "perry_comms_snapshot.meetings[]");
    const title = requireString(item, "title");
    const start_at = requireString(item, "start_at");
    const end_at = optionalString(item, "end_at");
    const location = optionalString(item, "location");
    const attendees = optionalStringArray(item, "attendees");
    return {
      title,
      start_at,
      ...(end_at !== undefined ? { end_at } : {}),
      ...(location !== undefined ? { location } : {}),
      ...(attendees !== undefined ? { attendees } : {}),
    };
  });
}

function invalidAction(toolName: string, action: string): never {
  throw new Error(`Invalid action "${action}" for ${toolName}`);
}

export async function dispatchMcpTool(
  engine: PerryEngine,
  name: string,
  rawArgs: Record<string, unknown>,
  opts?: DispatchMcpToolOptions
): Promise<unknown> {
  // If both flags are set, readOnly takes the stricter subset.
  const modeMap = opts?.readOnly
    ? READ_ONLY_MCP_ACTIONS
    : opts?.watcherMode
      ? WATCHER_MODE_MCP_ACTIONS
      : null;
  const modeLabel = opts?.readOnly ? "read-only" : "watcher-mode";
  if (modeMap && !Object.hasOwn(modeMap, name)) {
    throw new Error(`Tool "${name}" is not allowed in ${modeLabel} MCP mode`);
  }
  const toolDef = TOOL_BY_NAME.get(name);
  if (!toolDef) {
    throw new Error(`Unknown tool: ${name}`);
  }
  if (!isPlainObject(rawArgs)) {
    throw new Error(`Tool arguments for ${name} must be an object`);
  }
  assertAllowedKeys(rawArgs, toolDef.inputSchema.properties, name);
  const args = rawArgs;
  if (modeMap && !isAllowedMcpCall(modeMap, name, args)) {
    const actionLabel =
      typeof args.action === "string" ? ` action "${args.action}"` : "";
    throw new Error(`Tool "${name}"${actionLabel} is not allowed in ${modeLabel} MCP mode`);
  }

  switch (name) {
    case "perry_session_briefing":
      return engine.sessionBriefing();

    case "perry_profile": {
      const action = requireString(args, "action");
      if (action === "get") return engine.profile.get();
      if (action === "patch") {
        return engine.profile.patch(parseProfilePatch(requirePlainObject(args, "patch")));
      }
      return invalidAction(name, action);
    }

    case "perry_onboarding": {
      const action = requireString(args, "action");
      if (action === "status") return engine.onboarding.status();
      if (action === "record_turn") {
        return engine.onboarding.record_turn({
          module: requireString(args, "module"),
          question: requireString(args, "question"),
          answer: requireString(args, "answer"),
          open_branches: optionalStringArray(args, "open_branches"),
          recorded_at: optionalString(args, "recorded_at"),
        });
      }
      if (action === "pause") {
        return engine.onboarding.pause({
          current_module: optionalString(args, "current_module"),
          open_branches: optionalStringArray(args, "open_branches"),
          summary: optionalString(args, "summary"),
        });
      }
      if (action === "complete") {
        return engine.onboarding.complete({ summary: optionalString(args, "summary") });
      }
      return invalidAction(name, action);
    }

    case "perry_memory": {
      const action = requireString(args, "action");
      if (action === "search") {
        return engine.memory.search(optionalString(args, "query") ?? "", {
          limit: optionalNumber(args, "limit"),
          sinceMs: optionalNumber(args, "since_ms"),
          tag: optionalString(args, "tag"),
        });
      }
      if (action === "upsert") {
        return engine.memory.upsert({
          id: optionalString(args, "id"),
          topic: requireString(args, "topic"),
          content: requireString(args, "content"),
          tags: optionalStringArray(args, "tags"),
          importance: optionalEnum(args, "importance", MEMORY_IMPORTANCE),
          source: optionalString(args, "source"),
        });
      }
      if (action === "forget") {
        return engine.memory.forget(requireString(args, "id"));
      }
      return invalidAction(name, action);
    }

    case "perry_tasks": {
      const action = requireString(args, "action");
      if (action === "list") {
        return engine.tasks.list({
          status: optionalEnum(args, "status", TASK_STATUSES),
          priority: optionalEnum(args, "priority", TASK_PRIORITIES),
          project: optionalString(args, "project"),
          query: optionalString(args, "query"),
          includeCompleted: optionalBoolean(args, "include_completed"),
          limit: optionalNumber(args, "limit"),
        });
      }
      if (action === "upsert") {
        return engine.tasks.upsert({
          id: optionalString(args, "id"),
          title: requireString(args, "title"),
          status: optionalEnum(args, "status", TASK_STATUSES),
          due_at: optionalString(args, "due_at"),
          snoozed_until: optionalString(args, "snoozed_until"),
          priority: optionalEnum(args, "priority", TASK_PRIORITIES),
          project: optionalString(args, "project"),
          waiting_on: optionalString(args, "waiting_on"),
          notes: optionalString(args, "notes"),
          completed_at: optionalString(args, "completed_at"),
        });
      }
      if (action === "complete") {
        return engine.tasks.complete(
          requireString(args, "id"),
          optionalString(args, "completed_at")
        );
      }
      if (action === "snooze") {
        return engine.tasks.snooze(
          requireString(args, "id"),
          requireString(args, "snoozed_until")
        );
      }
      return invalidAction(name, action);
    }

    case "perry_life_tracker": {
      const action = requireString(args, "action");
      if (action === "log") {
        return engine.lifeTracker.log({
          id: optionalString(args, "id"),
          area: requireEnum(args, "area", LIFE_LOG_AREAS),
          date: optionalString(args, "date"),
          summary: requireString(args, "summary"),
          value: optionalNumber(args, "value"),
          unit: optionalString(args, "unit"),
          goal_id: optionalString(args, "goal_id"),
          habit_id: optionalString(args, "habit_id"),
          tags: optionalStringArray(args, "tags"),
        });
      }
      if (action === "summary") {
        return engine.lifeTracker.summary({
          since: optionalString(args, "since"),
          until: optionalString(args, "until"),
          area: optionalEnum(args, "area", LIFE_LOG_AREAS),
        });
      }
      if (action === "upsert_goal") {
        return engine.lifeTracker.upsert_goal({
          id: optionalString(args, "id"),
          title: requireString(args, "title"),
          area: requireEnum(args, "area", GOAL_AREAS),
          status: optionalEnum(args, "status", GOAL_STATUSES),
          target_date: optionalString(args, "target_date"),
          progress: optionalNumber(args, "progress"),
          notes: optionalString(args, "notes"),
        });
      }
      if (action === "weekly_review") {
        return engine.lifeTracker.weekly_review({
          weekEnding: optionalString(args, "week_ending"),
        });
      }
      return invalidAction(name, action);
    }

    case "perry_research": {
      const action = requireString(args, "action");
      if (action === "list") {
        return engine.research.list({
          status: optionalEnum(args, "status", RESEARCH_STATUSES),
          query: optionalString(args, "query"),
          limit: optionalNumber(args, "limit"),
        });
      }
      if (action === "upsert") {
        return engine.research.upsert({
          id: optionalString(args, "id"),
          title: requireString(args, "title"),
          status: optionalEnum(args, "status", RESEARCH_STATUSES),
          query: optionalString(args, "query"),
          findings: optionalString(args, "findings"),
          urls: optionalStringArray(args, "urls"),
          tags: optionalStringArray(args, "tags"),
        });
      }
      if (action === "archive") {
        return engine.research.archive(requireString(args, "id"));
      }
      return invalidAction(name, action);
    }

    case "perry_files_index": {
      const action = requireString(args, "action");
      if (action === "register") {
        return engine.filesIndex.register({
          id: optionalString(args, "id"),
          path: requireString(args, "path"),
          title: requireString(args, "title"),
          tags: optionalStringArray(args, "tags"),
          digest: optionalString(args, "digest"),
          mime_type: optionalString(args, "mime_type"),
          size_bytes: optionalNumber(args, "size_bytes"),
          registered_at: optionalString(args, "registered_at"),
        });
      }
      if (action === "search") {
        return engine.filesIndex.search(optionalString(args, "query") ?? "", {
          tag: optionalString(args, "tag"),
          limit: optionalNumber(args, "limit"),
        });
      }
      if (action === "remove") {
        return engine.filesIndex.remove(requireString(args, "id"));
      }
      return invalidAction(name, action);
    }

    case "perry_comms_snapshot": {
      const action = requireString(args, "action");
      if (action === "save") {
        return engine.commsSnapshot.save({
          captured_at: optionalString(args, "captured_at"),
          fresh_until: optionalString(args, "fresh_until"),
          source: optionalString(args, "source"),
          meetings: optionalMeetings(args),
          inbox_summary: optionalString(args, "inbox_summary"),
          highlights: optionalStringArray(args, "highlights"),
        });
      }
      if (action === "get") {
        return engine.commsSnapshot.get();
      }
      return invalidAction(name, action);
    }

    case "perry_trust": {
      const action = requireString(args, "action");
      if (action === "check") {
        const category = requireEnum(args, "category", TRUST_CATEGORIES) as TrustCategory;
        return engine.trust.check(category);
      }
      if (action === "list_policies") {
        return engine.trust.list_policies();
      }
      if (action === "tighten") {
        const category = requireEnum(args, "category", TRUST_CATEGORIES) as TrustCategory;
        const mode = requireEnum(args, "mode", TRUST_MODES) as TrustMode;
        return engine.trust.tighten(category, mode);
      }
      return invalidAction(name, action);
    }

    case "perry_approvals": {
      const action = requireString(args, "action");
      if (action === "request") {
        return engine.approvals.request({
          category: requireEnum(args, "category", TRUST_CATEGORIES) as TrustCategory,
          action: requireString(args, "operation"),
          target: optionalString(args, "target"),
          preview: requireString(args, "preview"),
          impact: optionalString(args, "impact"),
          platform: optionalString(args, "platform"),
        });
      }
      if (action === "record_outcome") {
        const outcome = requireEnum(args, "outcome", APPROVAL_OUTCOMES) as ApprovalOutcome;
        return engine.approvals.record_outcome(
          requireString(args, "approval_id"),
          outcome,
          optionalString(args, "note")
        );
      }
      if (action === "list_pending") {
        return engine.approvals.list_pending();
      }
      if (action === "audit_log") {
        return engine.approvals.audit_log(optionalNumber(args, "limit"));
      }
      return invalidAction(name, action);
    }

    case "perry_handoff": {
      const action = requireString(args, "action");
      if (action === "save") {
        return engine.handoff.save({
          summary: requireString(args, "summary"),
          platform: requireString(args, "platform"),
          workspace: optionalString(args, "workspace"),
          next_steps: optionalStringArray(args, "next_steps"),
          open_questions: optionalStringArray(args, "open_questions"),
          created_at: optionalString(args, "created_at"),
        });
      }
      if (action === "latest") {
        return engine.handoff.latest();
      }
      return invalidAction(name, action);
    }

    case "perry_transcripts": {
      const action = requireString(args, "action");
      if (action === "sync") {
        const scope = optionalEnum(args, "scope", TRANSCRIPT_SCOPES);
        if (scope !== undefined && scope !== "perry-only") {
          throw new Error(
            'MCP perry_transcripts sync only permits scope "perry-only". Use CLI for broader scopes.'
          );
        }
        if (Object.hasOwn(args, "approved_personal_dirs")) {
          throw new Error(
            "approved_personal_dirs cannot be supplied via MCP perry_transcripts sync. Use CLI out-of-band instead."
          );
        }
        return engine.transcripts.sync({
          scope: "perry-only",
          sinceMs: optionalNumber(args, "since_ms"),
        });
      }
      if (action === "search") {
        return engine.transcripts.search(optionalString(args, "query") ?? "", {
          platform: optionalEnum(args, "platform", PLATFORMS),
          limit: optionalNumber(args, "limit"),
        });
      }
      if (action === "get_digest") {
        return engine.transcripts.get_digest(
          requireString(args, "session_id"),
          optionalEnum(args, "platform", PLATFORMS)
        );
      }
      return invalidAction(name, action);
    }

    case "perry_notify": {
      return engine.notify({
        title: requireString(args, "title"),
        body: requireString(args, "body"),
      });
    }

    case "perry_schedule": {
      const action = requireString(args, "action");
      if (action === "get") return engine.schedule.get();
      if (action === "update") {
        if (
          Object.hasOwn(args, "approved_background_connectors") ||
          Object.hasOwn(args, "sidecar_enabled")
        ) {
          throw new Error(
            "approved_background_connectors and sidecar_enabled cannot be modified via MCP. Use `perry schedule update --interactive` in an interactive TTY."
          );
        }
        const enabledRaw = args.enabled_rituals;
        let enabled_rituals: (typeof RITUAL_TYPES)[number][] | undefined;
        if (enabledRaw !== undefined) {
          if (!Array.isArray(enabledRaw)) {
            throw new Error("Invalid array field: enabled_rituals");
          }
          enabled_rituals = enabledRaw.map((entry) => {
            if (
              typeof entry !== "string" ||
              !(RITUAL_TYPES as readonly string[]).includes(entry)
            ) {
              throw new Error(`Invalid ritual type: ${String(entry)}`);
            }
            return entry as (typeof RITUAL_TYPES)[number];
          });
        }
        return engine.schedule.update({
          timezone: optionalString(args, "timezone"),
          morning_time: optionalString(args, "morning_time"),
          evening_time: optionalString(args, "evening_time"),
          weekly_day: optionalNumber(args, "weekly_day"),
          weekly_time: optionalString(args, "weekly_time"),
          quiet_hours_start: optionalString(args, "quiet_hours_start"),
          quiet_hours_end: optionalString(args, "quiet_hours_end"),
          max_notifications_per_hour: optionalNumber(args, "max_notifications_per_hour"),
          enabled_rituals,
        });
      }
      if (action === "record_run") {
        return engine.schedule.record_run({
          ritual_type: requireEnum(args, "ritual_type", RITUAL_TYPES),
          local_date: requireString(args, "local_date"),
          status: requireEnum(args, "status", RITUAL_STATUSES),
          summary: optionalString(args, "summary"),
          delivered_via: optionalString(args, "delivered_via"),
          fallback_used: optionalBoolean(args, "fallback_used"),
          ran_at: optionalString(args, "ran_at"),
        });
      }
      if (action === "list_runs") {
        return engine.schedule.list_runs({
          ritual_type: optionalEnum(args, "ritual_type", RITUAL_TYPES),
          local_date: optionalString(args, "local_date"),
          limit: optionalNumber(args, "limit"),
        });
      }
      return invalidAction(name, action);
    }

    case "perry_watchers": {
      const action = requireString(args, "action");
      const autoActOpts =
        !opts?.readOnly && !opts?.watcherMode
          ? { allowAutoAct: true, approvedVia: "interactive_chat" as const }
          : { allowAutoAct: false };
      if (action === "list") {
        return engine.watchers.list({
          enabled_only: optionalBoolean(args, "enabled_only"),
          source_kind: optionalEnum(args, "source_kind", WATCHER_SOURCE_KINDS),
        });
      }
      if (action === "get") {
        return engine.watchers.get(requireString(args, "id"));
      }
      if (action === "upsert") {
        return engine.watchers.upsert(
          {
            id: optionalString(args, "id"),
            title: requireString(args, "title"),
            enabled: optionalBoolean(args, "enabled"),
            source_kind: requireEnum(args, "source_kind", WATCHER_SOURCE_KINDS),
            condition: requireString(args, "condition"),
            trigger_mode: optionalEnum(args, "trigger_mode", WATCHER_TRIGGER_MODES),
            interval_minutes: optionalNumber(args, "interval_minutes"),
            active_hours: optionalActiveHours(args),
            urgency: optionalEnum(args, "urgency", WATCHER_URGENCIES),
            action_mode: optionalEnum(args, "action_mode", WATCHER_ACTION_MODES),
            suggested_action: optionalString(args, "suggested_action"),
            auto_action: optionalAutoAction(args),
            confirmed_auto_act: optionalBoolean(args, "confirmed_auto_act"),
            seed_seen_keys: optionalStringArray(args, "seed_seen_keys"),
          },
          autoActOpts
        );
      }
      if (action === "set_mode") {
        return engine.watchers.set_mode(
          {
            id: requireString(args, "id"),
            action_mode: requireEnum(args, "action_mode", WATCHER_ACTION_MODES),
            auto_action: optionalAutoAction(args),
            confirmed_auto_act: optionalBoolean(args, "confirmed_auto_act"),
          },
          autoActOpts
        );
      }
      if (action === "pause") {
        return engine.watchers.pause(requireString(args, "id"));
      }
      if (action === "resume") {
        return engine.watchers.resume(requireString(args, "id"));
      }
      if (action === "delete") {
        return engine.watchers.delete(requireString(args, "id"));
      }
      if (action === "due") {
        return engine.watchers.due({
          now: optionalString(args, "now"),
          platform: optionalEnum(args, "platform", PLATFORMS),
          source_kind: optionalEnum(args, "source_kind", WATCHER_SOURCE_KINDS),
          event_only: optionalBoolean(args, "event_only"),
          include_event_covered: optionalBoolean(args, "include_event_covered"),
          watcher_id: optionalString(args, "watcher_id"),
        });
      }
      if (action === "can_auto_act") {
        return engine.watchers.can_auto_act(requireString(args, "id"));
      }
      if (action === "record_check") {
        return engine.watchers.record_check({
          id: requireString(args, "id"),
          status: requireEnum(args, "status", WATCHER_STATUSES),
          new_seen_keys: optionalStringArray(args, "new_seen_keys"),
          deferred_alerts: optionalDeferredAlerts(args),
          notified_count: optionalNumber(args, "notified_count"),
          executed_actions: optionalExecutedActions(args),
          error: optionalString(args, "error"),
          checked_at: optionalString(args, "checked_at"),
          force_touch_checked_at: optionalBoolean(args, "force_touch_checked_at"),
        });
      }
      if (action === "ack_deferred") {
        return engine.watchers.ack_deferred(
          requireString(args, "id"),
          optionalStringArray(args, "item_hashes")
        );
      }
      if (action === "render_setup") {
        return engine.watchers.render_setup(
          requireEnum(args, "platform", PLATFORMS),
          optionalString(args, "watcher_id")
        );
      }
      return invalidAction(name, action);
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
