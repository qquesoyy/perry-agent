import type { TrustManager } from "../core/trust.js";
import {
  hasPaymentToolPattern,
  isPerryToolName,
} from "../proactive/allowlist.js";
import { consumeMatchingWatcherGrant } from "../security/watcher-grants.js";
import type { TrustCategory, TrustMode } from "../types.js";

export interface HookInput {
  platform?: "claude" | "antigravity" | "codex" | string;
  event?: "PreToolUse" | "PostToolUse" | string;
  hook_event_name?: string;
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  tool_name?: string;
  toolName?: string;
  tool_input?: Record<string, unknown>;
  toolInput?: Record<string, unknown>;
  tool_response?: unknown;
  tool_error?: string;
  error?: string;
  is_error?: boolean;
  approval_id?: string;
  approvalId?: string;
  session_id?: string;
  cwd?: string;
}

export interface GuardHookDecision {
  decision: "allow" | "ask" | "deny";
  reason?: string;
}

export interface PostToolUseResult {
  recorded: boolean;
  approval_id?: string;
  status?: "executed" | "failed";
}

const BUILTIN_READ_ONLY_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebSearch",
  "WebFetch",
  "ListDir",
  "FindByName",
  "GrepSearch",
  "ViewFile",
]);

const PERRY_TOOL_ACTIONS: Readonly<
  Record<string, Readonly<Record<string, TrustCategory>>>
> = {
  perry_profile: {
    get: "read_only",
    patch: "drafts_and_vault",
  },
  perry_onboarding: {
    status: "read_only",
    record_turn: "drafts_and_vault",
    pause: "drafts_and_vault",
    complete: "drafts_and_vault",
  },
  perry_memory: {
    search: "read_only",
    upsert: "drafts_and_vault",
  },
  perry_tasks: {
    list: "read_only",
    upsert: "drafts_and_vault",
    complete: "drafts_and_vault",
    snooze: "drafts_and_vault",
  },
  perry_life_tracker: {
    summary: "read_only",
    weekly_review: "read_only",
    log: "drafts_and_vault",
    upsert_goal: "drafts_and_vault",
  },
  perry_research: {
    list: "read_only",
    upsert: "drafts_and_vault",
    archive: "drafts_and_vault",
  },
  perry_files_index: {
    search: "read_only",
    register: "drafts_and_vault",
  },
  perry_comms_snapshot: {
    get: "read_only",
    save: "drafts_and_vault",
  },
  perry_trust: {
    list_policies: "read_only",
    check: "read_only",
    tighten: "drafts_and_vault",
  },
  perry_approvals: {
    list_pending: "read_only",
    audit_log: "read_only",
    request: "drafts_and_vault",
  },
  perry_handoff: {
    latest: "read_only",
    save: "drafts_and_vault",
  },
  perry_transcripts: {
    search: "read_only",
    get_digest: "read_only",
  },
  perry_schedule: {
    get: "read_only",
    list_runs: "read_only",
    record_run: "drafts_and_vault",
  },
  perry_watchers: {
    list: "read_only",
    get: "read_only",
    due: "read_only",
    render_setup: "read_only",
    can_auto_act: "read_only",
    record_check: "drafts_and_vault",
    ack_deferred: "drafts_and_vault",
    pause: "drafts_and_vault",
    resume: "drafts_and_vault",
  },
};

const COMMS_PHRASES = [
  "send_email",
  "send_message",
  "reply_email",
  "slack_post",
  "send_mail",
  "send_sms",
  "send_dm",
];

const CALENDAR_PHRASES = [
  "create_event",
  "update_event",
  "delete_event",
  "cancel_event",
  "reschedule_event",
];

const FILE_DELETE_PHRASES = ["delete_file", "remove_file", "trash_file"];
const FILE_ORGANIZE_PHRASES = ["move_file", "rename_file"];
const WEB_SUBMIT_PHRASES = ["submit_form", "browser_submit", "post_form"];

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getToolName(payload: HookInput): string {
  const toolCall = isPlainObject(payload.toolCall) ? payload.toolCall : undefined;
  const raw =
    toolCall && toolCall.name !== undefined
      ? toolCall.name
      : (payload.tool_name ?? payload.toolName ?? "");
  return typeof raw === "string" ? raw.trim() : "";
}

function getToolInput(payload: HookInput): Record<string, unknown> | undefined {
  const toolCall = isPlainObject(payload.toolCall) ? payload.toolCall : undefined;
  const raw =
    toolCall && toolCall.args !== undefined
      ? toolCall.args
      : (payload.tool_input ?? payload.toolInput);
  return isPlainObject(raw) ? raw : undefined;
}

