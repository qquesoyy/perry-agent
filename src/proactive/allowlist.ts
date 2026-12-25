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
const ALLOWED_ANTIGRAVITY_PERRY_TOOLS = new Set<string>([
  ...SAFE_READ_ONLY_PERRY_TOOLS,
  "perry_watchers",
  "perry_schedule",
]);
const SAFE_TOOL_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ANTIGRAVITY_MCP_GRANT_RE = /^mcp\(([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.:-]+)\)$/;
const MCP_DUNDER_TOOL_RE = /^mcp__([A-Za-z0-9_.-]+?)__([A-Za-z0-9_.:-]+)$/;
const SLASH_TOOL_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.:-]+)$/;
const SINGLE_DOT_TOOL_RE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_:-]+)$/;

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

const PAYMENT_TOOL_TOKENS = new Set<string>([
  "pay",
  "payment",
  "payments",
  "payout",
  "debit",
  "invoice",
  "billing",
  "checkout",
  "wire",
  "charge",
  "purchase",
  "buy",
  "order",
  "subscribe",
  "withdraw",
  "transfer",
  "refund",
  "stripe",
  "paypal",
]);

const PAYMENT_TOOL_SUBSTRINGS: readonly string[] = [
  "payment",
  "checkout",
  "withdraw",
  "payout",
  "stripe",
  "paypal",
  "wiretransfer",
  "banktransfer",
  "refund",
  "billing",
  "invoice",
  "purchase",
  "charge",
  "debit",
  "wallet",
  "money",
  "crypto",
];

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isPerryToolName(name: string): boolean {
  return name.toLowerCase().includes("perry");
}

export function hasPaymentToolPattern(name: string): boolean {
  const tokens = splitIdentifierTokens(name);
  if (tokens.some((tok) => PAYMENT_TOOL_TOKENS.has(tok))) {
    return true;
  }
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return PAYMENT_TOOL_SUBSTRINGS.some((sub) => compact.includes(sub));
}

export function isSafeApprovedTool(rawName: string): boolean {
  if (typeof rawName !== "string") return false;
  const name = rawName.trim();
  if (name.length === 0 || name.includes("*") || name.includes("?")) {
    return false;
  }
  if (!SAFE_TOOL_NAME_REGEX.test(name)) {
    return false;
  }

  // Any name mentioning "perry" must match SAFE_READ_ONLY_PERRY_TOOLS verbatim.
  if (isPerryToolName(name)) {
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

function isAuthorizedPerryServerTool(server: string, tool: string): boolean {
  return server === "perry-agent" && ALLOWED_ANTIGRAVITY_PERRY_TOOLS.has(tool);
}

export function formatAntigravityAccessGrant(rawTool: string): string | null {
  if (typeof rawTool !== "string") return null;
  if (
    rawTool.length === 0 ||
    /\s/.test(rawTool) ||
    rawTool.includes("*") ||
    rawTool.includes("?")
  ) {
    return null;
  }
  if (hasPaymentToolPattern(rawTool)) {
    return null;
  }
  if (ALLOWED_ANTIGRAVITY_PERRY_TOOLS.has(rawTool)) {
    return `mcp(perry-agent/${rawTool})`;
  }

  const wrappedMatch = ANTIGRAVITY_MCP_GRANT_RE.exec(rawTool);
  if (wrappedMatch) {
    const [, server, tool] = wrappedMatch;
    if (isPerryToolName(rawTool) && !isAuthorizedPerryServerTool(server, tool)) {
      return null;
    }
    return rawTool;
  }

  const dunderMatch = MCP_DUNDER_TOOL_RE.exec(rawTool);
  if (dunderMatch) {
    const [, server, tool] = dunderMatch;
    if (tool.includes("__")) return null;
    if (isPerryToolName(rawTool) && !isAuthorizedPerryServerTool(server, tool)) {
      return null;
    }
    return `mcp(${server}/${tool})`;
  }

  const slashMatch = SLASH_TOOL_RE.exec(rawTool);
  if (slashMatch) {
    const [, server, tool] = slashMatch;
    if (isPerryToolName(rawTool) && !isAuthorizedPerryServerTool(server, tool)) {
      return null;
    }
    return `mcp(${server}/${tool})`;
  }

  const dotMatch = SINGLE_DOT_TOOL_RE.exec(rawTool);
  if (dotMatch) {
    const [, server, tool] = dotMatch;
    if (isPerryToolName(rawTool) && !isAuthorizedPerryServerTool(server, tool)) {
      return null;
    }
    return `mcp(${server}/${tool})`;
  }

  return null;
}
