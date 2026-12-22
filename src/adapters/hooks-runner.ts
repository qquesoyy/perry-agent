import type { TrustManager } from "../core/trust.js";
import type { TrustCategory, TrustMode } from "../types.js";

export interface HookInput {
  platform?: "claude" | "antigravity" | "codex" | string;
  event?: "PreToolUse" | "PostToolUse" | string;
  hook_event_name?: string;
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

const PAYMENT_TOKENS = new Set([
  "pay",
  "payment",
  "payments",
  "purchase",
  "charge",
  "checkout",
  "wire",
  "invoice",
  "stripe",
  "paypal",
  "transfer",
  "refund",
]);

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
    record_outcome: "drafts_and_vault",
  },
  perry_handoff: {
    latest: "read_only",
    save: "drafts_and_vault",
  },
  perry_transcripts: {
    search: "read_only",
    get_digest: "read_only",
    sync: "drafts_and_vault",
  },
  perry_schedule: {
    get: "read_only",
    list_runs: "read_only",
    update: "drafts_and_vault",
    record_run: "drafts_and_vault",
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

const READ_ONLY_PREFIXES = [
  "list_",
  "get_",
  "read_",
  "search_",
  "find_",
  "fetch_",
  "lookup_",
];

const MUTATING_TOKENS = new Set([
  "write",
  "create",
  "update",
  "upsert",
  "delete",
  "remove",
  "trash",
  "erase",
  "unlink",
  "rm",
  "send",
  "reply",
  "deliver",
  "dm",
  "post",
  "put",
  "patch",
  "submit",
  "move",
  "rename",
  "organize",
  "cancel",
  "reschedule",
  "book",
  "exec",
  "execute",
  "shell",
  "bash",
  "eval",
  "run",
  "push",
  "drop",
  "set",
  "edit",
  "modify",
  "save",
  "add",
  "append",
  "overwrite",
  "merge",
  "publish",
  "share",
  "invite",
  "grant",
  "approve",
  "deploy",
  "install",
  "reset",
  "wipe",
  "clear",
  "transfer",
  "archive",
  "forward",
  "upload",
  "copy",
  "change",
  "revoke",
  "truncate",
  "destroy",
  "broadcast",
  "and",
  "or",
  "then",
]);

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function getToolName(payload: HookInput): string {
  const raw = payload.tool_name ?? payload.toolName ?? "";
  return typeof raw === "string" ? raw.trim() : "";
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
  const match = /^(?:mcp__perry[-_]agent__)?(perry_[a-z_]+)$/i.exec(normalized);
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
  const actionSeg = getActionSegment(normalized);

  // Highest risk first so compound names fail closed.
  if (allTokensList.some((tok) => PAYMENT_TOKENS.has(tok))) {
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

  if (
    READ_ONLY_PREFIXES.some((prefix) => actionSeg.startsWith(prefix)) &&
    !allTokensList.some((tok) => MUTATING_TOKENS.has(tok))
  ) {
    return "read_only";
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
  trust: Pick<TrustManager, "check">
): Promise<GuardHookDecision> {
  const toolName = getToolName(payload);
  if (toolName.length === 0) {
    return {
      decision: "ask",
      reason: "Missing tool name in guard hook payload; requiring confirmation.",
    };
  }

  const toolInput = payload.tool_input ?? payload.toolInput;
  const category = classifyToolCategory(toolName, toolInput);
  if (category === null) {
    return {
      decision: "ask",
      reason: `Unclassified tool "${toolName}" requires confirmation.`,
    };
  }

  const policy = await trust.check(category);
  const decision = modeToDecision(policy.mode);
  return {
    decision,
    reason: `Trust policy for "${category}" is "${policy.mode}" (tool: ${toolName}).`,
  };
}

function extractApprovalId(payload: HookInput): string | undefined {
  const candidates = [
    payload.approval_id,
    payload.approvalId,
    payload.tool_input?.approval_id,
    payload.tool_input?.approvalId,
    payload.toolInput?.approval_id,
    payload.toolInput?.approvalId,
  ];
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

  const explicitId = extractApprovalId(payload);
  if (explicitId) {
    await trust.recordOutcome(explicitId, status, note);
    return { recorded: true, approval_id: explicitId, status };
  }

  const toolInput = payload.tool_input ?? payload.toolInput;
  const category = classifyToolCategory(toolName, toolInput);
  if (!category) {
    return { recorded: false };
  }

  const pending = (await trust.listPending()).filter((rec) => rec.category === category);
  if (pending.length === 0) {
    return { recorded: false };
  }

  // Only match implicitly when the exact action matches a single pending approval;
  // never close a different action in the same category.
  const actionSeg = getActionSegment(toolName);
  const exactActionMatches = pending.filter(
    (rec) => rec.action.toLowerCase() === actionSeg || rec.action.toLowerCase() === toolName.toLowerCase()
  );

  const target = exactActionMatches.length === 1 ? exactActionMatches[0] : null;

  if (!target) {
    return { recorded: false };
  }

  await trust.recordOutcome(target.approval_id, status, note);
  return { recorded: true, approval_id: target.approval_id, status };
}