function getActionSegment(toolName: string): string {
  const parts = toolName.split(/[:/.]|__/).filter(Boolean);
  return (parts[parts.length - 1] ?? toolName).toLowerCase();
}

function hasAnyPhrase(snakeTokens: string, phrases: string[]): boolean {
  return phrases.some((phrase) => {
    const pattern = new RegExp(`(?:^|_)${phrase}(?:_|$)`);
    return pattern.test(snakeTokens);
  });
}

function hasAllTokens(tokens: Set<string>, a: string[], b: string[]): boolean {
  return a.some((x) => tokens.has(x)) && b.some((y) => tokens.has(y));
}

function classifyPerryTool(
  normalized: string,
  toolInput?: Record<string, unknown>
): { matched: boolean; category: TrustCategory | null } {
  const match =
    /^(?:mcp__perry[-_]agent__|mcp_perry[-_]agent_|perry[-_]agent\/)?(perry_[a-z_]+)$/i.exec(
      normalized
    );
  if (!match) return { matched: false, category: null };
  const tool = match[1].toLowerCase();
  if (tool === "perry_session_briefing") {
    return { matched: true, category: "read_only" };
  }
  if (tool === "perry_notify") {
    return { matched: true, category: "drafts_and_vault" };
  }
  if (!Object.prototype.hasOwnProperty.call(PERRY_TOOL_ACTIONS, tool)) {
    return { matched: false, category: null };
  }
  const actionMap = PERRY_TOOL_ACTIONS[tool];
  const action =
    typeof toolInput?.action === "string" ? toolInput.action.trim().toLowerCase() : "";
  if (tool === "perry_watchers" && (action === "upsert" || action === "set_mode")) {
    const inputObj =
      toolInput !== null && typeof toolInput === "object" && !Array.isArray(toolInput)
        ? toolInput
        : undefined;
    const hasAutoActMode =
      inputObj !== undefined &&
      Object.prototype.hasOwnProperty.call(inputObj, "action_mode") &&
      inputObj.action_mode !== undefined &&
      inputObj.action_mode !== "notify_only";
    const hasAutoAction =
      inputObj !== undefined &&
      Object.prototype.hasOwnProperty.call(inputObj, "auto_action") &&
      inputObj.auto_action !== undefined;
    const hasConfirmedAutoAct =
      inputObj !== undefined &&
      Object.prototype.hasOwnProperty.call(inputObj, "confirmed_auto_act") &&
      inputObj.confirmed_auto_act !== undefined;
    return {
      matched: true,
      category:
        hasAutoActMode || hasAutoAction || hasConfirmedAutoAct
          ? null
          : "drafts_and_vault",
    };
  }
  const category = Object.prototype.hasOwnProperty.call(actionMap, action)
    ? actionMap[action]
    : null;
  return { matched: true, category };
}

export function classifyToolCategory(
  toolName: string,
  toolInput?: Record<string, unknown>
): TrustCategory | null {
  const normalized = toolName.trim();
  if (normalized.length === 0) return null;

  if (BUILTIN_READ_ONLY_TOOLS.has(normalized)) {
    return "read_only";
  }

  const perryResult = classifyPerryTool(normalized, toolInput);
  if (perryResult.matched) {
    return perryResult.category;
  }

  const allTokensList = splitIdentifierTokens(normalized);
  if (allTokensList.length === 0) return null;
  const allTokens = new Set(allTokensList);
  const snake = allTokensList.join("_");

  // Highest risk first so compound names fail closed.
  if (hasPaymentToolPattern(normalized)) {
    return "payments";
  }

  if (
    hasAnyPhrase(snake, COMMS_PHRASES) ||
    allTokens.has("deliver") ||
    allTokens.has("dm") ||
    hasAllTokens(
      allTokens,
      ["send", "reply", "forward", "post"],
      ["email", "mail", "message", "msg", "sms", "slack", "gmail"]
    ) ||
    hasAllTokens(allTokens, ["gmail"], ["send", "reply", "forward"]) ||
    hasAllTokens(allTokens, ["slack"], ["post"])
  ) {
    return "comms_send";
  }

  // Check calendar_write before file_delete so delete_event maps to calendar_write.
  if (
    hasAnyPhrase(snake, CALENDAR_PHRASES) ||
    hasAllTokens(
      allTokens,
      ["create", "update", "delete", "cancel", "reschedule", "book"],
      ["event", "meeting", "calendar"]
    )
  ) {
    return "calendar_write";
  }

  if (
    hasAnyPhrase(snake, FILE_DELETE_PHRASES) ||
    allTokens.has("unlink") ||
    allTokens.has("rm") ||
    hasAllTokens(
      allTokens,
      ["delete", "remove", "trash", "erase"],
      ["file", "files", "path", "dir", "folder", "doc", "document", "item", "object", "blob", "record"]
    )
  ) {
    return "file_delete";
  }

  if (
    hasAnyPhrase(snake, WEB_SUBMIT_PHRASES) ||
    hasAllTokens(allTokens, ["submit"], ["form", "web", "browser", "page"])
  ) {
    return "web_submit";
  }

  if (hasAnyPhrase(snake, FILE_ORGANIZE_PHRASES) || allTokens.has("organize")) {
    return "file_organize";
  }

  return null;
}

