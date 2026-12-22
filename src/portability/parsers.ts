import path from "node:path";
import type {
  TranscriptMessage,
  TranscriptPlatform,
  TranscriptV1,
} from "../types.js";

const DATA_URL_BASE64_REGEX =
  /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=_-]+/g;
const LONG_BASE64_REGEX =
  /(?<![A-Za-z0-9_/-])[A-Za-z0-9+/]{160,}={0,2}(?![A-Za-z0-9_/-])/g;
const PERRY_TOOL_REGEX = /(?:^|[^a-z0-9_]|__)perry_[a-z0-9_]+/i;
const PERRY_SLASH_CMD_REGEX = /(?:^|\s)\/perry(?:\s|$|[:.,!?])/i;

const MAX_MESSAGE_TEXT_CHARS = 8000;
const MAX_TOOL_NAMES_PER_MESSAGE = 50;
const MAX_DIGEST_USER_CHARS = 160;
const MAX_DIGEST_TOOLS_CHARS = 120;
const MAX_DIGEST_TOTAL_CHARS = 400;

const BINARY_BLOCK_TYPES = new Set([
  "image",
  "image_url",
  "input_image",
  "audio",
  "input_audio",
  "file",
  "blob",
  "binary",
  "video",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
    return undefined;
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    // Values below 1e11 are treated as epoch seconds.
    const ms = value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) {
      return d.toISOString();
    }
  }
  return undefined;
}

function sanitizeText(raw: string): string {
  let cleaned = raw
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(DATA_URL_BASE64_REGEX, "[binary-data omitted]")
    .replace(LONG_BASE64_REGEX, "[binary-data omitted]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length > MAX_MESSAGE_TEXT_CHARS) {
    cleaned = cleaned.slice(0, MAX_MESSAGE_TEXT_CHARS).trimEnd() + "…[truncated]";
  }
  return cleaned;
}

function formatToolSummary(names: string[]): string | undefined {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  if (unique.length === 0) return undefined;
  if (unique.length <= MAX_TOOL_NAMES_PER_MESSAGE) {
    return unique.join(", ");
  }
  return `${unique.slice(0, MAX_TOOL_NAMES_PER_MESSAGE).join(", ")} (+${
    unique.length - MAX_TOOL_NAMES_PER_MESSAGE
  } more)`;
}

function extractToolName(item: Record<string, unknown>): string | undefined {
  const direct = asNonEmptyString(item.name);
  if (direct) return direct;
  if (isPlainObject(item.function)) {
    return asNonEmptyString(item.function.name);
  }
  return undefined;
}

function parseJsonlObjects(jsonl: string): Record<string, unknown>[] {
  if (typeof jsonl !== "string" || jsonl.length === 0) return [];
  const records: Record<string, unknown>[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (isPlainObject(parsed)) {
      records.push(parsed);
    }
  }
  return records;
}

function trackTimestamp(
  state: { startedMs?: number; endedMs?: number },
  iso: string | undefined
): void {
  if (!iso) return;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return;
  if (state.startedMs === undefined || ms < state.startedMs) {
    state.startedMs = ms;
  }
  if (state.endedMs === undefined || ms > state.endedMs) {
    state.endedMs = ms;
  }
}

function truncateSingleLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return single.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

function buildDigest(messages: TranscriptMessage[]): string {
  if (messages.length === 0) return "Empty session";

  const firstUser = messages.find((m) => m.role === "user" && m.text.length > 0);
  const allTools: string[] = [];
  const seenTools = new Set<string>();
  for (const m of messages) {
    if (!m.tool_summary) continue;
    for (const raw of m.tool_summary.split(",")) {
      const name = raw.replace(/\s*\(\+\d+\s+more\)$/, "").trim();
      if (name && !seenTools.has(name)) {
        seenTools.add(name);
        allTools.push(name);
      }
    }
  }

  const parts: string[] = [];
  if (firstUser) {
    parts.push(truncateSingleLine(firstUser.text, MAX_DIGEST_USER_CHARS));
  } else {
    const firstWithText = messages.find((m) => m.text.length > 0);
    if (firstWithText) {
      parts.push(truncateSingleLine(firstWithText.text, MAX_DIGEST_USER_CHARS));
    }
  }
  if (allTools.length > 0) {
    parts.push(
      `tools: ${truncateSingleLine(allTools.join(", "), MAX_DIGEST_TOOLS_CHARS)}`
    );
  }
  parts.push(`(${messages.length} msgs)`);

  return truncateSingleLine(parts.join(" | "), MAX_DIGEST_TOTAL_CHARS);
}