function modeToDecision(mode: TrustMode): "allow" | "ask" | "deny" {
  if (mode === "auto") return "allow";
  if (mode === "deny") return "deny";
  return "ask";
}

export async function evaluateGuardHook(
  payload: HookInput,
  trust: Pick<TrustManager, "check">,
  opts?: { grantsDir?: string; allowWatcherGrants?: boolean }
): Promise<GuardHookDecision> {
  const toolName = getToolName(payload);
  if (toolName.length === 0) {
    return {
      decision: "ask",
      reason: "Missing tool name in guard hook payload; requiring confirmation.",
    };
  }

  const toolInput = getToolInput(payload);
  const category = classifyToolCategory(toolName, toolInput);
  if (category === null) {
    return {
      decision: "ask",
      reason: `Unclassified tool "${toolName}" requires confirmation.`,
    };
  }

  const policy = await trust.check(category);
  const decision = modeToDecision(policy.mode);
  const isPerryTool = isPerryToolName(toolName);
  if (
    decision === "ask" &&
    category !== "payments" &&
    !isPerryTool &&
    opts?.allowWatcherGrants !== false
  ) {
    let grant = null;
    try {
      grant = await consumeMatchingWatcherGrant(category, toolName, {
        grantsDir: opts?.grantsDir,
      });
    } catch {
      grant = null;
    }
    if (grant) {
      return {
        decision: "allow",
        reason: `watcher_auto_act:${grant.watcher_id}`,
      };
    }
  }
  return {
    decision,
    reason: `Trust policy for "${category}" is "${policy.mode}" (tool: ${toolName}).`,
  };
}

function extractApprovalId(payload: HookInput): string | undefined {
  const candidates = [payload.approval_id, payload.approvalId];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function detectOutcome(payload: HookInput): {
  status: "executed" | "failed";
  note?: string;
} {
  if (payload.is_error === true) {
    return { status: "failed", note: payload.tool_error ?? payload.error ?? "tool reported error" };
  }
  if (typeof payload.tool_error === "string" && payload.tool_error.trim().length > 0) {
    return { status: "failed", note: payload.tool_error.trim() };
  }
  if (typeof payload.error === "string" && payload.error.trim().length > 0) {
    return { status: "failed", note: payload.error.trim() };
  }
  if (
    payload.tool_response !== null &&
    typeof payload.tool_response === "object" &&
    (payload.tool_response as Record<string, unknown>).isError === true
  ) {
    return { status: "failed", note: "tool_response.isError is true" };
  }
  return { status: "executed" };
}

export async function handlePostToolUseHook(
  payload: HookInput,
  trust: Pick<TrustManager, "listPending" | "recordOutcome">
): Promise<PostToolUseResult> {
  const toolName = getToolName(payload);
  const { status, note } = detectOutcome(payload);

  const toolInput = getToolInput(payload);
  const category = classifyToolCategory(toolName, toolInput);
  if (!category) {
    return { recorded: false };
  }

  const actionSeg = getActionSegment(toolName);
  const toolLower = toolName.toLowerCase();
  const matchesAction = (recAction: string): boolean => {
    const normalized = recAction.toLowerCase();
    return normalized === actionSeg || normalized === toolLower;
  };

  const pendingList = await trust.listPending();
  const explicitId = extractApprovalId(payload);
  if (explicitId) {
    const matched = pendingList.find(
      (rec) =>
        rec.approval_id === explicitId &&
        rec.category === category &&
        matchesAction(rec.action)
    );
    if (!matched) {
      return { recorded: false };
    }
    await trust.recordOutcome(explicitId, status, note);
    return { recorded: true, approval_id: explicitId, status };
  }

  const pending = pendingList.filter((rec) => rec.category === category);
  if (pending.length === 0) {
    return { recorded: false };
  }

  // Only match implicitly when the exact action matches a single pending approval;
  // never close a different action in the same category.
  const exactActionMatches = pending.filter((rec) => matchesAction(rec.action));

  const target = exactActionMatches.length === 1 ? exactActionMatches[0] : null;

  if (!target) {
    return { recorded: false };
  }

  await trust.recordOutcome(target.approval_id, status, note);
  return { recorded: true, approval_id: target.approval_id, status };
}