function finalizeTranscript(
  platform: TranscriptPlatform,
  sessionId: string,
  workspace: string | undefined,
  tsState: { startedMs?: number; endedMs?: number },
  messages: TranscriptMessage[]
): TranscriptV1 {
  const result: TranscriptV1 = {
    schema_ver: 1,
    source_platform: platform,
    session_id: sessionId,
    started_at: new Date(tsState.startedMs ?? 0).toISOString(),
    messages,
    digest: buildDigest(messages),
  };
  const cleanWorkspace = asNonEmptyString(workspace);
  if (cleanWorkspace) {
    result.workspace = cleanWorkspace;
  }
  if (tsState.endedMs !== undefined) {
    result.ended_at = new Date(tsState.endedMs).toISOString();
  }
  return result;
}

function mapRole(raw: unknown): TranscriptMessage["role"] | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.toLowerCase();
  if (lower === "user" || lower === "user_input") return "user";
  if (lower === "assistant" || lower === "model" || lower === "planner_response") {
    return "assistant";
  }
  if (lower === "system" || lower === "developer") return "system";
  if (lower === "tool" || lower === "tool_result" || lower === "function") {
    return "tool";
  }
  return undefined;
}

function extractContentAndTools(
  content: unknown,
  texts: string[],
  tools: string[]
): void {
  if (typeof content === "string") {
    const cleaned = sanitizeText(content);
    if (cleaned) texts.push(cleaned);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (typeof block === "string") {
      const cleaned = sanitizeText(block);
      if (cleaned) texts.push(cleaned);
      continue;
    }
    if (!isPlainObject(block)) continue;
    const type = typeof block.type === "string" ? block.type.toLowerCase() : "";
    if (BINARY_BLOCK_TYPES.has(type) || type === "thinking" || type === "tool_result") {
      continue;
    }
    if ("inlineData" in block || "inline_data" in block) {
      continue;
    }
    if (type === "tool_use" || type === "function_call" || type === "tool_call") {
      const name = extractToolName(block);
      if (name) tools.push(name);
      continue;
    }
    if (isPlainObject(block.functionCall)) {
      const name = asNonEmptyString(block.functionCall.name);
      if (name) tools.push(name);
      continue;
    }
    if (isPlainObject(block.functionResponse)) {
      const name = asNonEmptyString(block.functionResponse.name);
      if (name) tools.push(name);
      continue;
    }
    const text = asNonEmptyString(block.text);
    if (text) {
      const cleaned = sanitizeText(text);
      if (cleaned) texts.push(cleaned);
    }
  }
}

function pushMessage(
  messages: TranscriptMessage[],
  role: TranscriptMessage["role"],
  timestamp: string | undefined,
  texts: string[],
  tools: string[]
): void {
  const joinedText = sanitizeText(texts.join("\n"));
  const toolSummary = formatToolSummary(tools);
  if (!joinedText && !toolSummary) return;

  const msg: TranscriptMessage = { role, text: joinedText };
  if (timestamp) msg.timestamp = timestamp;
  if (toolSummary) msg.tool_summary = toolSummary;
  messages.push(msg);
}

export function parseAntigravityTranscript(
  jsonl: string,
  sessionId: string,
  workspace?: string
): TranscriptV1 {
  const records = parseJsonlObjects(jsonl);
  const tsState: { startedMs?: number; endedMs?: number } = {};
  const messages: TranscriptMessage[] = [];
  let resolvedWorkspace = asNonEmptyString(workspace);

  for (const rec of records) {
    if (!resolvedWorkspace) {
      resolvedWorkspace =
        asNonEmptyString(rec.workspace) ?? asNonEmptyString(rec.cwd);
    }
    const timestamp = normalizeTimestamp(
      rec.timestamp ?? rec.created_at ?? rec.ts ?? rec.time
    );
    trackTimestamp(tsState, timestamp);

    const recType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    const msgObj = isPlainObject(rec.message) ? rec.message : undefined;
    const role =
      mapRole(rec.role) ??
      mapRole(msgObj?.role) ??
      mapRole(rec.type) ??
      (recType === "tool_call" ? "assistant" : undefined);
    if (!role) continue;

    const texts: string[] = [];
    const tools: string[] = [];

    if (recType !== "tool_result") {
      if (typeof rec.content === "string" || Array.isArray(rec.content)) {
        extractContentAndTools(rec.content, texts, tools);
      }
      if (Array.isArray(rec.parts)) {
        extractContentAndTools(rec.parts, texts, tools);
      }
      if (typeof rec.text === "string") {
        extractContentAndTools(rec.text, texts, tools);
      }
      if (typeof rec.message === "string") {
        extractContentAndTools(rec.message, texts, tools);
      } else if (msgObj) {
        extractContentAndTools(msgObj.content, texts, tools);
        extractContentAndTools(msgObj.parts, texts, tools);
      }
    }

    if (recType === "tool_call" || recType === "tool_result") {
      const name = extractToolName(rec);
      if (name) tools.push(name);
    }
    for (const key of ["tool_calls", "toolCalls"] as const) {
      const calls = rec[key];
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (!isPlainObject(call)) continue;
        const name = extractToolName(call);
        if (name) tools.push(name);
      }
    }

    pushMessage(messages, role, timestamp, texts, tools);
  }

  return finalizeTranscript(
    "antigravity",
    sessionId,
    resolvedWorkspace,
    tsState,
    messages
  );
}

export function parseClaudeTranscript(
  jsonl: string,
  sessionId: string,
  workspace?: string
): TranscriptV1 {
  const records = parseJsonlObjects(jsonl);
  const tsState: { startedMs?: number; endedMs?: number } = {};
  const messages: TranscriptMessage[] = [];
  let resolvedWorkspace = asNonEmptyString(workspace);

  for (const rec of records) {
    if (!resolvedWorkspace) {
      resolvedWorkspace =
        asNonEmptyString(rec.cwd) ?? asNonEmptyString(rec.workspace);
    }
    const timestamp = normalizeTimestamp(rec.timestamp ?? rec.created_at);
    const recType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    if (
      recType === "file-history-snapshot" ||
      recType === "queue-operation" ||
      recType === "progress" ||
      recType === "summary"
    ) {
      continue;
    }

    trackTimestamp(tsState, timestamp);

    const msgObj = isPlainObject(rec.message) ? rec.message : undefined;
    const role = mapRole(msgObj?.role) ?? mapRole(rec.role) ?? mapRole(recType);
    if (!role) continue;

    const texts: string[] = [];
    const tools: string[] = [];

    if (msgObj) {
      extractContentAndTools(msgObj.content, texts, tools);
    } else if (typeof rec.content === "string" || Array.isArray(rec.content)) {
      extractContentAndTools(rec.content, texts, tools);
    } else if (typeof rec.text === "string") {
      extractContentAndTools(rec.text, texts, tools);
    }

    pushMessage(messages, role, timestamp, texts, tools);
  }

  return finalizeTranscript(
    "claude",
    sessionId,
    resolvedWorkspace,
    tsState,
    messages
  );
}

export function parseCodexTranscript(
  jsonl: string,
  sessionId: string
): TranscriptV1 {
  const records = parseJsonlObjects(jsonl);
  const tsState: { startedMs?: number; endedMs?: number } = {};
  const messages: TranscriptMessage[] = [];
  const seenResponseTexts = new Set<string>();
  let resolvedWorkspace: string | undefined;

  for (const rec of records) {
    const timestamp = normalizeTimestamp(rec.timestamp ?? rec.created_at);
    trackTimestamp(tsState, timestamp);

    const recType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    const payload = isPlainObject(rec.payload) ? rec.payload : undefined;

    if (recType === "session_meta" || recType === "turn_context") {
      if (!resolvedWorkspace && payload) {
        resolvedWorkspace =
          asNonEmptyString(payload.cwd) ?? asNonEmptyString(payload.workspace);
      }
      continue;
    }

    if (!resolvedWorkspace) {
      resolvedWorkspace =
        asNonEmptyString(rec.cwd) ??
        asNonEmptyString(rec.workspace) ??
        (payload
          ? asNonEmptyString(payload.cwd) ?? asNonEmptyString(payload.workspace)
          : undefined);
    }

    if (recType === "response_item" && payload) {
      const itemType =
        typeof payload.type === "string" ? payload.type.toLowerCase() : "";
      if (itemType === "message") {
        const role = mapRole(payload.role);
        if (!role) continue;
        const texts: string[] = [];
        const tools: string[] = [];
        extractContentAndTools(payload.content, texts, tools);
        const beforeLen = messages.length;
        pushMessage(messages, role, timestamp, texts, tools);
        if (messages.length > beforeLen) {
          seenResponseTexts.add(`${role}\0${messages[messages.length - 1].text}`);
        }
        continue;
      }
      if (
        itemType === "function_call" ||
        itemType === "custom_tool_call" ||
        itemType === "local_shell_call"
      ) {
        const toolName =
          extractToolName(payload) ??
          (itemType === "local_shell_call" ? "shell" : undefined);
        if (toolName) {
          pushMessage(messages, "assistant", timestamp, [], [toolName]);
        }
        continue;
      }
      // Skip function_call_output / custom_tool_call_output raw dumps.
      continue;
    }

    if (recType === "event_msg" && payload) {
      const eventType =
        typeof payload.type === "string" ? payload.type.toLowerCase() : "";
      const role =
        eventType === "user_message"
          ? "user"
          : eventType === "agent_message"
            ? "assistant"
            : undefined;
      const text = asNonEmptyString(payload.message);
      if (role && text) {
        const cleaned = sanitizeText(text);
        if (cleaned && !seenResponseTexts.has(`${role}\0${cleaned}`)) {
          pushMessage(messages, role, timestamp, [cleaned], []);
        }
      }
      continue;
    }

    // Fallback for simplified top-level JSONL records.
    const role = mapRole(rec.role);
    if (role) {
      const texts: string[] = [];
      const tools: string[] = [];
      extractContentAndTools(rec.content, texts, tools);
      if (typeof rec.text === "string") {
        extractContentAndTools(rec.text, texts, tools);
      }
      if (Array.isArray(rec.tool_calls)) {
        for (const call of rec.tool_calls) {
          if (!isPlainObject(call)) continue;
          const name = extractToolName(call);
          if (name) tools.push(name);
        }
      }
      pushMessage(messages, role, timestamp, texts, tools);
    }
  }

  return finalizeTranscript(
    "codex",
    sessionId,
    resolvedWorkspace,
    tsState,
    messages
  );
}

export function isPerrySession(
  transcript: TranscriptV1,
  approvedPersonalDirs: string[]
): boolean {
  const workspace = asNonEmptyString(transcript.workspace);
  if (workspace) {
    const posixNormalized = path.posix.normalize(workspace.replaceAll("\\", "/"));
    const resolvedNormalized = path.isAbsolute(posixNormalized)
      ? path.resolve(posixNormalized).replaceAll("\\", "/")
      : posixNormalized;
    const segments = resolvedNormalized.split("/").filter((s) => s.length > 0);
    if (segments.includes("my-perry")) {
      return true;
    }
    if (path.isAbsolute(posixNormalized)) {
      const resolvedWs = path.resolve(posixNormalized);
      for (const rawDir of approvedPersonalDirs) {
        const dir = asNonEmptyString(rawDir);
        if (!dir) continue;
        const normalizedDir = path.posix.normalize(dir.replaceAll("\\", "/"));
        if (/^[A-Za-z]:\/?$/.test(normalizedDir) || normalizedDir === "/") continue;
        if (!path.isAbsolute(normalizedDir)) continue;
        const resolvedDir = path.resolve(normalizedDir);
        if (resolvedDir === path.parse(resolvedDir).root) continue;
        const prefix = resolvedDir.endsWith(path.sep)
          ? resolvedDir
          : resolvedDir + path.sep;
        if (resolvedWs === resolvedDir || resolvedWs.startsWith(prefix)) {
          return true;
        }
      }
    }
  }

  for (const msg of transcript.messages) {
    if (msg.tool_summary && PERRY_TOOL_REGEX.test(msg.tool_summary)) {
      return true;
    }
    if (msg.role === "user" && PERRY_SLASH_CMD_REGEX.test(msg.text)) {
      return true;
    }
  }

  return false;
}
