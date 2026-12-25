#!/usr/bin/env node

// src/cli/commands.ts
import { execFile as execFile7 } from "node:child_process";
import { readFile as readFile4 } from "node:fs/promises";
import path18 from "node:path";
import { createInterface as createInterface2 } from "node:readline/promises";
import { promisify as promisify4 } from "node:util";

// src/adapters/detect.ts
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
var FENCE_START = "<!-- PERRY-AGENT:START -->";
var FENCE_END = "<!-- PERRY-AGENT:END -->";
var PERRY_SKILL_DIR_REGEX = /^perry-[A-Za-z0-9_-]+$/;
function getPlatformPaths(homeDir = os.homedir()) {
  const resolvedHome = path.resolve(homeDir);
  const antigravityConfigDir = path.join(resolvedHome, ".gemini", "config");
  const claudeDir = path.join(resolvedHome, ".claude");
  const codexDir = path.join(resolvedHome, ".codex");
  return {
    homeDir: resolvedHome,
    antigravityConfigDir,
    antigravityPluginDir: path.join(antigravityConfigDir, "plugins", "perry-agent"),
    antigravitySidecarsDir: path.join(antigravityConfigDir, "sidecars"),
    claudeConfigPath: path.join(resolvedHome, ".claude.json"),
    claudeDir,
    claudeMdPath: path.join(claudeDir, "CLAUDE.md"),
    claudeSkillsDir: path.join(claudeDir, "skills"),
    claudeSettingsPath: path.join(claudeDir, "settings.json"),
    codexDir,
    codexConfigPath: path.join(codexDir, "config.toml"),
    codexAgentsMdPath: path.join(codexDir, "AGENTS.md"),
    codexSkillsDir: path.join(codexDir, "skills")
  };
}
async function pathExists(targetPath) {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}
function isEnoent(err) {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function assertInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Refusing path outside allowed directory: ${resolvedTarget}`);
  }
}
async function detectInstalledPlatforms(homeDir = os.homedir()) {
  const paths = getPlatformPaths(homeDir);
  const [hasAgConfig, hasAgRoot, hasClaudeDir, hasClaudeJson, hasCodexDir] = await Promise.all([
    pathExists(paths.antigravityConfigDir),
    pathExists(path.join(paths.homeDir, ".gemini")),
    pathExists(paths.claudeDir),
    pathExists(paths.claudeConfigPath),
    pathExists(paths.codexDir)
  ]);
  return {
    antigravity: hasAgConfig || hasAgRoot,
    claude: hasClaudeDir || hasClaudeJson,
    codex: hasCodexDir,
    paths
  };
}
async function readTextOrNull(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}
async function writeFileAtomic(targetPath, content, defaultMode = 384) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  let mode = defaultMode;
  try {
    const existing = await stat(targetPath);
    mode = existing.mode & 511;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  const rand = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh;
  try {
    fh = await open(tmpPath, "w", mode);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = void 0;
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
    await unlink(tmpPath).catch(() => {
    });
    throw err;
  }
}
function splitLinesKeepingEndings(text) {
  if (text.length === 0) return [];
  return text.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
}
function isBlankLine(line) {
  return line.trim().length === 0;
}
function findFenceBounds(lines) {
  const starts = [];
  const ends = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === FENCE_START) starts.push(i);
    if (trimmed === FENCE_END) ends.push(i);
  }
  if (starts.length === 0 && ends.length === 0) {
    return null;
  }
  if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) {
    throw new Error(
      `Malformed ${FENCE_START} / ${FENCE_END} markers; refusing to modify user rules file`
    );
  }
  return { startIdx: starts[0], endIdx: ends[0] };
}
function upsertFencedBlock(existing, content) {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const normalizedBody = content.replace(/\r\n/g, "\n").trimEnd();
  const blockText = `${FENCE_START}${eol}${normalizedBody.replace(/\n/g, eol)}${eol}${FENCE_END}${eol}`;
  const lines = splitLinesKeepingEndings(existing);
  const bounds = findFenceBounds(lines);
  if (bounds) {
    const before = lines.slice(0, bounds.startIdx).join("");
    const after = lines.slice(bounds.endIdx + 1).join("");
    return `${before}${blockText}${after}`;
  }
  if (existing.length === 0) {
    return blockText;
  }
  if (existing.endsWith(`${eol}${eol}`)) {
    return `${existing}${blockText}`;
  }
  if (existing.endsWith("\n") || existing.endsWith("\r")) {
    return `${existing}${eol}${blockText}`;
  }
  return `${existing}${eol}${eol}${blockText}`;
}
function removeFencedBlock(existing) {
  const lines = splitLinesKeepingEndings(existing);
  const bounds = findFenceBounds(lines);
  if (!bounds) {
    return existing;
  }
  const before = lines.slice(0, bounds.startIdx);
  const after = lines.slice(bounds.endIdx + 1);
  if (before.length > 0 && isBlankLine(before[before.length - 1]) && (after.length === 0 || isBlankLine(after[0]))) {
    before.pop();
  }
  return `${before.join("")}${after.join("")}`;
}
async function resolveDefaultAssetsDir() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../assets"),
    path.resolve(here, "../assets"),
    path.resolve(here, "../../../assets")
  ];
  for (const candidate of candidates) {
    if (await pathExists(path.join(candidate, "rules", "PERRY_CORE.md"))) {
      return candidate;
    }
  }
  return candidates[0];
}
async function loadCoreRule(assetsDir) {
  const baseDir = assetsDir ? path.resolve(assetsDir) : await resolveDefaultAssetsDir();
  const rulePath = path.join(baseDir, "rules", "PERRY_CORE.md");
  return readFile(rulePath, "utf8");
}
async function copyDirNoSymlinks(srcDir, destDir) {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const st = await lstat(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink in skill directory: ${srcPath}`);
    }
    if (st.isDirectory()) {
      await copyDirNoSymlinks(srcPath, destPath);
    } else if (st.isFile()) {
      await copyFile(srcPath, destPath);
    }
  }
}
async function syncPerrySkills(skillsSourceDir, targetSkillsDir) {
  let entries;
  try {
    entries = await readdir(skillsSourceDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const synced = [];
  const resolvedSource = path.resolve(skillsSourceDir);
  const resolvedTarget = path.resolve(targetSkillsDir);
  for (const entry of entries) {
    if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
    const srcSkillDir = path.join(resolvedSource, entry.name);
    const destSkillDir = path.join(resolvedTarget, entry.name);
    assertInsideDir(resolvedSource, srcSkillDir);
    assertInsideDir(resolvedTarget, destSkillDir);
    const st = await lstat(srcSkillDir);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    await rm(destSkillDir, { recursive: true, force: true });
    await copyDirNoSymlinks(srcSkillDir, destSkillDir);
    synced.push(entry.name);
  }
  return synced.sort();
}
async function removePerrySkills(targetSkillsDir) {
  let entries;
  try {
    entries = await readdir(targetSkillsDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const removed = [];
  const resolvedTarget = path.resolve(targetSkillsDir);
  for (const entry of entries) {
    if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
    const skillDir = path.join(resolvedTarget, entry.name);
    assertInsideDir(resolvedTarget, skillDir);
    const st = await lstat(skillDir);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    await rm(skillDir, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}
function isScriptPath(bin) {
  return /\.(mjs|cjs|js|ts)$/i.test(bin);
}
function resolvePerryMcpCommand(perryBin) {
  const bin = perryBin?.trim() || "perry";
  if (isScriptPath(bin)) {
    return { command: process.execPath, args: [bin, "mcp"] };
  }
  return { command: bin, args: ["mcp"] };
}
function quoteShellArg(value, platform = process.platform) {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  if (platform === "win32") {
    if (/["\r\n\0%!$`]/.test(value)) {
      throw new Error("Unsafe characters in hook command path");
    }
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
function formatPerryHookCommand(event, platform, perryBin, workspaceDir) {
  const bin = perryBin?.trim() || "perry";
  const prefix = isScriptPath(bin) ? `${quoteShellArg(process.execPath)} ${quoteShellArg(bin)}` : quoteShellArg(bin);
  const wsPart = workspaceDir ? ` --workspace ${quoteShellArg(path.resolve(workspaceDir))}` : "";
  return `${prefix} hook ${event} --platform ${platform}${wsPart} --source perry-agent`;
}

// src/proactive/allowlist.ts
var SAFE_READ_ONLY_PERRY_TOOLS = Object.freeze([
  "perry_session_briefing",
  "perry_tasks",
  "perry_life_tracker",
  "perry_research",
  "perry_memory",
  "perry_comms_snapshot",
  "perry_approvals",
  "perry_handoff",
  "perry_schedule"
]);
var SAFE_READ_ONLY_PERRY_SET = new Set(SAFE_READ_ONLY_PERRY_TOOLS);
var ALLOWED_ANTIGRAVITY_PERRY_TOOLS = /* @__PURE__ */ new Set([
  ...SAFE_READ_ONLY_PERRY_TOOLS,
  "perry_watchers",
  "perry_schedule"
]);
var SAFE_TOOL_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
var ANTIGRAVITY_MCP_GRANT_RE = /^mcp\(([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.:-]+)\)$/;
var MCP_DUNDER_TOOL_RE = /^mcp__([A-Za-z0-9_.-]+?)__([A-Za-z0-9_.:-]+)$/;
var SLASH_TOOL_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.:-]+)$/;
var SINGLE_DOT_TOOL_RE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_:-]+)$/;
var ALLOWED_READ_ONLY_VERBS = /* @__PURE__ */ new Set([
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
  "status"
]);
var FORBIDDEN_TOOL_TOKENS = /* @__PURE__ */ new Set([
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
  "chown"
]);
var FORBIDDEN_TOOL_SUBSTRINGS = [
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
  "unlink"
];
var PAYMENT_TOOL_TOKENS = /* @__PURE__ */ new Set([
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
  "paypal"
]);
var PAYMENT_TOOL_SUBSTRINGS = [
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
  "crypto"
];
function splitIdentifierTokens(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function isPerryToolName(name) {
  return name.toLowerCase().includes("perry");
}
function hasPaymentToolPattern(name) {
  const tokens = splitIdentifierTokens(name);
  if (tokens.some((tok) => PAYMENT_TOOL_TOKENS.has(tok))) {
    return true;
  }
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return PAYMENT_TOOL_SUBSTRINGS.some((sub) => compact.includes(sub));
}
function isSafeApprovedTool(rawName) {
  if (typeof rawName !== "string") return false;
  const name = rawName.trim();
  if (name.length === 0 || name.includes("*") || name.includes("?")) {
    return false;
  }
  if (!SAFE_TOOL_NAME_REGEX.test(name)) {
    return false;
  }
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
  const segments = name.split(/[:/.]|__/).filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? name;
  const actionTokens = splitIdentifierTokens(lastSegment);
  if (actionTokens.length === 0) return false;
  return ALLOWED_READ_ONLY_VERBS.has(actionTokens[0]) || segments.length === 1 && actionTokens.length >= 3 && ALLOWED_READ_ONLY_VERBS.has(actionTokens[1]);
}
function buildHeadlessAllowlist(approvedReadOnlyTools) {
  const result = new Set(SAFE_READ_ONLY_PERRY_TOOLS);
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
function isAuthorizedPerryServerTool(server, tool) {
  return server === "perry-agent" && ALLOWED_ANTIGRAVITY_PERRY_TOOLS.has(tool);
}
function formatAntigravityAccessGrant(rawTool) {
  if (typeof rawTool !== "string") return null;
  if (rawTool.length === 0 || /\s/.test(rawTool) || rawTool.includes("*") || rawTool.includes("?")) {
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

// src/security/watcher-grants.ts
import { randomBytes as randomBytes2, randomUUID } from "node:crypto";
import { constants as fsConstants2 } from "node:fs";
import {
  lstat as lstat2,
  mkdir as mkdir2,
  open as open2,
  readdir as readdir2,
  rename as rename2,
  unlink as unlink2
} from "node:fs/promises";
import os2 from "node:os";
import path2 from "node:path";

// src/types.ts
var RECORD_KINDS = [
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
  "watcher_state"
];
var TRUST_CATEGORIES = [
  "read_only",
  "drafts_and_vault",
  "file_organize",
  "comms_send",
  "calendar_write",
  "file_delete",
  "web_submit",
  "payments"
];

// src/security/watcher-grants.ts
var WATCHER_GRANT_TTL_MS = 12e4;
var VALID_CATEGORIES = new Set(TRUST_CATEGORIES);
var SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
var SAFE_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
var GRANT_FILE_RE = /^grant-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
function isSafeSegment(value) {
  return typeof value === "string" && value.length > 0 && value !== "." && !value.includes("..") && !value.includes("/") && !value.includes("\\") && !value.includes("\0") && SAFE_SEGMENT_RE.test(value);
}
function isSafeExactToolName(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed === value && !trimmed.includes("*") && !trimmed.includes("?") && SAFE_TOOL_NAME_RE.test(trimmed) && !isPerryToolName(trimmed) && !hasPaymentToolPattern(trimmed);
}
function isEnoent2(err) {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
function isErrno(err, code) {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}
function resolveWatcherGrantsDir(env = process.env) {
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path2.join(os2.homedir(), "AppData", "Local");
    return path2.join(localAppData, "perry-agent", "grants");
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.length > 0 && path2.isAbsolute(env.XDG_RUNTIME_DIR)) {
    return path2.join(env.XDG_RUNTIME_DIR, "perry-agent", "grants");
  }
  return path2.join(os2.tmpdir(), `perry-agent-${uid}`, "grants");
}
async function assertSafeOwnedDir(dirPath) {
  const dirStat = await lstat2(dirPath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(
      `Watcher grants directory is not a real directory: ${dirPath}`
    );
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error(
        `Watcher grants directory is not owned by current user: ${dirPath}`
      );
    }
    if ((dirStat.mode & 63) !== 0) {
      throw new Error(
        `Watcher grants directory must not be accessible to group/others: ${dirPath}`
      );
    }
  }
}
async function ensureSafeGrantsDir(overrideDir) {
  const dir = overrideDir ?? resolveWatcherGrantsDir();
  if (!overrideDir) {
    const parent = path2.dirname(dir);
    await mkdir2(parent, { recursive: true, mode: 448 });
    await assertSafeOwnedDir(parent);
  }
  await mkdir2(dir, { recursive: true, mode: 448 });
  await assertSafeOwnedDir(dir);
  return dir;
}
async function readGrantFile(filePath) {
  let st;
  try {
    st = await lstat2(filePath);
  } catch (err) {
    if (isEnoent2(err)) return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  const openFlags = fsConstants2.O_RDONLY | (fsConstants2.O_NOFOLLOW ?? 0);
  let fh;
  let raw;
  try {
    try {
      fh = await open2(filePath, openFlags);
    } catch (err) {
      if (isEnoent2(err) || isErrno(err, "ELOOP")) return null;
      throw err;
    }
    const fstat = await fh.stat();
    if (!fstat.isFile() || fstat.dev !== st.dev || fstat.ino !== st.ino) {
      return null;
    }
    raw = (await fh.readFile()).toString("utf8");
  } finally {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed;
  if (!isSafeSegment(rec.grant_id) || !isSafeSegment(rec.watcher_id)) {
    return null;
  }
  if (typeof rec.category !== "string" || !VALID_CATEGORIES.has(rec.category) || rec.category === "payments") {
    return null;
  }
  if (typeof rec.issued_at_ms !== "number" || !Number.isFinite(rec.issued_at_ms) || typeof rec.expires_at_ms !== "number" || !Number.isFinite(rec.expires_at_ms) || rec.expires_at_ms <= rec.issued_at_ms || rec.expires_at_ms - rec.issued_at_ms > WATCHER_GRANT_TTL_MS) {
    return null;
  }
  let allowedTools;
  if (rec.allowed_tools !== void 0) {
    if (!Array.isArray(rec.allowed_tools) || rec.allowed_tools.length === 0) {
      return null;
    }
    for (const tool of rec.allowed_tools) {
      if (!isSafeExactToolName(tool)) return null;
    }
    allowedTools = [...rec.allowed_tools];
  }
  return {
    grant_id: rec.grant_id,
    watcher_id: rec.watcher_id,
    category: rec.category,
    ...allowedTools ? { allowed_tools: allowedTools } : {},
    issued_at_ms: rec.issued_at_ms,
    expires_at_ms: rec.expires_at_ms
  };
}
async function issueWatcherGrant(input) {
  if (!isSafeSegment(input.watcherId)) {
    throw new Error("Invalid watcherId for watcher grant");
  }
  if (typeof input.category !== "string" || !VALID_CATEGORIES.has(input.category)) {
    throw new Error(`Invalid trust category for watcher grant: ${String(input.category)}`);
  }
  if (input.category === "payments") {
    throw new Error("Watcher auto_act grants are permanently forbidden for payments");
  }
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? WATCHER_GRANT_TTL_MS;
  if (!Number.isFinite(nowMs)) {
    throw new Error("Invalid nowMs for watcher grant");
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > WATCHER_GRANT_TTL_MS) {
    throw new Error(
      `Invalid ttlMs for watcher grant: expected 1..${WATCHER_GRANT_TTL_MS}`
    );
  }
  let normalizedTools;
  if (input.allowedTools !== void 0) {
    if (!Array.isArray(input.allowedTools)) {
      throw new Error("Invalid allowedTools: expected array");
    }
    if (input.allowedTools.length === 0) {
      throw new Error(
        "allowed_tools cannot be empty; provide a narrow non-empty list of exact tool names or omit allowed_tools"
      );
    }
    const seen = /* @__PURE__ */ new Set();
    const list = [];
    for (const rawTool of input.allowedTools) {
      if (typeof rawTool !== "string") {
        throw new Error(
          `Invalid or wildcard tool name in allowedTools: "${String(rawTool)}"`
        );
      }
      if (isPerryToolName(rawTool)) {
        throw new Error(
          `Perry control tool is forbidden in allowedTools: "${rawTool}"`
        );
      }
      if (hasPaymentToolPattern(rawTool)) {
        throw new Error(
          `Payment tool is forbidden in allowedTools: "${rawTool}"`
        );
      }
      if (!isSafeExactToolName(rawTool)) {
        throw new Error(
          `Invalid or wildcard tool name in allowedTools: "${String(rawTool)}"`
        );
      }
      if (!seen.has(rawTool)) {
        seen.add(rawTool);
        list.push(rawTool);
      }
    }
    normalizedTools = list;
  }
  const dir = await ensureSafeGrantsDir(input.grantsDir);
  const grantId = randomUUID();
  const record = {
    grant_id: grantId,
    watcher_id: input.watcherId,
    category: input.category,
    ...normalizedTools ? { allowed_tools: normalizedTools } : {},
    issued_at_ms: nowMs,
    expires_at_ms: nowMs + ttlMs
  };
  const targetPath = path2.join(dir, `grant-${grantId}.json`);
  let fh;
  try {
    fh = await open2(targetPath, "wx", 384);
    await fh.writeFile(JSON.stringify(record), "utf8");
    await fh.sync();
    await fh.close();
    fh = void 0;
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
    await unlink2(targetPath).catch(() => {
    });
    throw err;
  }
  return record;
}
function isGrantActiveAt(record, nowMs) {
  return record.issued_at_ms <= nowMs && record.expires_at_ms > nowMs && record.expires_at_ms - nowMs <= WATCHER_GRANT_TTL_MS;
}
async function countActiveWatcherGrants(watcherId, nowMs, grantsDir) {
  if (!isSafeSegment(watcherId)) {
    return 0;
  }
  const ts = nowMs ?? Date.now();
  if (!Number.isFinite(ts)) {
    return 0;
  }
  const dir = grantsDir ?? resolveWatcherGrantsDir();
  try {
    if (!grantsDir) {
      await assertSafeOwnedDir(path2.dirname(dir));
    }
    await assertSafeOwnedDir(dir);
  } catch {
    return 0;
  }
  let names;
  try {
    names = await readdir2(dir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of names) {
    if (!GRANT_FILE_RE.test(name)) continue;
    const filePath = path2.join(dir, name);
    const record = await readGrantFile(filePath);
    if (!record) continue;
    if (record.expires_at_ms <= ts) {
      await unlink2(filePath).catch(() => {
      });
      continue;
    }
    if (!isGrantActiveAt(record, ts)) {
      continue;
    }
    if (record.watcher_id === watcherId) {
      count += 1;
    }
  }
  return count;
}
async function consumeMatchingWatcherGrant(category, toolName, opts) {
  if (typeof category !== "string" || !VALID_CATEGORIES.has(category) || category === "payments") {
    return null;
  }
  if (typeof toolName !== "string") {
    return null;
  }
  const normalizedTool = toolName.trim();
  if (normalizedTool.length === 0 || normalizedTool.includes("*") || normalizedTool.includes("?") || isPerryToolName(normalizedTool) || hasPaymentToolPattern(normalizedTool)) {
    return null;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    return null;
  }
  const dir = opts?.grantsDir ?? resolveWatcherGrantsDir();
  try {
    if (!opts?.grantsDir) {
      await assertSafeOwnedDir(path2.dirname(dir));
    }
    await assertSafeOwnedDir(dir);
  } catch {
    return null;
  }
  let names;
  try {
    names = await readdir2(dir);
  } catch (err) {
    if (isEnoent2(err)) return null;
    return null;
  }
  const candidates = [];
  for (const name of names) {
    if (!GRANT_FILE_RE.test(name)) continue;
    const filePath = path2.join(dir, name);
    const record = await readGrantFile(filePath);
    if (!record) continue;
    if (record.expires_at_ms <= nowMs) {
      await unlink2(filePath).catch(() => {
      });
      continue;
    }
    if (!isGrantActiveAt(record, nowMs)) {
      continue;
    }
    candidates.push({ name, filePath, record });
  }
  candidates.sort((a, b) => {
    if (a.record.issued_at_ms !== b.record.issued_at_ms) {
      return a.record.issued_at_ms - b.record.issued_at_ms;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  for (const candidate of candidates) {
    const rec = candidate.record;
    if (rec.category !== category) continue;
    if (rec.allowed_tools && rec.allowed_tools.length > 0 && !rec.allowed_tools.includes(normalizedTool)) {
      continue;
    }
    const claimedPath = path2.join(
      dir,
      `${candidate.name}.claimed.${process.pid}.${randomBytes2(4).toString("hex")}`
    );
    try {
      await rename2(candidate.filePath, claimedPath);
    } catch (err) {
      const errCode = err.code;
      if (errCode === "ENOENT" || process.platform === "win32" && (errCode === "EPERM" || errCode === "EBUSY" || errCode === "EACCES")) {
        continue;
      }
      throw err;
    }
    try {
      const claimed = await readGrantFile(claimedPath);
      if (claimed && isGrantActiveAt(claimed, nowMs) && claimed.category === category && (!claimed.allowed_tools || claimed.allowed_tools.length === 0 || claimed.allowed_tools.includes(normalizedTool))) {
        return claimed;
      }
    } finally {
      await unlink2(claimedPath).catch(() => {
      });
    }
  }
  return null;
}

// src/adapters/hooks-runner.ts
var BUILTIN_READ_ONLY_TOOLS = /* @__PURE__ */ new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebSearch",
  "WebFetch",
  "ListDir",
  "FindByName",
  "GrepSearch",
  "ViewFile"
]);
var PERRY_TOOL_ACTIONS = {
  perry_profile: {
    get: "read_only",
    patch: "drafts_and_vault"
  },
  perry_onboarding: {
    status: "read_only",
    record_turn: "drafts_and_vault",
    pause: "drafts_and_vault",
    complete: "drafts_and_vault"
  },
  perry_memory: {
    search: "read_only",
    upsert: "drafts_and_vault"
  },
  perry_tasks: {
    list: "read_only",
    upsert: "drafts_and_vault",
    complete: "drafts_and_vault",
    snooze: "drafts_and_vault"
  },
  perry_life_tracker: {
    summary: "read_only",
    weekly_review: "read_only",
    log: "drafts_and_vault",
    upsert_goal: "drafts_and_vault"
  },
  perry_research: {
    list: "read_only",
    upsert: "drafts_and_vault",
    archive: "drafts_and_vault"
  },
  perry_files_index: {
    search: "read_only",
    register: "drafts_and_vault"
  },
  perry_comms_snapshot: {
    get: "read_only",
    save: "drafts_and_vault"
  },
  perry_trust: {
    list_policies: "read_only",
    check: "read_only",
    tighten: "drafts_and_vault"
  },
  perry_approvals: {
    list_pending: "read_only",
    audit_log: "read_only",
    request: "drafts_and_vault"
  },
  perry_handoff: {
    latest: "read_only",
    save: "drafts_and_vault"
  },
  perry_transcripts: {
    search: "read_only",
    get_digest: "read_only"
  },
  perry_schedule: {
    get: "read_only",
    list_runs: "read_only",
    record_run: "drafts_and_vault"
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
    resume: "drafts_and_vault"
  }
};
var COMMS_PHRASES = [
  "send_email",
  "send_message",
  "reply_email",
  "slack_post",
  "send_mail",
  "send_sms",
  "send_dm"
];
var CALENDAR_PHRASES = [
  "create_event",
  "update_event",
  "delete_event",
  "cancel_event",
  "reschedule_event"
];
var FILE_DELETE_PHRASES = ["delete_file", "remove_file", "trash_file"];
var FILE_ORGANIZE_PHRASES = ["move_file", "rename_file"];
var WEB_SUBMIT_PHRASES = ["submit_form", "browser_submit", "post_form"];
function splitIdentifierTokens2(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function isPlainObject2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function getToolName(payload) {
  const toolCall = isPlainObject2(payload.toolCall) ? payload.toolCall : void 0;
  const raw = toolCall && toolCall.name !== void 0 ? toolCall.name : payload.tool_name ?? payload.toolName ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}
function getToolInput(payload) {
  const toolCall = isPlainObject2(payload.toolCall) ? payload.toolCall : void 0;
  const raw = toolCall && toolCall.args !== void 0 ? toolCall.args : payload.tool_input ?? payload.toolInput;
  return isPlainObject2(raw) ? raw : void 0;
}
function getActionSegment(toolName) {
  const parts = toolName.split(/[:/.]|__/).filter(Boolean);
  return (parts[parts.length - 1] ?? toolName).toLowerCase();
}
function hasAnyPhrase(snakeTokens, phrases) {
  return phrases.some((phrase) => {
    const pattern = new RegExp(`(?:^|_)${phrase}(?:_|$)`);
    return pattern.test(snakeTokens);
  });
}
function hasAllTokens(tokens, a, b) {
  return a.some((x) => tokens.has(x)) && b.some((y) => tokens.has(y));
}
function classifyPerryTool(normalized, toolInput) {
  const match = /^(?:mcp__perry[-_]agent__|mcp_perry[-_]agent_|perry[-_]agent\/)?(perry_[a-z_]+)$/i.exec(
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
  const action = typeof toolInput?.action === "string" ? toolInput.action.trim().toLowerCase() : "";
  if (tool === "perry_watchers" && (action === "upsert" || action === "set_mode")) {
    const inputObj = toolInput !== null && typeof toolInput === "object" && !Array.isArray(toolInput) ? toolInput : void 0;
    const hasAutoActMode = inputObj !== void 0 && Object.prototype.hasOwnProperty.call(inputObj, "action_mode") && inputObj.action_mode !== void 0 && inputObj.action_mode !== "notify_only";
    const hasAutoAction = inputObj !== void 0 && Object.prototype.hasOwnProperty.call(inputObj, "auto_action") && inputObj.auto_action !== void 0;
    const hasConfirmedAutoAct = inputObj !== void 0 && Object.prototype.hasOwnProperty.call(inputObj, "confirmed_auto_act") && inputObj.confirmed_auto_act !== void 0;
    return {
      matched: true,
      category: hasAutoActMode || hasAutoAction || hasConfirmedAutoAct ? null : "drafts_and_vault"
    };
  }
  const category = Object.prototype.hasOwnProperty.call(actionMap, action) ? actionMap[action] : null;
  return { matched: true, category };
}
function classifyToolCategory(toolName, toolInput) {
  const normalized = toolName.trim();
  if (normalized.length === 0) return null;
  if (BUILTIN_READ_ONLY_TOOLS.has(normalized)) {
    return "read_only";
  }
  const perryResult = classifyPerryTool(normalized, toolInput);
  if (perryResult.matched) {
    return perryResult.category;
  }
  const allTokensList = splitIdentifierTokens2(normalized);
  if (allTokensList.length === 0) return null;
  const allTokens = new Set(allTokensList);
  const snake = allTokensList.join("_");
  if (hasPaymentToolPattern(normalized)) {
    return "payments";
  }
  if (hasAnyPhrase(snake, COMMS_PHRASES) || allTokens.has("deliver") || allTokens.has("dm") || hasAllTokens(
    allTokens,
    ["send", "reply", "forward", "post"],
    ["email", "mail", "message", "msg", "sms", "slack", "gmail"]
  ) || hasAllTokens(allTokens, ["gmail"], ["send", "reply", "forward"]) || hasAllTokens(allTokens, ["slack"], ["post"])) {
    return "comms_send";
  }
  if (hasAnyPhrase(snake, CALENDAR_PHRASES) || hasAllTokens(
    allTokens,
    ["create", "update", "delete", "cancel", "reschedule", "book"],
    ["event", "meeting", "calendar"]
  )) {
    return "calendar_write";
  }
  if (hasAnyPhrase(snake, FILE_DELETE_PHRASES) || allTokens.has("unlink") || allTokens.has("rm") || hasAllTokens(
    allTokens,
    ["delete", "remove", "trash", "erase"],
    ["file", "files", "path", "dir", "folder", "doc", "document", "item", "object", "blob", "record"]
  )) {
    return "file_delete";
  }
  if (hasAnyPhrase(snake, WEB_SUBMIT_PHRASES) || hasAllTokens(allTokens, ["submit"], ["form", "web", "browser", "page"])) {
    return "web_submit";
  }
  if (hasAnyPhrase(snake, FILE_ORGANIZE_PHRASES) || allTokens.has("organize")) {
    return "file_organize";
  }
  return null;
}
function modeToDecision(mode) {
  if (mode === "auto") return "allow";
  if (mode === "deny") return "deny";
  return "ask";
}
async function evaluateGuardHook(payload, trust, opts) {
  const toolName = getToolName(payload);
  if (toolName.length === 0) {
    return {
      decision: "ask",
      reason: "Missing tool name in guard hook payload; requiring confirmation."
    };
  }
  const toolInput = getToolInput(payload);
  const category = classifyToolCategory(toolName, toolInput);
  if (category === null) {
    return {
      decision: "ask",
      reason: `Unclassified tool "${toolName}" requires confirmation.`
    };
  }
  const policy = await trust.check(category);
  const decision = modeToDecision(policy.mode);
  const isPerryTool = isPerryToolName(toolName);
  if (decision === "ask" && category !== "payments" && !isPerryTool && opts?.allowWatcherGrants !== false) {
    let grant = null;
    try {
      grant = await consumeMatchingWatcherGrant(category, toolName, {
        grantsDir: opts?.grantsDir
      });
    } catch {
      grant = null;
    }
    if (grant) {
      return {
        decision: "allow",
        reason: `watcher_auto_act:${grant.watcher_id}`
      };
    }
  }
  return {
    decision,
    reason: `Trust policy for "${category}" is "${policy.mode}" (tool: ${toolName}).`
  };
}
function extractApprovalId(payload) {
  const candidates = [payload.approval_id, payload.approvalId];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return void 0;
}
function detectOutcome(payload) {
  if (payload.is_error === true) {
    return { status: "failed", note: payload.tool_error ?? payload.error ?? "tool reported error" };
  }
  if (typeof payload.tool_error === "string" && payload.tool_error.trim().length > 0) {
    return { status: "failed", note: payload.tool_error.trim() };
  }
  if (typeof payload.error === "string" && payload.error.trim().length > 0) {
    return { status: "failed", note: payload.error.trim() };
  }
  if (payload.tool_response !== null && typeof payload.tool_response === "object" && payload.tool_response.isError === true) {
    return { status: "failed", note: "tool_response.isError is true" };
  }
  return { status: "executed" };
}
async function handlePostToolUseHook(payload, trust) {
  const toolName = getToolName(payload);
  const { status, note } = detectOutcome(payload);
  const toolInput = getToolInput(payload);
  const category = classifyToolCategory(toolName, toolInput);
  if (!category) {
    return { recorded: false };
  }
  const actionSeg = getActionSegment(toolName);
  const toolLower = toolName.toLowerCase();
  const matchesAction = (recAction) => {
    const normalized = recAction.toLowerCase();
    return normalized === actionSeg || normalized === toolLower;
  };
  const pendingList = await trust.listPending();
  const explicitId = extractApprovalId(payload);
  if (explicitId) {
    const matched = pendingList.find(
      (rec) => rec.approval_id === explicitId && rec.category === category && matchesAction(rec.action)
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
  const exactActionMatches = pending.filter((rec) => matchesAction(rec.action));
  const target = exactActionMatches.length === 1 ? exactActionMatches[0] : null;
  if (!target) {
    return { recorded: false };
  }
  await trust.recordOutcome(target.approval_id, status, note);
  return { recorded: true, approval_id: target.approval_id, status };
}

// src/adapters/installer.ts
import { copyFile as copyFile2, mkdir as mkdir8, readdir as readdir6, readFile as readFile2, rm as rm4 } from "node:fs/promises";
import os7 from "node:os";
import path12 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/proactive/runner.ts
import { execFile as execFile2 } from "node:child_process";
import { createHash as createHash2 } from "node:crypto";
import { access as access2, lstat as lstat4, mkdir as mkdir4, mkdtemp, open as open4, rm as rm2, unlink as unlink4, writeFile } from "node:fs/promises";
import os3 from "node:os";
import path4 from "node:path";

// src/core/briefing.ts
var MAX_BRIEFING_BULLETS = 7;
var MAX_URGENT_TASKS = 5;
var MAX_KEY_MEMORIES = 8;
var MAX_ACTIVE_GOALS = 5;
var MAX_ACTIVE_HABITS = 5;
var MAX_RECENT_LIFE_LOGS = 5;
var MEMORY_CONTENT_MAX_LEN = 200;
var LIFE_LOG_SUMMARY_MAX_LEN = 160;
var STALE_TASK_DAYS = 3;
var LIFE_LOG_WINDOW_DAYS = 6;
var DAY_MS = 24 * 60 * 60 * 1e3;
var DEFAULT_MORNING_TIME = "08:30";
var DEFAULT_SNAPSHOT_FRESH_MS = DAY_MS;
var PRIORITY_RANK = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3
};
var MEMORY_IMPORTANCE_RANK = {
  high: 0,
  normal: 1,
  low: 2
};
var WEEKDAY_INDEX = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};
var DEFAULT_SCHEDULE_CONFIG = Object.freeze({
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  morning_time: DEFAULT_MORNING_TIME,
  evening_time: "20:30",
  weekly_day: 0,
  weekly_time: "18:00",
  quiet_hours_start: "22:00",
  quiet_hours_end: "08:00",
  max_notifications_per_hour: 3,
  enabled_rituals: ["morning", "evening", "weekly", "reminders"],
  approved_background_connectors: [],
  sidecar_enabled: false
});
function createDateFormatter(timeZone) {
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (timeZone && timeZone.trim().length > 0) {
    try {
      const formatter2 = new Intl.DateTimeFormat("en-CA", {
        timeZone: timeZone.trim(),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
      });
      return { formatter: formatter2, timeZone: timeZone.trim() };
    } catch {
    }
  }
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: fallbackTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  return { formatter, timeZone: fallbackTz };
}
function getLocalDateAndTime(date, timeZone) {
  const { formatter, timeZone: effectiveTz } = createDateFormatter(timeZone);
  const parts = formatter.formatToParts(date);
  const lookup = (type) => parts.find((part) => part.type === type)?.value ?? "00";
  const year = lookup("year");
  const month = lookup("month");
  const day = lookup("day");
  const rawHour = lookup("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = lookup("minute");
  return {
    localDate: `${year}-${month}-${day}`,
    localTime: `${hour}:${minute}`,
    timeZone: effectiveTz
  };
}
function getLocalWeekday(date, timeZone) {
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short"
  }).format(date);
  return WEEKDAY_INDEX[short] ?? date.getUTCDay();
}
function parseIsoDateUtcMs(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}
function shiftIsoDate(isoDate, deltaDays) {
  return new Date(parseIsoDateUtcMs(isoDate) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}
function diffIsoDays(a, b) {
  return Math.round((parseIsoDateUtcMs(a) - parseIsoDateUtcMs(b)) / DAY_MS);
}
function toCanonicalRitual(ritual) {
  return ritual === "deadline" ? "reminders" : ritual;
}
function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : void 0;
}
function buildBriefingProfile(profile) {
  if (!profile) return void 0;
  const user_name = nonEmptyString(profile.user_name);
  const roles = Array.isArray(profile.roles) && profile.roles.length > 0 ? profile.roles : void 0;
  const daily_rhythm = nonEmptyString(profile.daily_rhythm);
  const timezone = nonEmptyString(profile.timezone);
  const notes = nonEmptyString(profile.notes);
  const projection = {
    ...user_name !== void 0 ? { user_name } : {},
    ...roles !== void 0 ? { roles } : {},
    ...daily_rhythm !== void 0 ? { daily_rhythm } : {},
    ...timezone !== void 0 ? { timezone } : {},
    ...notes !== void 0 ? { notes } : {}
  };
  return Object.keys(projection).length > 0 ? projection : void 0;
}
function checkCommsSnapshotFreshness(snapshot, now) {
  if (!snapshot) {
    return { fresh: false, stale_reason: "missing" };
  }
  const nowMs = now.getTime();
  if (snapshot.fresh_until) {
    const freshUntilMs = Date.parse(snapshot.fresh_until);
    if (Number.isFinite(freshUntilMs)) {
      return freshUntilMs >= nowMs ? { fresh: true } : { fresh: false, stale_reason: `expired at ${snapshot.fresh_until}` };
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
function truncate(text, maxLen) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}\u2026`;
}
function getDueLocalDate(dueAt, timeZone) {
  const trimmed = dueAt.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const dueMs = Date.parse(trimmed);
  if (!Number.isFinite(dueMs)) return null;
  return getLocalDateAndTime(new Date(dueMs), timeZone).localDate;
}
function isUrgentTask(task, localDate, nowMs, timeZone) {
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
async function getSingletonOrLatest(store, kind) {
  const byDefault = await store.get(kind, "default");
  if (byDefault) return byDefault.data;
  const list = await store.list(kind);
  return list[0]?.data ?? null;
}
async function buildSessionBriefing(store, trust, now = /* @__PURE__ */ new Date()) {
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
    watcherStateEnvs
  ] = await Promise.all([
    getSingletonOrLatest(store, "profile"),
    getSingletonOrLatest(store, "onboarding"),
    getSingletonOrLatest(store, "schedule"),
    store.list("memory"),
    store.list("goal"),
    store.list("habit"),
    store.list("life_log"),
    store.list("task"),
    trust.listPending(),
    store.list("comms_snapshot"),
    store.list("handoff"),
    store.list("ritual_run"),
    store.list("watcher"),
    store.list("watcher_state")
  ]);
  const effectiveTz = profile?.timezone ?? schedule?.timezone;
  const { localDate, localTime, timeZone } = getLocalDateAndTime(now, effectiveTz);
  const localWeekday = getLocalWeekday(now, timeZone);
  const nowMs = now.getTime();
  const enabledRituals = new Set(
    (schedule?.enabled_rituals ?? DEFAULT_SCHEDULE_CONFIG.enabled_rituals).map(
      toCanonicalRitual
    )
  );
  const hasNonFailedRunToday = (target) => ritualRuns.some(
    (env) => toCanonicalRitual(env.data.ritual_type) === target && env.data.local_date === localDate && env.data.status !== "failed"
  );
  const morningTime = schedule?.morning_time ?? DEFAULT_SCHEDULE_CONFIG.morning_time;
  const eveningTime = schedule?.evening_time ?? DEFAULT_SCHEDULE_CONFIG.evening_time;
  const weeklyDay = schedule?.weekly_day ?? DEFAULT_SCHEDULE_CONFIG.weekly_day;
  const weeklyTime = schedule?.weekly_time ?? DEFAULT_SCHEDULE_CONFIG.weekly_time;
  const missed_rituals = [];
  if (enabledRituals.has("morning") && localTime > morningTime && !hasNonFailedRunToday("morning")) {
    missed_rituals.push("morning");
  }
  if (enabledRituals.has("evening") && localTime > eveningTime && !hasNonFailedRunToday("evening")) {
    missed_rituals.push("evening");
  }
  if (enabledRituals.has("weekly") && localWeekday === weeklyDay && localTime > weeklyTime && !hasNonFailedRunToday("weekly")) {
    missed_rituals.push("weekly");
  }
  const missedMorningRitual = missed_rituals.includes("morning");
  const urgentEnvs = taskEnvs.filter(
    (env) => isUrgentTask(env.data, localDate, nowMs, timeZone)
  );
  const parseDueMs = (dueAt) => {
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
  const urgent_tasks = urgentEnvs.slice(0, MAX_URGENT_TASKS).map((env) => {
    let overdue_days;
    if (env.data.due_at) {
      const dueLocal = getDueLocalDate(env.data.due_at, timeZone);
      if (dueLocal !== null && dueLocal < localDate) {
        overdue_days = diffIsoDays(localDate, dueLocal);
      }
    }
    let stale_days;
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
      ...overdue_days !== void 0 ? { overdue_days } : {},
      ...stale_days !== void 0 ? { stale_days } : {}
    };
  });
  const user_profile = buildBriefingProfile(profile);
  const onboarding_summary = nonEmptyString(onboarding?.summary);
  const key_memories = [...memoryEnvs].sort((a, b) => {
    const rankA = MEMORY_IMPORTANCE_RANK[a.data.importance ?? "normal"] ?? 1;
    const rankB = MEMORY_IMPORTANCE_RANK[b.data.importance ?? "normal"] ?? 1;
    if (rankA !== rankB) return rankA - rankB;
    return b.timestamp_ms - a.timestamp_ms;
  }).slice(0, MAX_KEY_MEMORIES).map((env) => ({
    id: env.id,
    topic: env.data.topic,
    content: truncate(env.data.content, MEMORY_CONTENT_MAX_LEN),
    ...env.data.importance !== void 0 ? { importance: env.data.importance } : {},
    ...env.data.tags !== void 0 ? { tags: env.data.tags } : {}
  }));
  const active_goals = goalEnvs.filter((env) => env.data.status === "active").sort((a, b) => b.timestamp_ms - a.timestamp_ms).slice(0, MAX_ACTIVE_GOALS).map((env) => ({
    id: env.id,
    title: env.data.title,
    area: env.data.area,
    ...env.data.target_date !== void 0 ? { target_date: env.data.target_date } : {},
    ...env.data.progress !== void 0 ? { progress: env.data.progress } : {}
  }));
  const active_habits = habitEnvs.filter((env) => env.data.active === true).sort((a, b) => b.timestamp_ms - a.timestamp_ms).slice(0, MAX_ACTIVE_HABITS).map((env) => ({
    id: env.id,
    title: env.data.title,
    cadence: env.data.cadence,
    ...env.data.target_per_period !== void 0 ? { target_per_period: env.data.target_per_period } : {}
  }));
  const minLifeLogDate = shiftIsoDate(localDate, -LIFE_LOG_WINDOW_DAYS);
  const recent_life_logs = lifeLogEnvs.filter((env) => env.data.date >= minLifeLogDate && env.data.date <= localDate).sort((a, b) => {
    if (a.data.date !== b.data.date) {
      return a.data.date > b.data.date ? -1 : 1;
    }
    return b.timestamp_ms - a.timestamp_ms;
  }).slice(0, MAX_RECENT_LIFE_LOGS).map((env) => ({
    id: env.id,
    area: env.data.area,
    date: env.data.date,
    summary: truncate(env.data.summary, LIFE_LOG_SUMMARY_MAX_LEN),
    ...env.data.value !== void 0 ? { value: env.data.value } : {},
    ...env.data.unit !== void 0 ? { unit: env.data.unit } : {}
  }));
  const rawSnapshot = commsEnvs[0]?.data ?? null;
  const snapshotFreshness = checkCommsSnapshotFreshness(rawSnapshot, now);
  const comms_snapshot = snapshotFreshness.fresh ? rawSnapshot : null;
  const latest_handoff = handoffEnvs[0]?.data ?? null;
  const onboarding_state = onboarding?.state ?? "not_started";
  const activeWatchers = watcherEnvs.filter((env) => env.data.enabled === true);
  const active_watchers_count = activeWatchers.length;
  const stateByWatcherId = /* @__PURE__ */ new Map();
  for (const env of watcherStateEnvs) {
    stateByWatcherId.set(env.id, env.data);
  }
  const deferred_watcher_alerts = [];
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
        ...alert.suggested_action !== void 0 ? { suggested_action: alert.suggested_action } : {},
        ...alert.urgency !== void 0 ? { urgency: alert.urgency } : {}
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
  const bullets = [];
  const pushBullet = (text) => {
    if (bullets.length < MAX_BRIEFING_BULLETS) {
      bullets.push(truncate(text, 120));
    }
  };
  if (missedMorningRitual) {
    pushBullet(`Missed morning plan (${localDate}) \u2014 ready to catch up.`);
  }
  if (missed_rituals.includes("evening")) {
    pushBullet(`Missed evening check-in (${localDate}) \u2014 ready to wrap up.`);
  }
  if (missed_rituals.includes("weekly")) {
    pushBullet(`Missed weekly review (${localDate}) \u2014 ready to catch up.`);
  }
  if (onboarding_state !== "completed") {
    pushBullet(`Onboarding is ${onboarding_state.replace("_", " ")} \u2014 continue when ready.`);
  }
  if (pendingApprovals.length > 0) {
    pushBullet(
      `${pendingApprovals.length} pending approval${pendingApprovals.length === 1 ? "" : "s"} awaiting confirmation.`
    );
  }
  if (deferred_watcher_alerts.length > 0) {
    const titles = [...new Set(deferred_watcher_alerts.map((a) => a.watcher_title))];
    const count = deferred_watcher_alerts.length;
    const scopeLabel = titles.length === 1 ? truncate(titles[0], 30) : `${titles.length} watchers`;
    pushBullet(
      `${count} deferred watcher alert${count === 1 ? "" : "s"} (${scopeLabel}) \u2014 ask for details.`
    );
  }
  if (comms_snapshot) {
    const meetingCount = comms_snapshot.meetings?.length ?? 0;
    const inboxPart = comms_snapshot.inbox_summary ? `; ${truncate(comms_snapshot.inbox_summary, 60)}` : "";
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
    const tag = task.status === "waiting" ? task.waiting_on ? `waiting on ${task.waiting_on}` : "waiting" : task.priority ?? "open";
    pushBullet(`${truncate(task.title, 75)} (${tag})`);
  }
  return {
    assistant_name: profile?.assistant_name ?? "Perry",
    ...profile?.tone !== void 0 ? { tone: profile.tone } : {},
    ...profile?.language !== void 0 ? { language: profile.language } : {},
    ...user_profile !== void 0 ? { user_profile } : {},
    onboarding_state,
    ...onboarding_summary !== void 0 ? { onboarding_summary } : {},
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
    generated_at: now.toISOString()
  };
}

// src/core/watchers.ts
import { createHash, randomBytes as randomBytes3, randomUUID as randomUUID2 } from "node:crypto";
import { constants as fsConstants3 } from "node:fs";
import {
  lstat as lstat3,
  mkdir as mkdir3,
  open as open3,
  rename as rename3,
  unlink as unlink3
} from "node:fs/promises";
import path3 from "node:path";
import { pathToFileURL } from "node:url";

// src/proactive/notifier.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
var ONE_HOUR_MS = 60 * 60 * 1e3;
var MAX_TITLE_LENGTH = 120;
var MAX_BODY_LENGTH = 500;
var POWERSHELL_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "$title = [System.Security.SecurityElement]::Escape($env:PERRY_NOTIFY_TITLE)",
  "$body = [System.Security.SecurityElement]::Escape($env:PERRY_NOTIFY_BODY)",
  `$template = '<toast><visual><binding template="ToastGeneric"><text>' + $title + '</text><text>' + $body + '</text></binding></visual></toast>'`,
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml($template)",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Perry Agent').Show($toast)"
].join("; ");
function parseHhMmToMinutes(value, label) {
  if (typeof value !== "string" || !HH_MM_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: "${String(value)}" (expected HH:MM)`);
  }
  const [hourStr, minStr] = value.split(":");
  return Number(hourStr) * 60 + Number(minStr);
}
function sanitizeTitle(title) {
  const cleaned = title.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length <= MAX_TITLE_LENGTH ? cleaned : `${cleaned.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}\u2026`;
}
function sanitizeBody(body) {
  const cleaned = body.replace(/\r\n|\r/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, "").trim();
  return cleaned.length <= MAX_BODY_LENGTH ? cleaned : `${cleaned.slice(0, MAX_BODY_LENGTH - 1).trimEnd()}\u2026`;
}
var NOTIFY_TIMEOUT_MS = 1e4;
async function defaultOsTransport(title, body) {
  switch (process.platform) {
    case "darwin":
      await execFileAsync(
        "osascript",
        [
          "-e",
          "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
          "--",
          title,
          body
        ],
        { timeout: NOTIFY_TIMEOUT_MS }
      );
      return;
    case "linux":
      await execFileAsync("notify-send", ["--", title, body], {
        timeout: NOTIFY_TIMEOUT_MS
      });
      return;
    case "win32":
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_TOAST_SCRIPT],
        {
          timeout: NOTIFY_TIMEOUT_MS,
          env: {
            ...process.env,
            PERRY_NOTIFY_TITLE: title,
            PERRY_NOTIFY_BODY: body
          }
        }
      );
      return;
    default:
      throw new Error(`Unsupported notification platform: ${process.platform}`);
  }
}
function isWithinQuietHours(now, quietStart, quietEnd, timezone) {
  const startMin = parseHhMmToMinutes(quietStart, "quiet_hours_start");
  const endMin = parseHhMmToMinutes(quietEnd, "quiet_hours_end");
  if (startMin === endMin) {
    return false;
  }
  const { localTime } = getLocalDateAndTime(now, timezone);
  const currentMin = parseHhMmToMinutes(localTime, "localTime");
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}
async function sendOsNotification(title, body, opts) {
  const now = opts?.now ?? /* @__PURE__ */ new Date();
  const schedule = opts?.schedule;
  if (schedule) {
    if (isWithinQuietHours(
      now,
      schedule.quiet_hours_start,
      schedule.quiet_hours_end,
      schedule.timezone
    )) {
      return { sent: false, reason: "quiet_hours" };
    }
    const maxPerHour = schedule.max_notifications_per_hour;
    if (!Number.isFinite(maxPerHour) || maxPerHour <= 0) {
      return { sent: false, reason: "rate_limited" };
    }
    if (opts?.recentSentTimestampsMs && opts.recentSentTimestampsMs.length > 0) {
      const nowMs = now.getTime();
      let countInLastHour2 = 0;
      for (const ts of opts.recentSentTimestampsMs) {
        if (Number.isFinite(ts) && ts <= nowMs && nowMs - ts < ONE_HOUR_MS) {
          countInLastHour2 += 1;
        }
      }
      if (countInLastHour2 >= maxPerHour) {
        return { sent: false, reason: "rate_limited" };
      }
    }
  }
  const safeTitle = sanitizeTitle(title);
  const safeBody = sanitizeBody(body);
  const transport = opts?.transport ?? defaultOsTransport;
  await transport(safeTitle, safeBody);
  return { sent: true };
}

// src/core/watchers.ts
var WATCHER_DEFAULT_INTERVAL_MINUTES = 15;
var WATCHER_MIN_INTERVAL_MINUTES = 5;
var WATCHER_MAX_INTERVAL_MINUTES = 1440;
var WATCHER_HASH_LIMIT = 500;
var WATCHER_DEFERRED_ALERT_LIMIT = 50;
var WATCHER_DEFAULT_MAX_ACTIONS_PER_HOUR = 5;
var WATCHER_MIN_MAX_ACTIONS_PER_HOUR = 1;
var WATCHER_MAX_MAX_ACTIONS_PER_HOUR = 20;
var WATCHER_MAX_ERROR_LENGTH = 300;
var HOUR_MS = 60 * 60 * 1e3;
var DAY_MS2 = 24 * HOUR_MS;
var MIN_PLATFORM_INTERVAL_MINUTES = 15;
var MAX_NOTIFIED_COUNT_PER_CHECK = 100;
var UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var HH_MM_REGEX2 = /^([01]\d|2[0-3]):[0-5]\d$/;
var SAFE_TIMEZONE_REGEX = /^[A-Za-z0-9_+\-/]+$/;
var SAFE_TOOL_NAME_RE2 = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
var SHA256_HEX_RE = /^[0-9a-f]{64}$/;
var SECRET_TOKEN_RE = /perry_v1_[A-Za-z0-9_-]+/g;
var VALID_SOURCE_KINDS = /* @__PURE__ */ new Set([
  "calendar",
  "email",
  "web",
  "github",
  "tasks",
  "custom"
]);
var VALID_TRIGGER_MODES = /* @__PURE__ */ new Set([
  "auto",
  "event",
  "schedule"
]);
var VALID_URGENCIES = /* @__PURE__ */ new Set(["normal", "urgent"]);
var VALID_ACTION_MODES = /* @__PURE__ */ new Set([
  "notify_only",
  "auto_act"
]);
var VALID_STATUSES = /* @__PURE__ */ new Set([
  "ok_silent",
  "notified",
  "auto_acted",
  "deferred_quiet",
  "rate_limited",
  "error"
]);
var VALID_CATEGORIES2 = new Set(TRUST_CATEGORIES);
var VALID_PLATFORMS = /* @__PURE__ */ new Set([
  "antigravity",
  "claude",
  "codex"
]);
function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function compareDetectedAt(a, b) {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (aFinite !== bFinite) return aFinite ? 1 : -1;
  if (aFinite && aMs !== bMs) return aMs - bMs;
  return compareLex(a, b);
}
function assertEnum(value, allowed, label) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new Error(
      `Invalid ${label}: "${String(value)}". Expected one of: ${[...allowed].join(", ")}`
    );
  }
  return value;
}
function assertUuid(value, label = "watcher id") {
  if (typeof value !== "string" || !UUID_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: must be a valid UUID`);
  }
  return value;
}
function assertNonEmpty(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}
function parseHhMmToMinutes2(value, label) {
  if (typeof value !== "string" || !HH_MM_REGEX2.test(value)) {
    throw new Error(`Invalid ${label}: expected HH:MM (24-hour)`);
  }
  const [hourStr, minStr] = value.split(":");
  return Number(hourStr) * 60 + Number(minStr);
}
function validateActiveHours(hours) {
  if (typeof hours !== "object" || hours === null || Array.isArray(hours)) {
    throw new Error("Invalid active_hours: expected { start, end }");
  }
  parseHhMmToMinutes2(hours.start, "active_hours.start");
  parseHhMmToMinutes2(hours.end, "active_hours.end");
  return { start: hours.start, end: hours.end };
}
function isWithinActiveHours(now, activeHours, timezone) {
  const startMin = parseHhMmToMinutes2(activeHours.start, "active_hours.start");
  const endMin = parseHhMmToMinutes2(activeHours.end, "active_hours.end");
  if (startMin === endMin) return true;
  const { localTime } = getLocalDateAndTime(now, timezone);
  const currentMin = parseHhMmToMinutes2(localTime, "localTime");
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}
function parseExactToolList(raw) {
  if (raw === void 0) return void 0;
  if (!Array.isArray(raw)) {
    throw new Error("Invalid allowed_tools: expected array of exact tool names");
  }
  if (raw.length === 0) {
    throw new Error(
      "allowed_tools cannot be empty; provide a narrow non-empty list of exact tool names or omit allowed_tools"
    );
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("Invalid allowed_tools entry: expected string");
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed !== item || trimmed.includes("*") || trimmed.includes("?") || !SAFE_TOOL_NAME_RE2.test(trimmed)) {
      throw new Error(
        `Invalid or wildcard tool name in allowed_tools: "${item}"`
      );
    }
    if (isPerryToolName(trimmed)) {
      throw new Error(
        `Perry control tool is forbidden in auto_action.allowed_tools: "${trimmed}"`
      );
    }
    if (hasPaymentToolPattern(trimmed)) {
      throw new Error(
        `Payment tool is forbidden in auto_action.allowed_tools: "${trimmed}"`
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}
function sameStringSet(a, b) {
  const setA = new Set(a ?? []);
  const setB = new Set(b ?? []);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}
function assertBoundedInt(value, min, max, label) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${label}: expected integer ${min}..${max}`);
  }
  return value;
}
function sanitizeLastError(raw) {
  const cleaned = raw.replace(SECRET_TOKEN_RE, "[REDACTED]").trim().slice(0, WATCHER_MAX_ERROR_LENGTH);
  return cleaned.length > 0 ? cleaned : void 0;
}
function hashWatcherItemKey(sourceKind, itemKey) {
  assertEnum(sourceKind, VALID_SOURCE_KINDS, "source_kind");
  const normalized = assertNonEmpty(itemKey, "item_key");
  return createHash("sha256").update(`${sourceKind}|${normalized}`, "utf8").digest("hex");
}
function defaultState(watcherId) {
  return {
    watcher_id: watcherId,
    last_status: "ok_silent",
    seen_hashes: [],
    acked_deferred_hashes: [],
    deferred_alerts: [],
    recent_action_timestamps_ms: [],
    recent_notification_timestamps_ms: []
  };
}
function normalizeState(watcherId, raw) {
  if (!raw) return defaultState(watcherId);
  return {
    watcher_id: watcherId,
    ...raw.last_checked_at !== void 0 ? { last_checked_at: raw.last_checked_at } : {},
    last_status: raw.last_status ?? "ok_silent",
    seen_hashes: Array.isArray(raw.seen_hashes) ? [...raw.seen_hashes] : [],
    acked_deferred_hashes: Array.isArray(raw.acked_deferred_hashes) ? [...raw.acked_deferred_hashes] : [],
    deferred_alerts: Array.isArray(raw.deferred_alerts) ? raw.deferred_alerts.map((a) => ({ ...a })) : [],
    recent_action_timestamps_ms: Array.isArray(raw.recent_action_timestamps_ms) ? [...raw.recent_action_timestamps_ms] : [],
    recent_notification_timestamps_ms: Array.isArray(
      raw.recent_notification_timestamps_ms
    ) ? [...raw.recent_notification_timestamps_ms] : [],
    ...raw.last_error !== void 0 ? { last_error: raw.last_error } : {}
  };
}
function appendUniqueHashes(existing, additions, limit) {
  const seen = new Set(existing);
  const out = [...existing];
  let addedCount = 0;
  for (const hash of additions) {
    if (!seen.has(hash)) {
      seen.add(hash);
      out.push(hash);
      addedCount += 1;
    }
  }
  return {
    hashes: out.length > limit ? out.slice(-limit) : out,
    addedCount
  };
}
function pruneTimestamps24h(timestamps, refMs) {
  const unique = /* @__PURE__ */ new Set();
  let maxMs = refMs;
  for (const ts of timestamps) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > maxMs) {
      maxMs = ts;
    }
  }
  for (const ts of timestamps) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0 && ts <= maxMs && maxMs - ts <= DAY_MS2) {
      unique.add(ts);
    }
  }
  return [...unique].sort((a, b) => a - b);
}
function pushUniqueTimestamp(timestamps, candidateMs) {
  const existing = new Set(timestamps);
  let ts = candidateMs;
  while (existing.has(ts) && ts > 0) {
    ts -= 1;
  }
  timestamps.push(ts);
  return ts;
}
function countInLastHour(timestamps, nowMs) {
  const unique = /* @__PURE__ */ new Set();
  for (const ts of timestamps) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0 && ts <= nowMs && nowMs - ts < HOUR_MS) {
      unique.add(ts);
    }
  }
  return unique.size;
}
function isNativeEventCovered(platform, sourceKind) {
  if (platform === "codex") {
    return sourceKind === "email" || sourceKind === "github";
  }
  if (platform === "claude") {
    return sourceKind === "github";
  }
  return false;
}
function parseDateArg(value, label) {
  if (value === void 0) return /* @__PURE__ */ new Date();
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new Error(`Invalid ${label}: invalid Date`);
    }
    return value;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${label}: expected ISO timestamp`);
  }
  return new Date(ms);
}
function buildCronForInterval(intervalMinutes) {
  if (intervalMinutes >= 1440) {
    return "0 9 * * *";
  }
  if (intervalMinutes >= 60 && intervalMinutes % 60 === 0) {
    const hours = Math.max(1, Math.min(23, Math.floor(intervalMinutes / 60)));
    return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
  }
  if (intervalMinutes < 60) {
    return `*/${intervalMinutes} * * * *`;
  }
  return "0 * * * *";
}
function assertValidTimezone(timezone) {
  if (typeof timezone !== "string" || timezone.length === 0 || !SAFE_TIMEZONE_REGEX.test(timezone)) {
    throw new Error(`Invalid timezone: "${String(timezone)}"`);
  }
  new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  return timezone;
}
function buildWatchersPrompt(platform, timezone, schedule, watcherId) {
  const scopeArg = watcherId ? ` (watcher_id: ${watcherId})` : "";
  const accessClause = platform === "antigravity" ? "using the perry-agent MCP server and narrow Antigravity access_grants" : "using isolated --watcher-mode MCP access (perry mcp --watcher-mode)";
  return [
    `Run the Perry watchers sweep on ${platform}${scopeArg} ${accessClause}.`,
    `Call perry_watchers (action: "due", platform: "${platform}") first, respecting quiet hours (${schedule.quiet_hours_start}-${schedule.quiet_hours_end} ${timezone}) for notifications.`,
    'Follow Silence-on-Git: when nothing is new, do not notify and do not write changes; call record_check with status "ok_silent".',
    "For approved auto_act watchers, always call can_auto_act first (allowed even during quiet hours), execute only within target_scope, defer reports to deferred_alerts during quiet hours, and log every executed action via record_check.executed_actions[]."
  ].join(" ");
}
function generateAntigravityWatchersSidecar(watchers, schedule, timezone, workspaceDir, opts) {
  const tz = assertValidTimezone(timezone);
  parseHhMmToMinutes2(schedule.quiet_hours_start, "quiet_hours_start");
  parseHhMmToMinutes2(schedule.quiet_hours_end, "quiet_hours_end");
  const activeWatchers = watchers.filter((w) => w.watcher.enabled);
  const intervalSource = activeWatchers.length > 0 ? activeWatchers : watchers;
  const recommendedInterval = intervalSource.length > 0 ? Math.max(
    MIN_PLATFORM_INTERVAL_MINUTES,
    Math.min(...intervalSource.map((w) => w.watcher.interval_minutes))
  ) : MIN_PLATFORM_INTERVAL_MINUTES;
  const cronExpr = buildCronForInterval(recommendedInterval);
  const resolvedWs = workspaceDir && workspaceDir.trim().length > 0 ? path3.resolve(workspaceDir) : void 0;
  const bin = opts?.perryBin !== void 0 && opts.perryBin.trim().length > 0 ? opts.perryBin.trim() : resolvedWs ? path3.join(resolvedWs, ".perry", "bin", "perry.mjs") : "perry";
  if (/[\x00-\x1f\x7f]/.test(bin) || bin.startsWith("-")) {
    throw new Error("Invalid perryBin: must not contain control characters or start with '-'");
  }
  const isJsBin = /\.(mjs|cjs|js)$/i.test(bin);
  const gateArgs = [
    `CRON_TZ=${tz} ${cronExpr}`,
    ...isJsBin ? [process.execPath, bin] : [bin],
    "watchers",
    "gate",
    "--platform",
    "antigravity",
    ...resolvedWs ? ["--workspace", resolvedWs] : [],
    ...opts?.watcherId ? ["--id", opts.watcherId] : [],
    "--run-agentapi"
  ];
  const grantSet = /* @__PURE__ */ new Set();
  for (const tool of buildHeadlessAllowlist(schedule.approved_background_connectors)) {
    if (isPerryToolName(tool)) continue;
    const formatted = formatAntigravityAccessGrant(tool);
    if (formatted !== null) {
      grantSet.add(formatted);
    }
  }
  const perryWatchersGrant = formatAntigravityAccessGrant("perry_watchers");
  if (perryWatchersGrant !== null) {
    grantSet.add(perryWatchersGrant);
  }
  for (const item of activeWatchers) {
    if (item.watcher.action_mode === "auto_act" && item.watcher.auto_action && item.watcher.auto_action.category !== "payments") {
      for (const tool of item.watcher.auto_action.allowed_tools ?? []) {
        if (tool.length > 0 && !tool.includes("*") && !tool.includes("?") && !isPerryToolName(tool) && !hasPaymentToolPattern(tool) && SAFE_TOOL_NAME_RE2.test(tool)) {
          const formatted = formatAntigravityAccessGrant(tool);
          if (formatted !== null) {
            grantSet.add(formatted);
          }
        }
      }
    }
  }
  const agentPermissions = {
    ...resolvedWs ? { workspace_uris: [pathToFileURL(resolvedWs).href] } : {},
    access_grants: [...grantSet]
  };
  return {
    builtin: "schedule",
    display_name: "Perry Watchers",
    description: "Deterministic zero-LLM watcher pre-gate that wakes Antigravity only when a watcher is due or deferred alerts are ready.",
    restart_policy: "always",
    args: gateArgs,
    agent_permissions: agentPermissions
  };
}
function sanitizeAutoActionFields(input, existing) {
  const categoryRaw = input?.category ?? existing?.category;
  if (typeof categoryRaw !== "string" || !VALID_CATEGORIES2.has(categoryRaw)) {
    throw new Error(
      `Invalid auto_action.category: "${String(categoryRaw)}"`
    );
  }
  if (categoryRaw === "payments") {
    throw new Error('auto_act is permanently forbidden for category "payments"');
  }
  const instruction = assertNonEmpty(
    input?.instruction ?? existing?.instruction,
    "auto_action.instruction"
  );
  const target_scope = assertNonEmpty(
    input?.target_scope ?? existing?.target_scope,
    "auto_action.target_scope"
  );
  const allowedTools = input !== void 0 && Object.hasOwn(input, "allowed_tools") ? parseExactToolList(input.allowed_tools) : existing?.allowed_tools !== void 0 ? parseExactToolList(existing.allowed_tools) : void 0;
  const max_actions_per_hour = assertBoundedInt(
    input?.max_actions_per_hour ?? existing?.max_actions_per_hour ?? WATCHER_DEFAULT_MAX_ACTIONS_PER_HOUR,
    WATCHER_MIN_MAX_ACTIONS_PER_HOUR,
    WATCHER_MAX_MAX_ACTIONS_PER_HOUR,
    "auto_action.max_actions_per_hour"
  );
  const notifyRaw = input?.notify_on_action ?? existing?.notify_on_action ?? true;
  if (typeof notifyRaw !== "boolean") {
    throw new Error("Invalid auto_action.notify_on_action: expected boolean");
  }
  return {
    category: categoryRaw,
    instruction,
    target_scope,
    ...allowedTools && allowedTools.length > 0 ? { allowed_tools: allowedTools } : {},
    max_actions_per_hour,
    notify_on_action: notifyRaw
  };
}
function collectDeferredAlerts(watchers, inQuietHours) {
  const alerts = [];
  for (const entry of watchers) {
    if (!entry.watcher.enabled) continue;
    const acked = new Set(entry.state.acked_deferred_hashes);
    for (const alert of entry.state.deferred_alerts) {
      if (acked.has(alert.item_hash)) continue;
      const effectiveUrgency = alert.urgency ?? entry.watcher.urgency;
      if (inQuietHours && effectiveUrgency !== "urgent") continue;
      alerts.push({
        watcher_id: entry.id,
        watcher_title: entry.watcher.title,
        item_hash: alert.item_hash,
        title: alert.title,
        summary: alert.summary,
        detected_at: alert.detected_at,
        ...alert.suggested_action !== void 0 ? { suggested_action: alert.suggested_action } : {},
        ...alert.urgency !== void 0 ? { urgency: alert.urgency } : {}
      });
    }
  }
  alerts.sort((a, b) => {
    const cmp = compareDetectedAt(a.detected_at, b.detected_at);
    if (cmp !== 0) return cmp;
    return compareLex(a.item_hash, b.item_hash);
  });
  return alerts;
}
function isErrno2(err, code) {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}
async function assertSafeRuntimeDir(dirPath) {
  const dirStat = await lstat3(dirPath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Watcher check-clock directory is not a real directory: ${dirPath}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error(`Watcher check-clock directory is not owned by current user: ${dirPath}`);
    }
    if ((dirStat.mode & 63) !== 0) {
      throw new Error(`Watcher check-clock directory must not be accessible to group/others: ${dirPath}`);
    }
  }
}
async function readCheckClockMap(filePath) {
  const out = /* @__PURE__ */ new Map();
  let st;
  try {
    await assertSafeRuntimeDir(path3.dirname(filePath));
    st = await lstat3(filePath);
  } catch {
    return out;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return out;
  }
  const openFlags = fsConstants3.O_RDONLY | (fsConstants3.O_NOFOLLOW ?? 0);
  let fh;
  let raw;
  try {
    fh = await open3(filePath, openFlags);
    const fstat = await fh.stat();
    if (!fstat.isFile() || fstat.dev !== st.dev || fstat.ino !== st.ino) {
      return out;
    }
    raw = (await fh.readFile()).toString("utf8");
  } catch {
    return out;
  } finally {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return out;
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (UUID_REGEX.test(key) && typeof value === "number" && Number.isFinite(value) && value >= 0) {
      out.set(key, value);
    }
  }
  return out;
}
async function writeCheckClockMap(filePath, clock) {
  const dir = path3.dirname(filePath);
  let tmpPath;
  let fh;
  try {
    await mkdir3(dir, { recursive: true, mode: 448 });
    await assertSafeRuntimeDir(dir);
    try {
      const existing = await lstat3(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        return;
      }
    } catch (err) {
      if (!isErrno2(err, "ENOENT")) return;
    }
    tmpPath = path3.join(
      dir,
      `${path3.basename(filePath)}.tmp.${process.pid}.${randomBytes3(4).toString("hex")}`
    );
    fh = await open3(tmpPath, "wx", 384);
    await fh.writeFile(JSON.stringify(Object.fromEntries(clock)), "utf8");
    await fh.sync();
    await fh.close();
    fh = void 0;
    await rename3(tmpPath, filePath);
    tmpPath = void 0;
  } catch {
  } finally {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
    if (tmpPath) {
      await unlink3(tmpPath).catch(() => {
      });
    }
  }
}
var WatcherManager = class {
  store;
  trust;
  grantsDir;
  checkClockPath;
  workspaceDir;
  constructor(store, trust, opts) {
    this.store = store;
    this.trust = trust;
    this.grantsDir = opts?.grantsDir;
    this.checkClockPath = opts?.checkClockPath;
    this.workspaceDir = opts?.workspaceDir;
  }
  async resolveCheckClockPath() {
    if (this.checkClockPath !== void 0) {
      return this.checkClockPath;
    }
    const manifest = await this.store.ensureInitialized();
    const digest = createHash("sha256").update(manifest.vault_id, "utf8").digest("hex").slice(0, 16);
    return path3.join(
      path3.dirname(resolveWatcherGrantsDir()),
      `watcher-checks-${digest}.json`
    );
  }
  async loadLocalCheckClock() {
    try {
      const clockPath = await this.resolveCheckClockPath();
      return await readCheckClockMap(clockPath);
    } catch {
      return /* @__PURE__ */ new Map();
    }
  }
  async setLocalCheckTime(id, checkedAtMs) {
    if (!UUID_REGEX.test(id) || !Number.isFinite(checkedAtMs) || checkedAtMs < 0) {
      return;
    }
    try {
      const clockPath = await this.resolveCheckClockPath();
      const clock = await readCheckClockMap(clockPath);
      clock.set(id, checkedAtMs);
      await writeCheckClockMap(clockPath, clock);
    } catch {
    }
  }
  async clearLocalCheckTime(id) {
    if (!UUID_REGEX.test(id)) return;
    try {
      const clockPath = await this.resolveCheckClockPath();
      const clock = await readCheckClockMap(clockPath);
      if (!clock.delete(id)) return;
      await writeCheckClockMap(clockPath, clock);
    } catch {
    }
  }
  async readScheduleAndTimezone() {
    const [scheduleDefault, profileDefault] = await Promise.all([
      this.store.get("schedule", "default"),
      this.store.get("profile", "default")
    ]);
    const storedSchedule = scheduleDefault?.data ?? (await this.store.list("schedule"))[0]?.data;
    const storedProfileTz = profileDefault?.data.timezone ?? (await this.store.list("profile"))[0]?.data.timezone;
    const schedule = {
      ...DEFAULT_SCHEDULE_CONFIG,
      ...storedSchedule ?? {},
      enabled_rituals: [
        ...storedSchedule?.enabled_rituals ?? DEFAULT_SCHEDULE_CONFIG.enabled_rituals
      ],
      approved_background_connectors: [
        ...storedSchedule?.approved_background_connectors ?? DEFAULT_SCHEDULE_CONFIG.approved_background_connectors ?? []
      ]
    };
    const effectiveTz = storedProfileTz?.trim() || schedule.timezone;
    const { timeZone } = getLocalDateAndTime(/* @__PURE__ */ new Date(), effectiveTz);
    return { schedule: { ...schedule, timezone: timeZone }, timezone: timeZone };
  }
  async list(opts) {
    if (opts?.source_kind !== void 0) {
      assertEnum(opts.source_kind, VALID_SOURCE_KINDS, "source_kind");
    }
    const [watcherEnvs, stateEnvs] = await Promise.all([
      this.store.list("watcher"),
      this.store.list("watcher_state")
    ]);
    const stateById = /* @__PURE__ */ new Map();
    for (const env of stateEnvs) {
      stateById.set(env.id, env.data);
    }
    const results = [];
    for (const env of watcherEnvs) {
      if (opts?.enabled_only && !env.data.enabled) continue;
      if (opts?.source_kind && env.data.source_kind !== opts.source_kind) continue;
      results.push({
        id: env.id,
        watcher: env.data,
        state: normalizeState(env.id, stateById.get(env.id))
      });
    }
    return results;
  }
  async get(id) {
    assertUuid(id);
    const [watcherEnv, stateEnv] = await Promise.all([
      this.store.get("watcher", id),
      this.store.get("watcher_state", id)
    ]);
    if (!watcherEnv) {
      throw new Error(`Watcher not found: ${id}`);
    }
    return {
      id,
      watcher: watcherEnv.data,
      state: normalizeState(id, stateEnv?.data)
    };
  }
  async upsert(input, opts) {
    const id = input.id !== void 0 ? assertUuid(input.id) : randomUUID2();
    const now = opts?.now ?? /* @__PURE__ */ new Date();
    const nowIso = now.toISOString();
    const [existingWatcherEnv, existingStateEnv] = await Promise.all([
      input.id !== void 0 ? this.store.get("watcher", id) : Promise.resolve(null),
      input.id !== void 0 ? this.store.get("watcher_state", id) : Promise.resolve(null)
    ]);
    const existing = existingWatcherEnv?.data;
    const title = assertNonEmpty(input.title, "title");
    const sourceKind = assertEnum(
      input.source_kind,
      VALID_SOURCE_KINDS,
      "source_kind"
    );
    const condition = assertNonEmpty(input.condition, "condition");
    const triggerMode = input.trigger_mode !== void 0 ? assertEnum(input.trigger_mode, VALID_TRIGGER_MODES, "trigger_mode") : existing?.trigger_mode ?? "auto";
    const intervalMinutes = assertBoundedInt(
      input.interval_minutes ?? existing?.interval_minutes ?? WATCHER_DEFAULT_INTERVAL_MINUTES,
      WATCHER_MIN_INTERVAL_MINUTES,
      WATCHER_MAX_INTERVAL_MINUTES,
      "interval_minutes"
    );
    const activeHours = input.active_hours !== void 0 ? validateActiveHours(input.active_hours) : existing?.active_hours;
    const urgency = input.urgency !== void 0 ? assertEnum(input.urgency, VALID_URGENCIES, "urgency") : existing?.urgency ?? "normal";
    const enabled = input.enabled ?? existing?.enabled ?? true;
    if (typeof enabled !== "boolean") {
      throw new Error("Invalid enabled: expected boolean");
    }
    const suggestedAction = input.suggested_action !== void 0 ? input.suggested_action.trim() || void 0 : existing?.suggested_action;
    const actionMode = input.action_mode !== void 0 ? assertEnum(input.action_mode, VALID_ACTION_MODES, "action_mode") : existing?.action_mode ?? "notify_only";
    let autoAction;
    if (actionMode === "notify_only") {
      if (input.auto_action !== void 0) {
        throw new Error(
          'auto_action is only allowed when action_mode is "auto_act"'
        );
      }
      autoAction = void 0;
    } else {
      if (opts?.allowAutoAct === false && input.action_mode === "auto_act") {
        throw new Error(
          "Enabling auto_act via non-interactive CLI is forbidden; use interactive MCP chat (confirmed_auto_act: true) or 'perry watchers set-mode <id> auto_act --interactive'"
        );
      }
      const nextAuto = sanitizeAutoActionFields(
        input.auto_action,
        existing?.auto_action
      );
      const prevAuto = existing?.auto_action;
      const requiresFreshConfirmation = !existing || existing.action_mode !== "auto_act" || !prevAuto || existing.source_kind !== sourceKind || existing.condition !== condition || prevAuto.category !== nextAuto.category || prevAuto.instruction !== nextAuto.instruction || prevAuto.target_scope !== nextAuto.target_scope || !sameStringSet(prevAuto.allowed_tools, nextAuto.allowed_tools) || nextAuto.max_actions_per_hour > prevAuto.max_actions_per_hour;
      if (requiresFreshConfirmation) {
        if (opts?.allowAutoAct === false) {
          throw new Error(
            "Enabling or widening auto_act requires interactive confirmation (MCP confirmed_auto_act: true or CLI 'perry watchers set-mode <id> auto_act --interactive')"
          );
        }
        if (input.confirmed_auto_act !== true) {
          throw new Error(
            "Enabling or modifying auto_act scope requires confirmed_auto_act: true after user confirmation"
          );
        }
        autoAction = {
          ...nextAuto,
          approved_at: nowIso,
          approved_via: opts?.approvedVia ?? "interactive_chat"
        };
      } else {
        autoAction = {
          ...nextAuto,
          approved_at: prevAuto.approved_at,
          approved_via: prevAuto.approved_via
        };
      }
    }
    const watcher = {
      title,
      enabled,
      source_kind: sourceKind,
      condition,
      trigger_mode: triggerMode,
      interval_minutes: intervalMinutes,
      ...activeHours !== void 0 ? { active_hours: activeHours } : {},
      urgency,
      action_mode: actionMode,
      ...suggestedAction !== void 0 ? { suggested_action: suggestedAction } : {},
      ...autoAction !== void 0 ? { auto_action: autoAction } : {},
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso
    };
    let seedHashes = [];
    if (input.seed_seen_keys !== void 0) {
      if (!Array.isArray(input.seed_seen_keys)) {
        throw new Error("Invalid seed_seen_keys: expected array");
      }
      seedHashes = input.seed_seen_keys.map(
        (key) => hashWatcherItemKey(sourceKind, key)
      );
    }
    await this.store.put("watcher", id, watcher, { mergeFields: false });
    const currentState = normalizeState(id, existingStateEnv?.data);
    let nextState = currentState;
    let shouldWriteState = !existingStateEnv;
    if (seedHashes.length > 0) {
      const merged = appendUniqueHashes(
        currentState.seen_hashes,
        seedHashes,
        WATCHER_HASH_LIMIT
      );
      if (merged.addedCount > 0) {
        nextState = {
          ...currentState,
          seen_hashes: merged.hashes
        };
        shouldWriteState = true;
      }
    }
    if (shouldWriteState) {
      await this.store.put("watcher_state", id, nextState, {
        mergeFields: true
      });
    }
    if (existing !== void 0 && (existing.enabled === false && enabled === true || existing.interval_minutes !== intervalMinutes)) {
      await this.clearLocalCheckTime(id);
    }
    return { id, watcher, state: nextState };
  }
  async setMode(input, opts) {
    const { watcher: existing, id } = await this.get(input.id);
    const mode = assertEnum(
      input.action_mode,
      VALID_ACTION_MODES,
      "action_mode"
    );
    const nowIso = (opts?.now ?? /* @__PURE__ */ new Date()).toISOString();
    let nextWatcher;
    if (mode === "notify_only") {
      const { auto_action: _dropped, ...rest } = existing;
      nextWatcher = {
        ...rest,
        action_mode: "notify_only",
        updated_at: nowIso
      };
    } else {
      if (opts?.allowAutoAct === false) {
        throw new Error(
          "Enabling auto_act via non-interactive CLI is forbidden; use interactive MCP chat (confirmed_auto_act: true) or 'perry watchers set-mode <id> auto_act --interactive'"
        );
      }
      if (input.confirmed_auto_act !== true) {
        throw new Error(
          "Enabling auto_act requires confirmed_auto_act: true after user confirmation"
        );
      }
      const nextAuto = sanitizeAutoActionFields(
        input.auto_action,
        existing.auto_action
      );
      nextWatcher = {
        ...existing,
        action_mode: "auto_act",
        auto_action: {
          ...nextAuto,
          approved_at: nowIso,
          approved_via: opts?.approvedVia ?? "interactive_chat"
        },
        updated_at: nowIso
      };
    }
    await this.store.put("watcher", id, nextWatcher, { mergeFields: false });
    return { id, watcher: nextWatcher };
  }
  async pause(id, now = /* @__PURE__ */ new Date()) {
    const { watcher } = await this.get(id);
    const next = {
      ...watcher,
      enabled: false,
      updated_at: now.toISOString()
    };
    await this.store.put("watcher", id, next, { mergeFields: false });
    return next;
  }
  async resume(id, now = /* @__PURE__ */ new Date()) {
    const { watcher } = await this.get(id);
    const next = {
      ...watcher,
      enabled: true,
      updated_at: now.toISOString()
    };
    await this.store.put("watcher", id, next, { mergeFields: false });
    await this.clearLocalCheckTime(id);
    return next;
  }
  async delete(id) {
    assertUuid(id);
    const existing = await this.store.get("watcher", id);
    if (!existing) {
      throw new Error(`Watcher not found: ${id}`);
    }
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    await this.store.put(
      "watcher",
      id,
      {
        title: "",
        enabled: false,
        source_kind: existing.data.source_kind,
        condition: "",
        trigger_mode: "auto",
        interval_minutes: WATCHER_DEFAULT_INTERVAL_MINUTES,
        urgency: "normal",
        action_mode: "notify_only",
        created_at: nowIso,
        updated_at: nowIso
      },
      { tombstone: true, mergeFields: false }
    );
    await this.store.put("watcher_state", id, defaultState(id), {
      tombstone: true,
      mergeFields: false
    });
    await this.clearLocalCheckTime(id);
    return { deleted: true, id };
  }
  async due(opts) {
    if (opts?.platform !== void 0) {
      assertEnum(opts.platform, VALID_PLATFORMS, "platform");
    }
    if (opts?.source_kind !== void 0) {
      assertEnum(opts.source_kind, VALID_SOURCE_KINDS, "source_kind");
    }
    if (opts?.watcher_id !== void 0) {
      assertUuid(opts.watcher_id);
    }
    const now = parseDateArg(opts?.now, "now");
    const nowMs = now.getTime();
    const { schedule, timezone } = await this.readScheduleAndTimezone();
    const { localDate } = getLocalDateAndTime(now, timezone);
    const inQuietHours = isWithinQuietHours(
      now,
      schedule.quiet_hours_start,
      schedule.quiet_hours_end,
      timezone
    );
    const [enabled, localClock] = await Promise.all([
      this.list({
        enabled_only: true,
        source_kind: opts?.source_kind
      }),
      this.loadLocalCheckClock()
    ]);
    const due = [];
    for (const item of enabled) {
      if (opts?.watcher_id && item.id !== opts.watcher_id) continue;
      const { watcher, state } = item;
      const coveredByEvent = isNativeEventCovered(
        opts?.platform,
        watcher.source_kind
      );
      if (opts?.event_only) {
        const isEventWatcher = watcher.trigger_mode === "event" || watcher.trigger_mode === "auto" && coveredByEvent;
        if (!isEventWatcher) continue;
      } else if (!opts?.include_event_covered && opts?.platform && watcher.trigger_mode === "auto" && coveredByEvent) {
        continue;
      }
      if (watcher.action_mode === "notify_only" && watcher.active_hours && !isWithinActiveHours(now, watcher.active_hours, timezone)) {
        continue;
      }
      const vaultLastCheckedMs = state.last_checked_at ? Date.parse(state.last_checked_at) : NaN;
      const localLastCheckedMs = localClock.get(item.id);
      const validVaultMs = Number.isFinite(vaultLastCheckedMs) ? vaultLastCheckedMs : -Infinity;
      const validLocalMs = localLastCheckedMs !== void 0 && Number.isFinite(localLastCheckedMs) && localLastCheckedMs <= nowMs ? localLastCheckedMs : -Infinity;
      const effectiveLastCheckedMs = Math.max(validVaultMs, validLocalMs);
      if (Number.isFinite(effectiveLastCheckedMs) && nowMs >= effectiveLastCheckedMs && nowMs - effectiveLastCheckedMs < watcher.interval_minutes * 6e4) {
        continue;
      }
      due.push(item);
    }
    const deferred_ready = collectDeferredAlerts(enabled, inQuietHours);
    return {
      due,
      deferred_ready,
      in_quiet_hours: inQuietHours,
      local_date: localDate
    };
  }
  async listDeferredReady(now = /* @__PURE__ */ new Date()) {
    const { schedule, timezone } = await this.readScheduleAndTimezone();
    const inQuietHours = isWithinQuietHours(
      now,
      schedule.quiet_hours_start,
      schedule.quiet_hours_end,
      timezone
    );
    const enabled = await this.list({ enabled_only: true });
    return {
      alerts: collectDeferredAlerts(enabled, inQuietHours),
      in_quiet_hours: inQuietHours,
      timezone
    };
  }
  async canAutoAct(id, now = /* @__PURE__ */ new Date()) {
    const { watcher, state } = await this.get(id);
    if (!watcher.enabled) {
      return {
        allowed: false,
        reason: "watcher_paused",
        remaining_this_hour: 0
      };
    }
    if (watcher.action_mode !== "auto_act" || !watcher.auto_action) {
      return {
        allowed: false,
        reason: "notify_only",
        remaining_this_hour: 0
      };
    }
    const { category, max_actions_per_hour, target_scope, instruction, allowed_tools } = watcher.auto_action;
    if (category === "payments") {
      return {
        allowed: false,
        reason: "payments_forbidden",
        remaining_this_hour: 0
      };
    }
    const trustCheck = await this.trust.check(category);
    if (trustCheck.mode === "deny") {
      return {
        allowed: false,
        reason: "trust_denied",
        remaining_this_hour: 0,
        category
      };
    }
    const nowMs = now.getTime();
    const usedThisHour = countInLastHour(state.recent_action_timestamps_ms, nowMs);
    const activeGrants = await countActiveWatcherGrants(id, nowMs, this.grantsDir);
    const remaining = Math.max(0, max_actions_per_hour - usedThisHour - activeGrants);
    if (usedThisHour + activeGrants >= max_actions_per_hour) {
      return {
        allowed: false,
        reason: "rate_limited",
        remaining_this_hour: 0,
        category
      };
    }
    const grant = await issueWatcherGrant({
      watcherId: id,
      category,
      allowedTools: allowed_tools,
      nowMs,
      grantsDir: this.grantsDir
    });
    return {
      allowed: true,
      remaining_this_hour: remaining,
      category,
      target_scope,
      instruction,
      grant_expires_at: new Date(grant.expires_at_ms).toISOString()
    };
  }
  async recordCheck(input) {
    const { watcher, state } = await this.get(input.id);
    const status = assertEnum(input.status, VALID_STATUSES, "watcher status");
    const checkedDate = parseDateArg(input.checked_at, "checked_at");
    const checkedAtIso = checkedDate.toISOString();
    const checkedAtMs = checkedDate.getTime();
    const priorSeenSet = new Set(state.seen_hashes);
    const ackedSet = new Set(state.acked_deferred_hashes);
    const newSeenHashes = [];
    if (input.new_seen_keys !== void 0) {
      if (!Array.isArray(input.new_seen_keys)) {
        throw new Error("Invalid new_seen_keys: expected array");
      }
      for (const key of input.new_seen_keys) {
        newSeenHashes.push(hashWatcherItemKey(watcher.source_kind, key));
      }
    }
    const mergedSeen = appendUniqueHashes(
      state.seen_hashes,
      newSeenHashes,
      WATCHER_HASH_LIMIT
    );
    const alertMap = /* @__PURE__ */ new Map();
    for (const existingAlert of state.deferred_alerts) {
      if (!ackedSet.has(existingAlert.item_hash)) {
        alertMap.set(existingAlert.item_hash, existingAlert);
      }
    }
    if (input.deferred_alerts !== void 0) {
      if (!Array.isArray(input.deferred_alerts)) {
        throw new Error("Invalid deferred_alerts: expected array");
      }
      for (const rawAlert of input.deferred_alerts) {
        const itemHash = hashWatcherItemKey(
          watcher.source_kind,
          rawAlert.item_key
        );
        if (priorSeenSet.has(itemHash) || ackedSet.has(itemHash)) {
          continue;
        }
        const title = assertNonEmpty(rawAlert.title, "deferred_alert.title");
        const summary = assertNonEmpty(
          rawAlert.summary,
          "deferred_alert.summary"
        );
        const detectedAt = rawAlert.detected_at ? parseDateArg(rawAlert.detected_at, "deferred_alert.detected_at").toISOString() : checkedAtIso;
        const urgency = rawAlert.urgency !== void 0 ? assertEnum(rawAlert.urgency, VALID_URGENCIES, "deferred_alert.urgency") : void 0;
        const suggestedAction = rawAlert.suggested_action?.trim() || void 0;
        const nextAlert = {
          item_hash: itemHash,
          title,
          summary,
          detected_at: detectedAt,
          ...suggestedAction !== void 0 ? { suggested_action: suggestedAction } : {},
          ...urgency !== void 0 ? { urgency } : {}
        };
        const existingAlert = alertMap.get(itemHash);
        if (!existingAlert || compareDetectedAt(detectedAt, existingAlert.detected_at) > 0 || existingAlert.title !== nextAlert.title || existingAlert.summary !== nextAlert.summary || existingAlert.suggested_action !== nextAlert.suggested_action || existingAlert.urgency !== nextAlert.urgency) {
          alertMap.set(itemHash, nextAlert);
        }
      }
    }
    const nextDeferredAlerts = [...alertMap.values()].sort((a, b) => {
      const cmp = compareDetectedAt(a.detected_at, b.detected_at);
      if (cmp !== 0) return cmp;
      return compareLex(a.item_hash, b.item_hash);
    }).slice(-WATCHER_DEFERRED_ALERT_LIMIT);
    const deferredChanged = nextDeferredAlerts.length !== state.deferred_alerts.length || nextDeferredAlerts.some((alert, idx) => {
      const prev = state.deferred_alerts[idx];
      return !prev || alert.item_hash !== prev.item_hash || alert.title !== prev.title || alert.summary !== prev.summary || alert.detected_at !== prev.detected_at || alert.suggested_action !== prev.suggested_action || alert.urgency !== prev.urgency;
    });
    const notifiedCount = input.notified_count ?? 0;
    if (!Number.isInteger(notifiedCount) || notifiedCount < 0 || notifiedCount > MAX_NOTIFIED_COUNT_PER_CHECK) {
      throw new Error(
        `Invalid notified_count: expected integer 0..${MAX_NOTIFIED_COUNT_PER_CHECK}`
      );
    }
    const nextNotificationTs = pruneTimestamps24h(
      state.recent_notification_timestamps_ms,
      checkedAtMs
    );
    for (let i = 0; i < notifiedCount; i += 1) {
      pushUniqueTimestamp(nextNotificationTs, checkedAtMs);
    }
    const executedActions = input.executed_actions ?? [];
    if (!Array.isArray(executedActions)) {
      throw new Error("Invalid executed_actions: expected array");
    }
    const nextActionTs = pruneTimestamps24h(
      state.recent_action_timestamps_ms,
      checkedAtMs
    );
    const auditWarnings = [];
    const addWarning = (w) => {
      if (!auditWarnings.includes(w)) {
        auditWarnings.push(w);
      }
    };
    if (executedActions.length > 0) {
      if (!watcher.enabled) addWarning("watcher_paused");
      if (watcher.action_mode !== "auto_act" || !watcher.auto_action) {
        addWarning("watcher_not_auto_act");
      } else {
        const trustCheck = await this.trust.check(watcher.auto_action.category);
        if (trustCheck.mode === "deny") {
          addWarning("trust_denied");
        }
      }
      const maxActions = watcher.auto_action?.max_actions_per_hour ?? WATCHER_DEFAULT_MAX_ACTIONS_PER_HOUR;
      const auditCategory = watcher.auto_action?.category ?? "drafts_and_vault";
      const stagedActionTs = [...nextActionTs];
      const preparedActions = [];
      for (const actionEntry of executedActions) {
        if (typeof actionEntry !== "object" || actionEntry === null || Array.isArray(actionEntry)) {
          throw new Error("Invalid executed_action: expected object");
        }
        if (actionEntry.status !== "executed" && actionEntry.status !== "failed") {
          throw new Error(
            `Invalid executed_action.status: "${String(actionEntry.status)}"`
          );
        }
        const target = assertNonEmpty(
          actionEntry.target,
          "executed_action.target"
        );
        const preview = assertNonEmpty(
          actionEntry.preview,
          "executed_action.preview"
        );
        const executedAtIso = actionEntry.executed_at ? parseDateArg(
          actionEntry.executed_at,
          "executed_action.executed_at"
        ).toISOString() : checkedAtIso;
        const executedAtMs = Date.parse(executedAtIso);
        if (watcher.auto_action && countInLastHour(stagedActionTs, executedAtMs) >= maxActions) {
          addWarning("rate_limit_exceeded");
        }
        pushUniqueTimestamp(stagedActionTs, executedAtMs);
        const noteParts = [];
        if (actionEntry.note && actionEntry.note.trim().length > 0) {
          noteParts.push(actionEntry.note.trim());
        }
        if (actionEntry.item_key !== void 0) {
          noteParts.push(
            `hash:${hashWatcherItemKey(watcher.source_kind, actionEntry.item_key)}`
          );
        }
        if (auditWarnings.length > 0) {
          noteParts.push(`warnings:${auditWarnings.join(",")}`);
        }
        preparedActions.push({
          status: actionEntry.status,
          target,
          preview,
          executed_at: executedAtIso,
          ...noteParts.length > 0 ? { note: noteParts.join(" | ") } : {}
        });
      }
      nextActionTs.length = 0;
      nextActionTs.push(...stagedActionTs);
      for (const prepared of preparedActions) {
        await this.trust.recordDirectOutcome({
          category: auditCategory,
          action: `watcher_auto_act:${input.id}`,
          status: prepared.status,
          target: prepared.target,
          preview: prepared.preview,
          executed_at: prepared.executed_at,
          ...prepared.note !== void 0 ? { note: prepared.note } : {}
        });
      }
    }
    const sanitizedError = input.error !== void 0 ? sanitizeLastError(input.error) : void 0;
    const isSilentNoop = status === "ok_silent" && !input.force_touch_checked_at && mergedSeen.addedCount === 0 && !deferredChanged && executedActions.length === 0 && notifiedCount === 0 && state.last_status !== "error";
    if (isSilentNoop) {
      await this.setLocalCheckTime(input.id, checkedAtMs);
      return { written: false, state };
    }
    const nextLastError = status === "error" ? sanitizedError !== void 0 ? sanitizedError : state.last_error : void 0;
    const nextState = {
      watcher_id: input.id,
      last_checked_at: checkedAtIso,
      last_status: status,
      seen_hashes: mergedSeen.hashes,
      acked_deferred_hashes: state.acked_deferred_hashes,
      deferred_alerts: nextDeferredAlerts,
      recent_action_timestamps_ms: nextActionTs.sort((a, b) => a - b),
      recent_notification_timestamps_ms: nextNotificationTs.sort((a, b) => a - b),
      ...nextLastError !== void 0 ? { last_error: nextLastError } : {}
    };
    await this.store.put("watcher_state", input.id, nextState, {
      mergeFields: true
    });
    return {
      written: true,
      ...auditWarnings.length > 0 ? { audit_warnings: auditWarnings } : {},
      state: nextState
    };
  }
  async ackDeferred(id, itemHashes, opts) {
    const { state } = await this.get(id);
    if (itemHashes !== void 0 && !Array.isArray(itemHashes)) {
      throw new Error("Invalid item_hashes: expected array");
    }
    const extraTsRaw = opts?.notificationTimestampsMs;
    if (extraTsRaw !== void 0) {
      if (!Array.isArray(extraTsRaw)) {
        throw new Error("Invalid notificationTimestampsMs: expected array");
      }
      for (const ts of extraTsRaw) {
        if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) {
          throw new Error(
            "Invalid notificationTimestampsMs entry: expected finite non-negative number"
          );
        }
      }
    }
    const targets = itemHashes && itemHashes.length > 0 ? itemHashes.map((h) => {
      if (typeof h !== "string" || !SHA256_HEX_RE.test(h)) {
        throw new Error(
          "Invalid item_hash: expected lowercase 64-char hex SHA-256"
        );
      }
      return h;
    }) : state.deferred_alerts.map((a) => a.item_hash);
    const extraTs = extraTsRaw ?? [];
    if (targets.length === 0 && extraTs.length === 0) {
      return { remaining: state.deferred_alerts.length, written: false };
    }
    const mergedAcked = appendUniqueHashes(
      state.acked_deferred_hashes,
      targets,
      WATCHER_HASH_LIMIT
    );
    const ackedSet = new Set(mergedAcked.hashes);
    const remainingAlerts = state.deferred_alerts.filter(
      (a) => !ackedSet.has(a.item_hash)
    );
    const refMs = typeof opts?.refMs === "number" && Number.isFinite(opts.refMs) ? opts.refMs : Date.now();
    const prevNotificationTs = state.recent_notification_timestamps_ms;
    const nextNotificationTs = extraTs.length > 0 ? pruneTimestamps24h([...prevNotificationTs, ...extraTs], refMs) : prevNotificationTs;
    const notifTsChanged = extraTs.length > 0 && (nextNotificationTs.length !== prevNotificationTs.length || nextNotificationTs.some((ts, idx) => ts !== prevNotificationTs[idx]));
    if (mergedAcked.addedCount === 0 && remainingAlerts.length === state.deferred_alerts.length && !notifTsChanged) {
      return { remaining: remainingAlerts.length, written: false };
    }
    const nextState = {
      watcher_id: id,
      ...state.last_checked_at !== void 0 ? { last_checked_at: state.last_checked_at } : {},
      last_status: state.last_status,
      seen_hashes: state.seen_hashes,
      acked_deferred_hashes: mergedAcked.hashes,
      deferred_alerts: remainingAlerts,
      recent_action_timestamps_ms: state.recent_action_timestamps_ms,
      recent_notification_timestamps_ms: nextNotificationTs,
      ...state.last_error !== void 0 ? { last_error: state.last_error } : {}
    };
    await this.store.put("watcher_state", id, nextState, {
      mergeFields: true
    });
    return { remaining: remainingAlerts.length, written: true };
  }
  async renderSetup(platform, watcherId, opts) {
    assertEnum(platform, VALID_PLATFORMS, "platform");
    const targetWatchers = watcherId !== void 0 ? [await this.get(watcherId)] : await this.list({ enabled_only: true });
    const { schedule, timezone } = await this.readScheduleAndTimezone();
    const recommendedInterval = targetWatchers.length > 0 ? Math.max(
      MIN_PLATFORM_INTERVAL_MINUTES,
      Math.min(...targetWatchers.map((w) => w.watcher.interval_minutes))
    ) : MIN_PLATFORM_INTERVAL_MINUTES;
    const eventWatchers = targetWatchers.filter(
      (w) => w.watcher.trigger_mode === "event" || w.watcher.trigger_mode === "auto" && isNativeEventCovered(platform, w.watcher.source_kind)
    );
    const scheduleWatchers = targetWatchers.filter(
      (w) => !eventWatchers.includes(w)
    );
    const strategy = platform === "antigravity" ? "schedule" : eventWatchers.length > 0 && scheduleWatchers.length > 0 ? "hybrid" : eventWatchers.length > 0 ? "event" : "schedule";
    const prompt = buildWatchersPrompt(platform, timezone, schedule, watcherId);
    if (platform === "antigravity") {
      const sidecar = generateAntigravityWatchersSidecar(
        targetWatchers,
        schedule,
        timezone,
        opts?.workspaceDir ?? this.workspaceDir,
        { watcherId }
      );
      const droppedTools = [];
      const droppedSet = /* @__PURE__ */ new Set();
      for (const item of targetWatchers) {
        if (!item.watcher.enabled) continue;
        if (item.watcher.action_mode !== "auto_act" || !item.watcher.auto_action) {
          continue;
        }
        for (const tool of item.watcher.auto_action.allowed_tools ?? []) {
          if (!isPerryToolName(tool) && !hasPaymentToolPattern(tool) && !tool.includes("*") && !tool.includes("?") && SAFE_TOOL_NAME_RE2.test(tool) && formatAntigravityAccessGrant(tool) === null && !droppedSet.has(tool)) {
            droppedSet.add(tool);
            droppedTools.push(tool);
          }
        }
      }
      const warnings = droppedTools.length > 0 ? [
        `Omitted unconvertible bare allowed_tools from Antigravity access_grants: ${droppedTools.join(", ")}. Use <server>/<tool>, <server>.<tool>, or mcp__<server>__<tool> for unattended Antigravity runs.`
      ] : void 0;
      const instructions2 = [
        `Antigravity setup (zero-spam, ${timezone}):`,
        "- Cloud / Phone: Do NOT create a 15-minute LLM watcher cron in cloud chat. Use 1-2 daily check-ins (morning focus / evening check-in) plus in-chat catch-up, or native event triggers / silent external webhooks for instant alerts.",
        `- Desktop: Review and enable the generated pre-gate sidecar.json (disabled by default, every ${recommendedInterval} min). It runs \`perry watchers gate\` deterministically with zero LLM cost and wakes a conversation only when a watcher is due or deferred alerts are ready.`,
        "- Confirm the narrow mcp(...) access_grants in the Antigravity UI before enabling.",
        ...warnings ? [`- Warning: ${warnings[0]}`] : []
      ].join("\n");
      return {
        strategy,
        instructions: instructions2,
        prompt,
        recommended_interval_minutes: recommendedInterval,
        sidecar,
        ...warnings ? { warnings } : {}
      };
    }
    if (platform === "claude") {
      const instructions2 = [
        `Claude setup (${strategy}):`,
        "- Event-triggered GitHub watchers: create a Claude Cloud Routine triggered by GitHub events (or HTTP API) with Mobile Push enabled.",
        `- All other watchers (calendar, email, web, tasks, custom): create one shared Claude Cloud Routine (/schedule) every ${recommendedInterval} min in ${timezone} using official connectors and Mobile Push.`,
        "- If using an isolated `perry mcp --watcher-mode` profile, register it explicitly as a separate stdio MCP server and keep the Silence-on-Git rule (send nothing when there are no new items)."
      ].join("\n");
      return {
        strategy,
        instructions: instructions2,
        prompt,
        recommended_interval_minutes: recommendedInterval
      };
    }
    const instructions = [
      `Codex setup (${strategy} \u2014 event triggers and cron schedules are separate automations in Codex):`,
      "- Event-Triggered Automation (Scheduled section): use native Gmail or GitHub triggers for email/github watchers (instant delivery into Scheduled inbox).",
      `- Scheduled Automation (single sweep): run every ${recommendedInterval} min in ${timezone} for calendar, web, tasks, and custom watchers; register an isolated \`perry mcp --watcher-mode\` stdio profile explicitly if used.`,
      "- Speed tip: to get near-instant alerts for a calendar, tracker, or other service without custom scripts, turn on that service's built-in email notifications to Gmail so Codex's native Gmail trigger catches them automatically."
    ].join("\n");
    return {
      strategy,
      instructions,
      prompt,
      recommended_interval_minutes: recommendedInterval
    };
  }
};

// src/proactive/runner.ts
var VALID_RITUAL_TYPES = /* @__PURE__ */ new Set([
  "morning",
  "evening",
  "weekly",
  "reminders",
  "deadline"
]);
var ONE_HOUR_MS2 = 60 * 60 * 1e3;
var HEADLESS_TIMEOUT_MS = 6e4;
var HEADLESS_MAX_BUFFER = 2 * 1024 * 1024;
var SAFE_READ_ONLY_PERRY_SET2 = new Set(SAFE_READ_ONLY_PERRY_TOOLS);
var STALE_LOCK_MS = 60 * 1e3;
var LOCK_WAIT_MS = 15;
var LOCK_MAX_WAIT_MS = 10 * 1e3;
var inProcessVaultLocks = /* @__PURE__ */ new Map();
var RITUAL_TITLES = {
  morning: "Morning plan",
  evening: "Evening check-in",
  weekly: "Weekly review",
  reminders: "Reminders"
};
function defaultCliExec(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile2(file, args, { ...opts, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}
async function resolvePerryMcpCommand2(workspaceDir, explicitBin) {
  let bin;
  if (explicitBin !== void 0 && explicitBin.trim().length > 0) {
    bin = explicitBin.trim();
  } else {
    const bundled = path4.join(workspaceDir, ".perry", "bin", "perry.mjs");
    try {
      await access2(bundled);
      bin = bundled;
    } catch {
      bin = "perry";
    }
  }
  const isJsBin = /\.(mjs|cjs|js)$/i.test(bin);
  return {
    command: isJsBin ? process.execPath : bin,
    args: [
      ...isJsBin ? [bin] : [],
      "mcp",
      "--read-only",
      "--workspace",
      workspaceDir
    ]
  };
}
function createCliHeadlessInvoker(opts) {
  const execImpl = opts?.execImpl ?? defaultCliExec;
  const timeout = opts?.timeoutMs ?? HEADLESS_TIMEOUT_MS;
  const resolvedWs = path4.resolve(
    opts?.workspaceDir ?? process.env.PERRY_AGENT_HOME ?? process.cwd()
  );
  return async ({ prompt, allowlist, activeEngine }) => {
    const execOpts = {
      timeout,
      maxBuffer: HEADLESS_MAX_BUFFER,
      windowsHide: true,
      ...resolvedWs ? { cwd: resolvedWs } : {}
    };
    if (activeEngine === "codex") {
      const { stdout } = await execImpl(
        "codex",
        ["exec", "--sandbox", "read-only", prompt],
        execOpts
      );
      const trimmed = typeof stdout === "string" ? stdout.trim() : "";
      if (trimmed.length === 0) {
        throw new Error("Headless codex returned empty output");
      }
      return trimmed;
    }
    const mappedTools = allowlist.map(
      (tool) => SAFE_READ_ONLY_PERRY_SET2.has(tool) ? `mcp__perry-agent__${tool}` : tool
    );
    const mcpServer = await resolvePerryMcpCommand2(resolvedWs, opts?.perryBin);
    const tmpDir = await mkdtemp(path4.join(os3.tmpdir(), "perry-mcp-"));
    const mcpConfigPath = path4.join(tmpDir, "mcp.json");
    try {
      await writeFile(
        mcpConfigPath,
        JSON.stringify(
          { mcpServers: { "perry-agent": mcpServer } },
          null,
          2
        ),
        { encoding: "utf8", mode: 384 }
      );
      const { stdout } = await execImpl(
        "claude",
        [
          "-p",
          prompt,
          "--mcp-config",
          mcpConfigPath,
          "--allowedTools",
          mappedTools.join(","),
          "--output-format",
          "text"
        ],
        execOpts
      );
      const trimmed = typeof stdout === "string" ? stdout.trim() : "";
      if (trimmed.length === 0) {
        throw new Error("Headless claude returned empty output");
      }
      return trimmed;
    } finally {
      await rm2(tmpDir, { recursive: true, force: true }).catch(() => {
      });
    }
  };
}
function canonicalRitualType(ritual) {
  if (!VALID_RITUAL_TYPES.has(ritual)) {
    throw new Error(`Invalid ritual type: ${String(ritual)}`);
  }
  return ritual === "deadline" ? "reminders" : ritual;
}
async function readScheduleConfig(store) {
  const byDefault = await store.get("schedule", "default");
  const stored = byDefault?.data ?? (await store.list("schedule"))[0]?.data;
  return {
    ...DEFAULT_SCHEDULE_CONFIG,
    ...stored ?? {},
    enabled_rituals: [
      ...stored?.enabled_rituals ?? DEFAULT_SCHEDULE_CONFIG.enabled_rituals
    ],
    approved_background_connectors: [
      ...stored?.approved_background_connectors ?? DEFAULT_SCHEDULE_CONFIG.approved_background_connectors ?? []
    ]
  };
}
async function readProfileTimezone(store) {
  const byDefault = await store.get("profile", "default");
  if (byDefault) return byDefault.data.timezone;
  const list = await store.list("profile");
  return list[0]?.data.timezone;
}
async function withInProcessLock(key, fn) {
  const previous = inProcessVaultLocks.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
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
function getPerUserLockDir(env = process.env) {
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path4.join(os3.homedir(), "AppData", "Local");
    return path4.join(localAppData, "perry-agent", "locks");
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.length > 0 && path4.isAbsolute(env.XDG_RUNTIME_DIR)) {
    return path4.join(env.XDG_RUNTIME_DIR, "perry-agent");
  }
  return path4.join(os3.tmpdir(), `perry-agent-${uid}`);
}
async function ensurePerUserLockDir() {
  const lockDir = getPerUserLockDir();
  await mkdir4(lockDir, { recursive: true, mode: 448 });
  const dirStat = await lstat4(lockDir);
  if (!dirStat.isDirectory()) {
    throw new Error(`Ritual lock directory is not a real directory: ${lockDir}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error(`Ritual lock directory is not owned by current user: ${lockDir}`);
    }
    if ((dirStat.mode & 63) !== 0) {
      throw new Error(
        `Ritual lock directory must not be accessible to group/others: ${lockDir}`
      );
    }
  }
  return lockDir;
}
async function withFileLock(lockKey, fn) {
  const lockDir = await ensurePerUserLockDir();
  const lockHash = createHash2("sha256").update(lockKey).digest("hex").slice(0, 32);
  const lockPath = path4.join(lockDir, `perry-ritual-${lockHash}.lock`);
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fh = await open4(lockPath, "wx", 384);
      try {
        await fh.close();
      } catch (closeErr) {
        await unlink4(lockPath).catch(() => {
        });
        throw closeErr;
      }
      acquired = true;
    } catch (err) {
      const code = err.code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const st = await lstat4(lockPath);
        if (st.isFile() && Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          await unlink4(lockPath).catch(() => {
          });
          continue;
        }
      } catch (statErr) {
        if (statErr.code === "ENOENT") {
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
    await unlink4(lockPath).catch(() => {
    });
  }
}
async function withVaultRitualLock(vaultId, fn) {
  return withInProcessLock(vaultId, () => withFileLock(vaultId, fn));
}
function buildHeadlessPrompt(ritual, localDate, activeEngine) {
  const mcpBoundary = activeEngine === "codex" ? "Codex runs with `exec --sandbox read-only` and no per-invocation `--mcp-config`, so use only read-only Perry/external MCP tools preconfigured in Codex (or state honestly when data is unavailable)." : "Claude runs with a temporary read-only MCP config (`perry mcp --read-only --workspace <dir>`) and read-only tools only.";
  return [
    `Run the ${ritual} ritual for ${localDate} using read-only access only.`,
    mcpBoundary,
    "Summarize concisely for mobile (short bullets, no wide tables).",
    "Never send messages, modify external systems, delete files, write to perry_schedule/perry_approvals/perry_memory, or loosen trust policies; runRitual records ritual_run automatically."
  ].join(" ");
}
function formatDeterministicSummary(ritual, briefing, localDate, fallbackFrom) {
  const lines = [];
  if (ritual === "reminders") {
    if (briefing.pending_approvals.length > 0) {
      const count = briefing.pending_approvals.length;
      lines.push(
        `- ${count} pending approval${count === 1 ? "" : "s"} awaiting confirmation.`
      );
    }
    for (const task of briefing.urgent_tasks) {
      const tag = task.status === "waiting" ? task.waiting_on ? `waiting on ${task.waiting_on}` : "waiting" : task.priority ?? "due";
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
function extractRecentSentTimestampsMs(runs, nowMs) {
  const timestamps = [];
  for (const env of runs) {
    if (env.data.status !== "completed" && env.data.status !== "started") continue;
    if (env.data.delivered_via === "quiet_hours" || env.data.delivered_via === "rate_limited" || env.data.delivered_via === "suppressed") {
      continue;
    }
    const parsedRanAt = Date.parse(env.data.ran_at);
    const ts = Number.isFinite(parsedRanAt) ? parsedRanAt : env.timestamp_ms;
    if (Number.isFinite(ts) && ts <= nowMs && nowMs - ts < ONE_HOUR_MS2) {
      timestamps.push(ts);
    }
  }
  return timestamps;
}
function extractRecentWatcherNotificationTimestampsMs(states, nowMs) {
  const timestamps = [];
  for (const env of states) {
    const rawList = env.data?.recent_notification_timestamps_ms;
    if (!Array.isArray(rawList)) continue;
    const perWatcher = /* @__PURE__ */ new Set();
    for (const ts of rawList) {
      if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0 && ts <= nowMs && nowMs - ts < ONE_HOUR_MS2) {
        perWatcher.add(ts);
      }
    }
    timestamps.push(...perWatcher);
  }
  return timestamps;
}
async function flushDeferredWatcherAlerts(store, trust, opts) {
  const now = opts?.now ?? /* @__PURE__ */ new Date();
  const nowMs = now.getTime();
  const manifest = await store.ensureInitialized();
  const notifyFn = opts?.notify ?? sendOsNotification;
  return withVaultRitualLock(manifest.vault_id, async () => {
    const [schedule, profileTz] = await Promise.all([
      readScheduleConfig(store),
      readProfileTimezone(store)
    ]);
    const effectiveTz = profileTz?.trim() || schedule.timezone;
    const { timeZone } = getLocalDateAndTime(now, effectiveTz);
    const effectiveSchedule = { ...schedule, timezone: timeZone };
    const inQuietHours = isWithinQuietHours(
      now,
      effectiveSchedule.quiet_hours_start,
      effectiveSchedule.quiet_hours_end,
      effectiveSchedule.timezone
    );
    const manager = new WatcherManager(store, trust);
    const enabledWatchers = await manager.list({ enabled_only: true });
    const hasAnyDeferred = enabledWatchers.some((entry) => {
      const acked = new Set(entry.state.acked_deferred_hashes);
      return entry.state.deferred_alerts.some((a) => !acked.has(a.item_hash));
    });
    if (!hasAnyDeferred) {
      return { flushed: 0, skipped_reason: "empty", written: false };
    }
    const readyAlerts = collectDeferredAlerts(enabledWatchers, inQuietHours);
    if (readyAlerts.length === 0) {
      return { flushed: 0, skipped_reason: "quiet_hours", written: false };
    }
    const [existingRuns, existingStates] = await Promise.all([
      store.list("ritual_run"),
      store.list("watcher_state")
    ]);
    const recentSentTimestampsMs = [
      ...extractRecentSentTimestampsMs(existingRuns, nowMs),
      ...extractRecentWatcherNotificationTimestampsMs(existingStates, nowMs)
    ];
    const maxPerHour = effectiveSchedule.max_notifications_per_hour;
    if (!Number.isFinite(maxPerHour) || maxPerHour <= 0 || recentSentTimestampsMs.length >= maxPerHour) {
      return { flushed: 0, skipped_reason: "rate_limited", written: false };
    }
    const scheduleForNotify = inQuietHours ? {
      ...effectiveSchedule,
      quiet_hours_start: "00:00",
      quiet_hours_end: "00:00"
    } : effectiveSchedule;
    const deliveredByWatcher = /* @__PURE__ */ new Map();
    let flushed = 0;
    let skippedReason;
    let written = false;
    let notifyError;
    let hasNotifyError = false;
    try {
      for (const alert of readyAlerts) {
        if (recentSentTimestampsMs.length >= maxPerHour) {
          skippedReason = "rate_limited";
          break;
        }
        const title = `${alert.watcher_title}: ${alert.title}`;
        const body = alert.suggested_action ? `${alert.summary}
Suggested: ${alert.suggested_action}` : alert.summary;
        const notifyResult = await notifyFn(title, body, {
          schedule: scheduleForNotify,
          now,
          recentSentTimestampsMs
        });
        if (!notifyResult.sent) {
          skippedReason = notifyResult.reason;
          break;
        }
        const ts = pushUniqueTimestamp(recentSentTimestampsMs, nowMs);
        flushed += 1;
        let bucket = deliveredByWatcher.get(alert.watcher_id);
        if (!bucket) {
          bucket = { hashes: [], timestamps: [] };
          deliveredByWatcher.set(alert.watcher_id, bucket);
        }
        bucket.hashes.push(alert.item_hash);
        bucket.timestamps.push(ts);
      }
    } catch (err) {
      notifyError = err;
      hasNotifyError = true;
    }
    let firstPersistError;
    let hasPersistError = false;
    for (const [watcherId, bucket] of deliveredByWatcher.entries()) {
      try {
        const ackRes = await manager.ackDeferred(watcherId, bucket.hashes, {
          notificationTimestampsMs: bucket.timestamps,
          refMs: nowMs
        });
        if (ackRes.written) {
          written = true;
        }
      } catch (err) {
        if (!hasPersistError) {
          firstPersistError = err;
          hasPersistError = true;
        }
      }
    }
    if (hasNotifyError) {
      throw notifyError;
    }
    if (hasPersistError) {
      throw firstPersistError;
    }
    if (flushed === 0) {
      return {
        flushed: 0,
        ...skippedReason ? { skipped_reason: skippedReason } : {},
        written
      };
    }
    return { flushed, written };
  });
}
function makeRitualRunId(canonicalRitual, localDate) {
  const digest = createHash2("sha256").update(`${canonicalRitual}|${localDate}`).digest("hex").slice(0, 32);
  return `ritual-${digest}`;
}
async function runRitual(store, trust, ritual, opts) {
  const canonicalRitual = canonicalRitualType(ritual);
  const now = opts?.now ?? /* @__PURE__ */ new Date();
  const nowMs = now.getTime();
  const manifest = await store.ensureInitialized();
  const [schedule, profileTz] = await Promise.all([
    readScheduleConfig(store),
    readProfileTimezone(store)
  ]);
  const effectiveTz = profileTz?.trim() || schedule.timezone;
  const { localDate, timeZone } = getLocalDateAndTime(now, effectiveTz);
  const effectiveSchedule = { ...schedule, timezone: timeZone };
  const runId = makeRitualRunId(canonicalRitual, localDate);
  const ranAt = now.toISOString();
  const gate = await withVaultRitualLock(manifest.vault_id, async () => {
    const [existingRuns, existingWatcherStates] = await Promise.all([
      store.list("ritual_run"),
      store.list("watcher_state")
    ]);
    const alreadyRan = existingRuns.some((env) => {
      if (!VALID_RITUAL_TYPES.has(env.data.ritual_type)) return false;
      return canonicalRitualType(env.data.ritual_type) === canonicalRitual && env.data.local_date === localDate && env.data.status !== "failed";
    });
    if (alreadyRan) {
      return { proceed: false, result: { status: "skipped_duplicate" } };
    }
    const briefing2 = await buildSessionBriefing(store, trust, now);
    if (canonicalRitual === "reminders" && briefing2.urgent_tasks.length === 0 && briefing2.pending_approvals.length === 0) {
      return { proceed: false, result: { status: "skipped_empty" } };
    }
    const recentSentTimestampsMs2 = [
      ...extractRecentSentTimestampsMs(existingRuns, nowMs),
      ...extractRecentWatcherNotificationTimestampsMs(existingWatcherStates, nowMs)
    ];
    if (isWithinQuietHours(
      now,
      effectiveSchedule.quiet_hours_start,
      effectiveSchedule.quiet_hours_end,
      effectiveSchedule.timezone
    )) {
      return {
        proceed: false,
        result: { status: "skipped_empty", reason: "quiet_hours" }
      };
    }
    const maxPerHour = effectiveSchedule.max_notifications_per_hour;
    if (!Number.isFinite(maxPerHour) || maxPerHour <= 0 || recentSentTimestampsMs2.length >= maxPerHour) {
      return {
        proceed: false,
        result: { status: "skipped_empty", reason: "rate_limited" }
      };
    }
    await store.put(
      "ritual_run",
      runId,
      {
        ritual_type: canonicalRitual,
        local_date: localDate,
        status: "started",
        ran_at: ranAt
      },
      { mergeFields: false }
    );
    return { proceed: true, briefing: briefing2, recentSentTimestampsMs: recentSentTimestampsMs2 };
  });
  if (!gate.proceed) {
    if (canonicalRitual === "reminders") {
      const flushRes = await flushDeferredWatcherAlerts(store, trust, {
        now,
        notify: opts?.notify
      });
      if (flushRes.flushed > 0) {
        return {
          status: "sent",
          summary: `Flushed ${flushRes.flushed} deferred watcher alert${flushRes.flushed === 1 ? "" : "s"}.`
        };
      }
      if (gate.result.status === "skipped_empty" && !gate.result.reason && (flushRes.skipped_reason === "quiet_hours" || flushRes.skipped_reason === "rate_limited")) {
        return { status: "skipped_empty", reason: flushRes.skipped_reason };
      }
    }
    return gate.result;
  }
  const { briefing, recentSentTimestampsMs } = gate;
  const activeEngine = opts?.activeEngine ?? "deterministic";
  const allowlist = buildHeadlessAllowlist(
    opts?.approvedReadOnlyTools ?? schedule.approved_background_connectors
  );
  let summary;
  let fallbackUsed = false;
  let resultStatus = "sent";
  if (opts?.invokeHeadless && activeEngine !== "deterministic") {
    try {
      const response = await opts.invokeHeadless({
        ritual: canonicalRitual,
        prompt: buildHeadlessPrompt(canonicalRitual, localDate, activeEngine),
        allowlist,
        activeEngine,
        localDate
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
  const title = `${briefing.assistant_name} \u2014 ${RITUAL_TITLES[canonicalRitual]} (${localDate})`;
  const notifyFn = opts?.notify ?? sendOsNotification;
  let notifyResult;
  try {
    notifyResult = await notifyFn(title, summary, {
      schedule: effectiveSchedule,
      now,
      recentSentTimestampsMs
    });
  } catch (err) {
    await store.put(
      "ritual_run",
      runId,
      {
        ritual_type: canonicalRitual,
        local_date: localDate,
        status: "failed",
        summary,
        fallback_used: fallbackUsed,
        ran_at: ranAt
      },
      { mergeFields: false }
    );
    throw err;
  }
  if (!notifyResult.sent) {
    await store.put(
      "ritual_run",
      runId,
      {
        ritual_type: canonicalRitual,
        local_date: localDate,
        status: "failed",
        summary,
        delivered_via: notifyResult.reason ?? "suppressed",
        fallback_used: fallbackUsed,
        ran_at: ranAt
      },
      { mergeFields: false }
    );
    if (canonicalRitual === "reminders") {
      const flushRes = await flushDeferredWatcherAlerts(store, trust, {
        now,
        notify: opts?.notify
      });
      if (flushRes.flushed > 0) {
        return {
          status: "sent",
          summary: `Flushed ${flushRes.flushed} deferred watcher alert${flushRes.flushed === 1 ? "" : "s"}.`
        };
      }
    }
    return {
      status: "skipped_empty",
      ...notifyResult.reason ? { reason: notifyResult.reason } : {}
    };
  }
  await store.put(
    "ritual_run",
    runId,
    {
      ritual_type: canonicalRitual,
      local_date: localDate,
      status: "completed",
      summary,
      delivered_via: "os_notification",
      fallback_used: fallbackUsed,
      ran_at: ranAt
    },
    { mergeFields: false }
  );
  if (canonicalRitual === "reminders") {
    try {
      await flushDeferredWatcherAlerts(store, trust, {
        now,
        notify: opts?.notify
      });
    } catch {
    }
  }
  return { status: resultStatus, summary };
}

// src/proactive/scheduler.ts
import { execFile as execFile3 } from "node:child_process";
import { randomBytes as randomBytes4 } from "node:crypto";
import { constants } from "node:fs";
import { access as access3, lstat as lstat5, mkdir as mkdir5, open as open5, readdir as readdir3, rename as rename4, rmdir, unlink as unlink5 } from "node:fs/promises";
import os4 from "node:os";
import path5 from "node:path";
import { promisify as promisify2 } from "node:util";
import { pathToFileURL as pathToFileURL2 } from "node:url";

// src/core/trust.ts
import { randomUUID as randomUUID3 } from "node:crypto";
var TRUST_MODES = ["auto", "ask", "deny"];
var VALID_CATEGORIES3 = new Set(TRUST_CATEGORIES);
var VALID_MODES = new Set(TRUST_MODES);
var VALID_OUTCOMES = /* @__PURE__ */ new Set(["executed", "declined", "failed"]);
var SAFE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
var AUDIT_HISTORY_CONCURRENCY = 16;
var TRUST_RANK = {
  auto: 0,
  ask: 1,
  deny: 2
};
var DEFAULT_TRUST_POLICIES = Object.freeze({
  read_only: "auto",
  drafts_and_vault: "auto",
  file_organize: "ask",
  comms_send: "ask",
  calendar_write: "ask",
  file_delete: "ask",
  web_submit: "ask",
  payments: "deny"
});
var TrustEscalationForbiddenError = class extends Error {
  constructor(category, currentMode, requestedMode) {
    super(
      `Trust escalation forbidden for "${category}": cannot loosen from "${currentMode}" to "${requestedMode}". Use out-of-band confirmation instead.`
    );
    this.name = "TrustEscalationForbiddenError";
  }
};
function assertTrustCategory(category) {
  if (!VALID_CATEGORIES3.has(category)) {
    throw new Error(`Invalid trust category: ${category}`);
  }
}
function assertTrustMode(mode) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid trust mode: ${mode}`);
  }
}
function assertApprovalOutcome(outcome) {
  if (!VALID_OUTCOMES.has(outcome)) {
    throw new Error(`Invalid approval outcome: ${outcome}`);
  }
}
function assertSafeApprovalId(approvalId) {
  if (typeof approvalId !== "string" || !SAFE_ID_REGEX.test(approvalId)) {
    throw new Error("Invalid approvalId: must be a safe opaque identifier");
  }
}
function assertNonEmptyText(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}
var TrustManager = class {
  store;
  approvalLocks = /* @__PURE__ */ new Map();
  constructor(store) {
    this.store = store;
  }
  async withApprovalLock(approvalId, fn) {
    const previous = this.approvalLocks.get(approvalId) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.approvalLocks.set(approvalId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.approvalLocks.get(approvalId) === tail) {
        this.approvalLocks.delete(approvalId);
      }
    }
  }
  async check(category) {
    assertTrustCategory(category);
    const stored = await this.store.get("trust_policy", category);
    let mode = DEFAULT_TRUST_POLICIES[category];
    if (stored) {
      assertTrustMode(stored.data.mode);
      mode = stored.data.mode;
    }
    return { mode, allowed: mode === "auto" };
  }
  async listPolicies() {
    const policies = { ...DEFAULT_TRUST_POLICIES };
    const storedList = await this.store.list("trust_policy");
    for (let i = storedList.length - 1; i >= 0; i -= 1) {
      const env = storedList[i];
      if (VALID_CATEGORIES3.has(env.data.category) && env.id === env.data.category) {
        assertTrustMode(env.data.mode);
        policies[env.data.category] = env.data.mode;
      }
    }
    return policies;
  }
  async tighten(category, mode) {
    assertTrustCategory(category);
    assertTrustMode(mode);
    return this.withApprovalLock(`policy:${category}`, async () => {
      const current = await this.check(category);
      if (TRUST_RANK[mode] < TRUST_RANK[current.mode]) {
        throw new TrustEscalationForbiddenError(category, current.mode, mode);
      }
      if (mode === current.mode) {
        return mode;
      }
      const data = {
        category,
        mode,
        updated_at: (/* @__PURE__ */ new Date()).toISOString(),
        updated_by: "agent_tighten"
      };
      await this.store.put("trust_policy", category, data, { mergeFields: false });
      return mode;
    });
  }
  async setPolicyOutOfBand(category, mode) {
    assertTrustCategory(category);
    assertTrustMode(mode);
    const data = {
      category,
      mode,
      updated_at: (/* @__PURE__ */ new Date()).toISOString(),
      updated_by: "out_of_band"
    };
    await this.store.put("trust_policy", category, data, { mergeFields: false });
    return mode;
  }
  async requestApproval(input) {
    assertTrustCategory(input.category);
    const action = assertNonEmptyText(input.action, "action");
    const preview = assertNonEmptyText(input.preview, "preview");
    const approvalId = randomUUID3();
    const record = {
      approval_id: approvalId,
      status: "pending",
      category: input.category,
      action,
      ...input.target !== void 0 ? { target: input.target } : {},
      preview,
      ...input.impact !== void 0 ? { impact: input.impact } : {},
      requested_at: (/* @__PURE__ */ new Date()).toISOString(),
      ...input.platform !== void 0 ? { platform: input.platform } : {}
    };
    await this.store.put("approval", approvalId, record, { mergeFields: false });
    return record;
  }
  async recordOutcome(approvalId, outcome, note) {
    assertSafeApprovalId(approvalId);
    assertApprovalOutcome(outcome);
    return this.withApprovalLock(approvalId, async () => {
      const existing = await this.store.get("approval", approvalId);
      if (!existing) {
        throw new Error(`Approval not found: ${approvalId}`);
      }
      if (existing.data.status !== "pending") {
        throw new Error(
          `Approval ${approvalId} is already resolved with status "${existing.data.status}"`
        );
      }
      const updated = {
        ...existing.data,
        status: outcome,
        resolved_at: (/* @__PURE__ */ new Date()).toISOString(),
        ...note !== void 0 ? { outcome_note: note } : {}
      };
      await this.store.put("approval", approvalId, updated, { mergeFields: false });
      return updated;
    });
  }
  async recordDirectOutcome(input) {
    assertTrustCategory(input.category);
    if (input.status !== "executed" && input.status !== "failed") {
      throw new Error(`Invalid direct outcome status: ${String(input.status)}`);
    }
    const action = assertNonEmptyText(input.action, "action");
    const preview = assertNonEmptyText(input.preview, "preview");
    const executedAt = input.executed_at !== void 0 ? assertNonEmptyText(input.executed_at, "executed_at") : (/* @__PURE__ */ new Date()).toISOString();
    if (!Number.isFinite(Date.parse(executedAt))) {
      throw new Error("executed_at must be a valid timestamp");
    }
    const approvalId = randomUUID3();
    const record = {
      approval_id: approvalId,
      status: input.status,
      category: input.category,
      action,
      ...input.target !== void 0 ? { target: input.target } : {},
      preview,
      ...input.impact !== void 0 ? { impact: input.impact } : {},
      requested_at: executedAt,
      resolved_at: executedAt,
      ...input.note !== void 0 ? { outcome_note: input.note } : {},
      ...input.platform !== void 0 ? { platform: input.platform } : {}
    };
    await this.store.put("approval", approvalId, record, { mergeFields: false });
    return record;
  }
  async listPending() {
    const records = await this.store.list("approval");
    return records.filter((env) => env.data.status === "pending").map((env) => env.data);
  }
  async auditLog(limit) {
    if (limit !== void 0) {
      if (!Number.isFinite(limit) || limit <= 0) {
        return [];
      }
    }
    const records = await this.store.list("approval", {
      includeDeleted: true
    });
    const events = [];
    for (let i = 0; i < records.length; i += AUDIT_HISTORY_CONCURRENCY) {
      const batch = records.slice(i, i + AUDIT_HISTORY_CONCURRENCY);
      const histories = await Promise.all(
        batch.map((env) => this.store.getHistory("approval", env.id))
      );
      for (const history of histories) {
        events.push(...history);
      }
    }
    events.sort((a, b) => {
      if (a.timestamp_ms !== b.timestamp_ms) {
        return b.timestamp_ms - a.timestamp_ms;
      }
      if (a.data.status !== b.data.status) {
        if (a.data.status === "pending") return 1;
        if (b.data.status === "pending") return -1;
      }
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
    const sliced = limit !== void 0 ? events.slice(0, Math.floor(limit)) : events;
    return sliced.map((env) => env.data);
  }
};

// src/proactive/scheduler.ts
var execFileAsync2 = promisify2(execFile3);
var HH_MM_REGEX3 = /^([01]\d|2[0-3]):[0-5]\d$/;
var SAFE_TIMEZONE_REGEX2 = /^[A-Za-z0-9_+\-/]+$/;
var WEEKDAYS_SYSTEMD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
var WEEKDAYS_WIN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
function parseTime(value, label) {
  if (typeof value !== "string" || !HH_MM_REGEX3.test(value)) {
    throw new Error(`Invalid ${label}: "${String(value)}" (expected HH:MM)`);
  }
  const [hourStr, minStr] = value.split(":");
  return { hour: Number(hourStr), minute: Number(minStr), text: value };
}
function assertValidWeeklyDay(day) {
  if (!Number.isInteger(day) || day < 0 || day > 6) {
    throw new Error(`Invalid weekly_day: "${String(day)}" (expected integer 0..6)`);
  }
  return day;
}
function assertValidTimezone2(timezone) {
  if (typeof timezone !== "string" || timezone.length === 0 || !SAFE_TIMEZONE_REGEX2.test(timezone)) {
    throw new Error(`Invalid timezone: "${String(timezone)}"`);
  }
  new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  return timezone;
}
function assertSafePerryBin(perryBin) {
  if (typeof perryBin !== "string" || perryBin.trim().length === 0 || /[\0\r\n]/.test(perryBin)) {
    throw new Error("Invalid perryBin: must be non-empty without control characters");
  }
  return perryBin;
}
function isJsScriptPath(bin) {
  return /\.(mjs|cjs|js)$/i.test(bin);
}
function isAbsolutePerryBin(bin, platform) {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(bin) || /^\\\\/.test(bin);
  }
  return path5.posix.isAbsolute(bin);
}
async function resolveDefaultPerryBin(platform) {
  if (process.platform === platform) {
    const binName = platform === "win32" ? "perry.exe" : "perry";
    const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
    const dirs = (process.env.PATH ?? "").split(path5.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const candidate = path5.join(dir, binName);
      if (!isAbsolutePerryBin(candidate, platform)) continue;
      try {
        await access3(candidate, mode);
        return candidate;
      } catch {
      }
    }
    const argv1 = process.argv[1];
    if (argv1 && isAbsolutePerryBin(argv1, platform) && /^(perry|index)\.(mjs|cjs|js)$/i.test(path5.basename(argv1))) {
      if (platform === "win32" || isJsScriptPath(argv1)) {
        return argv1;
      }
      try {
        await access3(argv1, constants.X_OK);
        return argv1;
      } catch {
      }
    }
  }
  return platform === "win32" ? "C:\\Program Files\\perry-agent\\perry.exe" : "/usr/local/bin/perry";
}
function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function escapeSystemdArg(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, () => "$$");
}
function assertInsideDir2(baseDir, targetPath) {
  const resolvedBase = path5.resolve(baseDir);
  const resolvedTarget = path5.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path5.sep)) {
    throw new Error("Scheduled artifact path escapes configRoot");
  }
}
async function writeFileAtomic2(targetPath, content) {
  await mkdir5(path5.dirname(targetPath), { recursive: true });
  const rand = randomBytes4(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh;
  try {
    fh = await open5(tmpPath, "w", 420);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = void 0;
    await rename4(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
    await unlink5(tmpPath).catch(() => {
    });
    throw err;
  }
}
function resolveRitualTime(ritual, schedule) {
  switch (ritual) {
    case "morning":
      return { kind: "daily", time: parseTime(schedule.morning_time, "morning_time") };
    case "evening":
      return { kind: "daily", time: parseTime(schedule.evening_time, "evening_time") };
    case "weekly":
      return {
        kind: "weekly",
        weekday: assertValidWeeklyDay(schedule.weekly_day),
        time: parseTime(schedule.weekly_time, "weekly_time")
      };
    case "reminders":
      return { kind: "hourly" };
  }
}
function generateLaunchdPlist(ritual, schedule, perryBin) {
  const canonical = canonicalRitualType(ritual);
  const bin = assertSafePerryBin(perryBin);
  const spec = resolveRitualTime(canonical, schedule);
  const calendarLines = [];
  if (spec.kind === "daily") {
    calendarLines.push(
      `    <key>Hour</key>`,
      `    <integer>${spec.time.hour}</integer>`,
      `    <key>Minute</key>`,
      `    <integer>${spec.time.minute}</integer>`
    );
  } else if (spec.kind === "weekly") {
    calendarLines.push(
      `    <key>Weekday</key>`,
      `    <integer>${spec.weekday}</integer>`,
      `    <key>Hour</key>`,
      `    <integer>${spec.time.hour}</integer>`,
      `    <key>Minute</key>`,
      `    <integer>${spec.time.minute}</integer>`
    );
  } else {
    calendarLines.push(`    <key>Minute</key>`, `    <integer>0</integer>`);
  }
  const programArgs = isJsScriptPath(bin) ? [assertSafePerryBin(process.execPath), bin, "run-ritual", canonical] : [bin, "run-ritual", canonical];
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>io.perry-agent.${escapeXml(canonical)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    `  </array>`,
    `  <key>StartCalendarInterval</key>`,
    `  <dict>`,
    ...calendarLines,
    `  </dict>`,
    `  <key>RunAtLoad</key>`,
    `  <false/>`,
    `  <key>ProcessType</key>`,
    `  <string>Background</string>`,
    `</dict>`,
    `</plist>`,
    ""
  ].join("\n");
}
function generateSystemdUnits(ritual, schedule, perryBin) {
  const canonical = canonicalRitualType(ritual);
  const bin = assertSafePerryBin(perryBin);
  const spec = resolveRitualTime(canonical, schedule);
  let onCalendar;
  if (spec.kind === "daily") {
    onCalendar = `*-*-* ${spec.time.text}:00`;
  } else if (spec.kind === "weekly") {
    onCalendar = `${WEEKDAYS_SYSTEMD[spec.weekday]} *-*-* ${spec.time.text}:00`;
  } else {
    onCalendar = "hourly";
  }
  const execStartCmd = isJsScriptPath(bin) ? `"${escapeSystemdArg(assertSafePerryBin(process.execPath))}" "${escapeSystemdArg(bin)}"` : `"${escapeSystemdArg(bin)}"`;
  const service = [
    "[Unit]",
    `Description=Perry Agent ${canonical} ritual`,
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${execStartCmd} run-ritual ${canonical}`,
    ""
  ].join("\n");
  const timer = [
    "[Unit]",
    `Description=Perry Agent ${canonical} ritual timer`,
    "",
    "[Timer]",
    `OnCalendar=${onCalendar}`,
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    ""
  ].join("\n");
  return { service, timer };
}
function generateWindowsSchtasksArgs(ritual, schedule, perryBin) {
  const canonical = canonicalRitualType(ritual);
  const bin = assertSafePerryBin(perryBin);
  if (bin.includes('"')) {
    throw new Error("Invalid perryBin for Windows schtasks: double quotes are forbidden");
  }
  const spec = resolveRitualTime(canonical, schedule);
  const execPath = isJsScriptPath(bin) ? assertSafePerryBin(process.execPath) : null;
  if (execPath && execPath.includes('"')) {
    throw new Error("Invalid process.execPath for Windows schtasks: double quotes are forbidden");
  }
  const taskRun = execPath ? `"${execPath}" "${bin}" run-ritual ${canonical}` : `"${bin}" run-ritual ${canonical}`;
  const base = [
    "/Create",
    "/F",
    "/TN",
    `PerryAgent\\${canonical}`,
    "/TR",
    taskRun
  ];
  if (spec.kind === "daily") {
    return [...base, "/SC", "DAILY", "/ST", spec.time.text];
  }
  if (spec.kind === "weekly") {
    return [...base, "/SC", "WEEKLY", "/D", WEEKDAYS_WIN[spec.weekday], "/ST", spec.time.text];
  }
  return [...base, "/SC", "HOURLY", "/MO", "1"];
}
var RITUAL_DISPLAY_NAMES = {
  morning: "Perry: Morning Focus",
  evening: "Perry: Evening Check-In",
  weekly: "Perry: Weekly Review",
  reminders: "Perry: Reminders"
};
var RITUAL_DESCRIPTIONS = {
  morning: "Daily morning Chief-of-Staff focus briefing with calm mobile-first priorities.",
  evening: "Daily evening partner check-in to close loops and prep tomorrow calmly.",
  weekly: "Weekly review of goals, habits, drift, and next week's focus.",
  reminders: "Hourly reminder check that stays silent when nothing is due."
};
function generateAntigravitySidecar(ritual, schedule, timezone, workspaceDir) {
  const canonical = canonicalRitualType(ritual);
  const tz = assertValidTimezone2(timezone);
  const spec = resolveRitualTime(canonical, schedule);
  let cronExpr;
  if (spec.kind === "daily") {
    cronExpr = `${spec.time.minute} ${spec.time.hour} * * *`;
  } else if (spec.kind === "weekly") {
    cronExpr = `${spec.time.minute} ${spec.time.hour} * * ${spec.weekday}`;
  } else {
    cronExpr = "0 * * * *";
  }
  const quietStart = parseTime(schedule.quiet_hours_start, "quiet_hours_start").text;
  const quietEnd = parseTime(schedule.quiet_hours_end, "quiet_hours_end").text;
  const grantSet = /* @__PURE__ */ new Set();
  for (const rawTool of buildHeadlessAllowlist(schedule.approved_background_connectors)) {
    const formatted = formatAntigravityAccessGrant(rawTool);
    if (formatted !== null) {
      grantSet.add(formatted);
    }
  }
  const accessGrants = [...grantSet];
  const quietRule = `Respect quiet hours (${quietStart}-${quietEnd} ${tz}) and do not send notifications during quiet hours.`;
  const silenceRule = canonical === "reminders" ? " Follow the silence rule: if there are zero due/overdue tasks and zero pending approvals, stay silent and do not notify." : "";
  const prompt = [
    `Run the Perry "${canonical}" ritual.`,
    `First check perry_schedule (list_runs) for local_date in ${tz} to avoid duplicate runs.`,
    `${quietRule}${silenceRule}`,
    "Call perry_session_briefing and deliver a warm, mobile-first Chief-of-Staff and partner note (1-4 live sentences plus optional 3-5 short bullets, zero plumbing jargon).",
    'Then call perry_schedule (record_run) with status: "completed" so missed_rituals does not falsely re-trigger in chat.'
  ].join(" ");
  const agentPermissions = {
    ...workspaceDir && workspaceDir.trim().length > 0 ? { workspace_uris: [pathToFileURL2(path5.resolve(workspaceDir)).href] } : {},
    access_grants: accessGrants
  };
  return {
    builtin: "schedule",
    display_name: RITUAL_DISPLAY_NAMES[canonical],
    description: RITUAL_DESCRIPTIONS[canonical],
    restart_policy: "always",
    args: [
      `CRON_TZ=${tz} ${cronExpr}`,
      "agentapi",
      "new-conversation",
      "--model=flash_lite",
      "--",
      prompt
    ],
    agent_permissions: agentPermissions
  };
}
function validateScheduleConfig(schedule, effectiveTz) {
  const tz = assertValidTimezone2(effectiveTz);
  parseTime(schedule.morning_time, "morning_time");
  parseTime(schedule.evening_time, "evening_time");
  parseTime(schedule.weekly_time, "weekly_time");
  parseTime(schedule.quiet_hours_start, "quiet_hours_start");
  parseTime(schedule.quiet_hours_end, "quiet_hours_end");
  assertValidWeeklyDay(schedule.weekly_day);
  return tz;
}
async function applyLocalSchedules(store, opts) {
  const { platform } = opts;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error(`Unsupported scheduler platform: ${platform}`);
  }
  const perryBin = assertSafePerryBin(
    opts.perryBin ?? await resolveDefaultPerryBin(platform)
  );
  if (!isAbsolutePerryBin(perryBin, platform)) {
    throw new Error(
      `Invalid perryBin for ${platform}: expected an absolute path`
    );
  }
  if (platform === "win32" && perryBin.includes('"')) {
    throw new Error("Invalid perryBin for Windows schtasks: double quotes are forbidden");
  }
  const [schedule, profileTz] = await Promise.all([
    readScheduleConfig(store),
    readProfileTimezone(store)
  ]);
  const timezone = validateScheduleConfig(
    schedule,
    profileTz?.trim() || schedule.timezone
  );
  const uniqueRituals = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawRitual of schedule.enabled_rituals) {
    const canonical = canonicalRitualType(rawRitual);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      uniqueRituals.push(canonical);
    }
  }
  const root = opts.configRoot ? path5.resolve(opts.configRoot) : os4.homedir();
  const artifacts = [];
  const schtasksArgsList = [];
  for (const ritual of uniqueRituals) {
    if (platform === "darwin") {
      artifacts.push({
        targetPath: path5.join(root, "Library", "LaunchAgents", `io.perry-agent.${ritual}.plist`),
        content: generateLaunchdPlist(ritual, schedule, perryBin)
      });
    } else if (platform === "linux") {
      const units = generateSystemdUnits(ritual, schedule, perryBin);
      const systemdDir = path5.join(root, ".config", "systemd", "user");
      artifacts.push(
        {
          targetPath: path5.join(systemdDir, `perry-agent-${ritual}.service`),
          content: units.service
        },
        {
          targetPath: path5.join(systemdDir, `perry-agent-${ritual}.timer`),
          content: units.timer
        }
      );
    } else {
      const args = generateWindowsSchtasksArgs(ritual, schedule, perryBin);
      schtasksArgsList.push(args);
      artifacts.push({
        targetPath: path5.join(root, ".perry-agent", "schedules", `perry-agent-${ritual}.schtasks.json`),
        content: `${JSON.stringify({ args }, null, 2)}
`
      });
    }
    if (ritual !== "reminders") {
      const sidecar = generateAntigravitySidecar(
        ritual,
        schedule,
        timezone,
        opts.workspaceDir
      );
      artifacts.push({
        targetPath: path5.join(root, ".gemini", "config", "sidecars", `perry-agent-${ritual}`, "sidecar.json"),
        content: `${JSON.stringify(sidecar, null, 2)}
`
      });
    }
  }
  const watchersSidecarPath = path5.join(
    root,
    ".gemini",
    "config",
    "sidecars",
    "perry-agent-watchers",
    "sidecar.json"
  );
  assertInsideDir2(root, watchersSidecarPath);
  const enabledWatchers = await new WatcherManager(
    store,
    new TrustManager(store)
  ).list({ enabled_only: true });
  if (enabledWatchers.length > 0) {
    const watchersSidecar = generateAntigravityWatchersSidecar(
      enabledWatchers,
      schedule,
      timezone,
      opts.workspaceDir,
      { perryBin }
    );
    artifacts.push({
      targetPath: watchersSidecarPath,
      content: `${JSON.stringify(watchersSidecar, null, 2)}
`
    });
  }
  for (const artifact of artifacts) {
    assertInsideDir2(root, artifact.targetPath);
  }
  const applied = artifacts.map((artifact) => artifact.targetPath);
  if (opts.dryRun) {
    return { applied };
  }
  for (const artifact of artifacts) {
    await writeFileAtomic2(artifact.targetPath, artifact.content);
  }
  if (enabledWatchers.length === 0) {
    await unlink5(watchersSidecarPath).catch((err) => {
      if (!isEnoentErr(err)) throw err;
    });
    await rmdir(path5.dirname(watchersSidecarPath)).catch((err) => {
      const code = err.code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") throw err;
    });
  }
  if (!opts.configRoot && platform === process.platform) {
    if (platform === "darwin") {
      for (const ritual of uniqueRituals) {
        const plistPath = path5.join(
          root,
          "Library",
          "LaunchAgents",
          `io.perry-agent.${ritual}.plist`
        );
        await execFileAsync2("launchctl", ["unload", plistPath]).catch(() => {
        });
        await execFileAsync2("launchctl", ["load", "-w", plistPath]);
      }
    } else if (platform === "linux") {
      await execFileAsync2("systemctl", ["--user", "daemon-reload"]);
      for (const ritual of uniqueRituals) {
        await execFileAsync2("systemctl", [
          "--user",
          "enable",
          "--now",
          `perry-agent-${ritual}.timer`
        ]);
      }
    } else {
      for (const args of schtasksArgsList) {
        await execFileAsync2("schtasks", args);
      }
    }
  }
  return { applied };
}
function isEnoentErr(err) {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
var LAUNCHD_PLIST_RE = /^io\.perry-agent\.[A-Za-z0-9_-]+\.plist$/;
var SYSTEMD_UNIT_RE = /^perry-agent-[A-Za-z0-9_-]+\.(service|timer)$/;
var SCHTASKS_SPEC_RE = /^perry-agent-([A-Za-z0-9_-]+)\.schtasks\.json$/;
async function removeLocalSchedules(opts) {
  const { platform } = opts;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    return { removed: [] };
  }
  const root = opts.homeDir ? path5.resolve(opts.homeDir) : os4.homedir();
  const isRealHome = path5.resolve(root) === path5.resolve(os4.homedir());
  const runOsCommands = !opts.dryRun && platform === process.platform && isRealHome;
  const removed = [];
  const targetDir = platform === "darwin" ? path5.join(root, "Library", "LaunchAgents") : platform === "linux" ? path5.join(root, ".config", "systemd", "user") : path5.join(root, ".perry-agent", "schedules");
  let entries;
  try {
    entries = await readdir3(targetDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoentErr(err)) return { removed };
    throw err;
  }
  const matchedNames = entries.map((entry) => entry.name).filter(
    (name) => platform === "darwin" ? LAUNCHD_PLIST_RE.test(name) : platform === "linux" ? SYSTEMD_UNIT_RE.test(name) : SCHTASKS_SPEC_RE.test(name)
  ).sort();
  for (const name of matchedNames) {
    const filePath = path5.join(targetDir, name);
    assertInsideDir2(targetDir, filePath);
    let st;
    try {
      st = await lstat5(filePath);
    } catch (err) {
      if (isEnoentErr(err)) continue;
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (runOsCommands) {
      if (platform === "darwin") {
        await execFileAsync2("launchctl", ["unload", filePath]).catch(() => {
        });
      } else if (platform === "linux" && name.endsWith(".timer")) {
        await execFileAsync2("systemctl", ["--user", "disable", "--now", name]).catch(
          () => {
          }
        );
      } else if (platform === "win32") {
        const match = SCHTASKS_SPEC_RE.exec(name);
        if (match) {
          await execFileAsync2("schtasks", [
            "/Delete",
            "/F",
            "/TN",
            `PerryAgent\\${match[1]}`
          ]).catch(() => {
          });
        }
      }
    }
    if (!opts.dryRun) {
      await unlink5(filePath).catch((err) => {
        if (!isEnoentErr(err)) throw err;
      });
    }
    removed.push(filePath);
  }
  if (runOsCommands && platform === "linux" && removed.length > 0) {
    await execFileAsync2("systemctl", ["--user", "daemon-reload"]).catch(() => {
    });
  }
  return { removed };
}

// src/vault/crypto.ts
import {
  createCipheriv,
  createDecipheriv,
  randomBytes as randomBytes5,
  scryptSync,
  timingSafeEqual
} from "node:crypto";
var KEY_PREFIX = "perry_v1_";
var KEY_REGEX = /^perry_v1_[A-Za-z0-9_-]{43}$/;
var KEY_BYTES = 32;
var ENVELOPE_VERSION = 1;
var IV_BYTES = 12;
var AUTH_TAG_BYTES = 16;
var HEADER_BYTES = 1 + IV_BYTES + AUTH_TAG_BYTES;
var KEYCHECK_AAD = "perry-vault|keycheck|1";
var KEYCHECK_PLAINTEXT = Buffer.from("perry-vault-keycheck-v1", "utf8");
var MAX_WRAP_HEADER_BYTES = 16 * 1024;
var SCRYPT_MAXMEM = 256 * 1024 * 1024;
var MAX_SCRYPT_WORK = 1048576 * 4;
var DEFAULT_SCRYPT_PARAMS = {
  N: 131072,
  r: 8,
  p: 1
};
function assertKeyLength(key) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`Invalid master key length: expected ${KEY_BYTES} bytes`);
  }
}
function generateMasterKey() {
  return `${KEY_PREFIX}${randomBytes5(KEY_BYTES).toString("base64url")}`;
}
function parseMasterKey(encoded) {
  if (typeof encoded !== "string" || !KEY_REGEX.test(encoded)) {
    throw new Error(
      `Invalid master key format: expected ${KEY_PREFIX}<43 base64url chars>`
    );
  }
  const raw = encoded.slice(KEY_PREFIX.length);
  const key = Buffer.from(raw, "base64url");
  if (key.length !== KEY_BYTES || key.toString("base64url") !== raw) {
    throw new Error("Invalid master key encoding");
  }
  return key;
}
function encryptEnvelope(key, plaintext, aad) {
  assertKeyLength(key);
  const iv = randomBytes5(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), iv, authTag, ciphertext]);
}
function decryptEnvelope(key, ciphertext, aad) {
  assertKeyLength(key);
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length < HEADER_BYTES) {
    throw new Error("Invalid encrypted envelope: truncated data");
  }
  if (ciphertext[0] !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported envelope version: ${ciphertext[0]}`);
  }
  const iv = ciphertext.subarray(1, 1 + IV_BYTES);
  const authTag = ciphertext.subarray(1 + IV_BYTES, HEADER_BYTES);
  const body = ciphertext.subarray(HEADER_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}
function createKeyCheck(key) {
  return encryptEnvelope(key, KEYCHECK_PLAINTEXT, KEYCHECK_AAD);
}
function verifyKeyCheck(key, blob) {
  try {
    const plaintext = decryptEnvelope(key, blob, KEYCHECK_AAD);
    return plaintext.length === KEYCHECK_PLAINTEXT.length && timingSafeEqual(plaintext, KEYCHECK_PLAINTEXT);
  } catch {
    return false;
  }
}

// src/vault/keychain.ts
import { execFile as execFile4 } from "node:child_process";
import { constants as fsConstants4 } from "node:fs";
import { access as access4, unlink as unlink7 } from "node:fs/promises";
import os6 from "node:os";
import path7 from "node:path";

// src/vault/unlock-agent.ts
import { chmod, lstat as lstat6, mkdir as mkdir6, unlink as unlink6 } from "node:fs/promises";
import net from "node:net";
import os5 from "node:os";
import path6 from "node:path";
var DEFAULT_TTL_MS = 8 * 60 * 60 * 1e3;
var MAX_TTL_MS = 2147483647;
var REQUEST_TIMEOUT_MS = 500;
var PROBE_TIMEOUT_MS = 200;
var MAX_REQUEST_BYTES = 64;
var MAX_RESPONSE_BYTES = 256;
function isNamedPipe(socketPath) {
  return socketPath.startsWith("\\\\.\\pipe\\");
}
function isErrno3(err, code) {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}
function defaultUnlockSocketPath(env = process.env) {
  if (process.platform === "win32") {
    const user = (env.USERNAME || "user").replace(/[^A-Za-z0-9_-]/g, "_");
    return `\\\\.\\pipe\\perry-agent-unlock-${user}`;
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.length > 0 && path6.isAbsolute(env.XDG_RUNTIME_DIR)) {
    return path6.join(env.XDG_RUNTIME_DIR, "perry-agent", "unlock.sock");
  }
  return path6.join(os5.tmpdir(), `perry-agent-${uid}`, "unlock.sock");
}
function canConnect(socketPath, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection(socketPath);
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
async function prepareSocketPath(socketPath) {
  if (isNamedPipe(socketPath)) return;
  const parentDir = path6.dirname(socketPath);
  await mkdir6(parentDir, { recursive: true, mode: 448 });
  const parentStat = await lstat6(parentDir);
  if (!parentStat.isDirectory()) {
    throw new Error(`Unlock agent socket parent path is not a real directory: ${parentDir}`);
  }
  if (typeof process.getuid === "function" && parentStat.uid !== process.getuid()) {
    throw new Error(`Unlock agent socket parent directory is not owned by current user: ${parentDir}`);
  }
  if (process.platform !== "win32" && (parentStat.mode & 63) !== 0) {
    throw new Error(
      `Unlock agent socket parent directory must not be accessible to group/others: ${parentDir}`
    );
  }
  let existing;
  try {
    existing = await lstat6(socketPath);
  } catch (err) {
    if (isErrno3(err, "ENOENT")) return;
    throw err;
  }
  if (!existing.isSocket()) {
    throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`);
  }
  if (await canConnect(socketPath, PROBE_TIMEOUT_MS)) {
    throw new Error(`Unlock agent is already listening on ${socketPath}`);
  }
  await unlink6(socketPath);
}
async function startUnlockAgent(masterKey, opts) {
  let keyBuf = parseMasterKey(masterKey);
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    keyBuf.fill(0);
    throw new Error("Unlock agent TTL must be a positive finite number of milliseconds");
  }
  if (ttlMs > MAX_TTL_MS) {
    keyBuf.fill(0);
    throw new Error(
      `Unlock agent TTL exceeds maximum supported timer delay (${MAX_TTL_MS} ms)`
    );
  }
  const socketPath = opts?.socketPath ?? defaultUnlockSocketPath();
  try {
    await prepareSocketPath(socketPath);
  } catch (err) {
    keyBuf.fill(0);
    throw err;
  }
  const clients = /* @__PURE__ */ new Set();
  const server = net.createServer((socket) => {
    clients.add(socket);
    let requestBuf = "";
    let responded = false;
    const respondOnce = (payload) => {
      if (responded) return;
      responded = true;
      if (payload !== void 0) {
        socket.end(payload);
      } else {
        socket.end();
      }
    };
    socket.setTimeout(REQUEST_TIMEOUT_MS, () => {
      socket.destroy();
    });
    socket.on("error", () => {
    });
    socket.on("close", () => {
      clients.delete(socket);
    });
    socket.on("data", (chunk) => {
      if (responded) return;
      requestBuf += chunk.toString("utf8");
      if (Buffer.byteLength(requestBuf, "utf8") > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      const newlineIdx = requestBuf.indexOf("\n");
      if (newlineIdx !== -1) {
        const cmd = requestBuf.slice(0, newlineIdx).trim();
        if (cmd === "GET" && keyBuf !== null) {
          respondOnce(`${KEY_PREFIX}${keyBuf.toString("base64url")}
`);
        } else {
          respondOnce();
        }
      }
    });
    socket.on("end", () => {
      if (responded) return;
      if (requestBuf.trim() === "GET" && keyBuf !== null) {
        respondOnce(`${KEY_PREFIX}${keyBuf.toString("base64url")}
`);
      } else {
        respondOnce();
      }
    });
  });
  let closePromise = null;
  let timer = null;
  let didListen = false;
  const close = () => {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      try {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (keyBuf !== null) {
          keyBuf.fill(0);
          keyBuf = null;
        }
        for (const client of clients) {
          client.destroy();
        }
        clients.clear();
        if (didListen) {
          didListen = false;
          await new Promise((resolve) => {
            server.close(() => resolve());
          });
          if (!isNamedPipe(socketPath)) {
            await unlink6(socketPath).catch((err) => {
              if (!isErrno3(err, "ENOENT")) throw err;
            });
          }
        }
      } finally {
        opts?.onClose?.();
      }
    })();
    return closePromise;
  };
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once("error", onError);
      server.listen(socketPath, () => {
        server.removeListener("error", onError);
        didListen = true;
        resolve();
      });
    });
    if (!isNamedPipe(socketPath)) {
      await chmod(socketPath, 384);
    }
  } catch (err) {
    await close().catch(() => {
    });
    throw err;
  }
  timer = setTimeout(() => {
    void close().catch(() => {
    });
  }, ttlMs);
  timer.unref();
  return { socketPath, close };
}
function queryUnlockAgent(socketPath, opts) {
  if (!socketPath) return Promise.resolve(null);
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let responseBuf = "";
    const socket = net.createConnection(socketPath);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.once("error", () => finish(null));
    socket.once("connect", () => {
      socket.write("GET\n");
    });
    socket.on("data", (chunk) => {
      responseBuf += chunk.toString("utf8");
      if (Buffer.byteLength(responseBuf, "utf8") > MAX_RESPONSE_BYTES) {
        finish(null);
        return;
      }
      const newlineIdx = responseBuf.indexOf("\n");
      if (newlineIdx !== -1) {
        const line = responseBuf.slice(0, newlineIdx).trim();
        finish(line.length > 0 ? line : null);
      }
    });
    socket.once("end", () => {
      const trimmed = responseBuf.trim();
      finish(trimmed.length > 0 ? trimmed : null);
    });
  });
}

// src/vault/keychain.ts
var SERVICE_NAME = "perry-agent";
var ACCOUNT_NAME = "master-key";
var EXEC_TIMEOUT_MS = 1e4;
var EXEC_MAX_BUFFER = 64 * 1024;
var MACOS_SECURITY_BIN = "/usr/bin/security";
function execFileSafe(file, args, opts) {
  return new Promise((resolve) => {
    const child = execFile4(
      file,
      args,
      {
        env: opts?.env ?? process.env,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        const execErr = err;
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          code: execErr.code ?? null
        });
      }
    );
    if (opts?.input !== void 0 && child.stdin) {
      child.stdin.on("error", () => {
      });
      child.stdin.end(opts.input, "utf8");
    }
  });
}
async function isExecutable(filePath) {
  try {
    await access4(filePath, fsConstants4.X_OK);
    return true;
  } catch {
    return false;
  }
}
async function findExecutable(name, env = process.env) {
  const pathVar = env.PATH ?? env.Path ?? "";
  const dirs = pathVar.split(path7.delimiter).filter((d) => d.length > 0);
  for (const dir of dirs) {
    if (await isExecutable(path7.join(dir, name))) return true;
  }
  return false;
}
function splitCommandArgs(command, platform = process.platform) {
  const args = [];
  let current = "";
  let inToken = false;
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && platform !== "win32") {
        if (i + 1 >= command.length) {
          throw new Error("PERRY_AGENT_KEY_CMD has a trailing escape character");
        }
        const next = command[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }
    if (ch === "\\" && platform !== "win32") {
      if (i + 1 >= command.length) {
        throw new Error("PERRY_AGENT_KEY_CMD has a trailing escape character");
      }
      inToken = true;
      current += command[++i];
      continue;
    }
    inToken = true;
    current += ch;
  }
  if (quote !== null) {
    throw new Error("PERRY_AGENT_KEY_CMD contains an unmatched quote");
  }
  if (inToken) {
    args.push(current);
  }
  if (args.length === 0) {
    throw new Error("PERRY_AGENT_KEY_CMD must specify an executable command");
  }
  return args;
}
function validateResolvedKey(raw, sourceLabel) {
  try {
    return parseMasterKey(raw);
  } catch {
    throw new Error(
      `Invalid master key from ${sourceLabel}: expected ${KEY_PREFIX}<43 base64url chars>`
    );
  }
}
function createMacOSKeychain(env = process.env) {
  return {
    isAvailable: () => isExecutable(MACOS_SECURITY_BIN),
    async get() {
      const res = await execFileSafe(
        MACOS_SECURITY_BIN,
        [
          "find-generic-password",
          "-s",
          SERVICE_NAME,
          "-a",
          ACCOUNT_NAME,
          "-w"
        ],
        { env }
      );
      if (res.code === 44) return null;
      if (res.code !== 0) {
        throw new Error(`Failed to read master key from macOS Keychain (code: ${String(res.code)})`);
      }
      const value = res.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    },
    async set(key) {
      parseMasterKey(key);
      const res = await execFileSafe(MACOS_SECURITY_BIN, ["-i"], {
        env,
        input: `add-generic-password -U -s ${SERVICE_NAME} -a ${ACCOUNT_NAME} -w ${key}
`
      });
      if (res.code !== 0 || res.stderr.trim().length > 0) {
        throw new Error(`Failed to store master key in macOS Keychain (code: ${String(res.code)})`);
      }
    },
    async delete() {
      const res = await execFileSafe(
        MACOS_SECURITY_BIN,
        [
          "delete-generic-password",
          "-s",
          SERVICE_NAME,
          "-a",
          ACCOUNT_NAME
        ],
        { env }
      );
      if (res.code !== 0 && res.code !== 44) {
        throw new Error(`Failed to delete master key from macOS Keychain (code: ${String(res.code)})`);
      }
    }
  };
}
function createLinuxKeychain(env = process.env) {
  return {
    isAvailable: () => findExecutable("secret-tool", env),
    async get() {
      const res = await execFileSafe(
        "secret-tool",
        [
          "lookup",
          "service",
          SERVICE_NAME,
          "account",
          ACCOUNT_NAME
        ],
        { env }
      );
      if (res.code === 1 && res.stdout.length === 0) return null;
      if (res.code !== 0) {
        throw new Error(`Failed to read master key from secret-tool (code: ${String(res.code)})`);
      }
      const value = res.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    },
    async set(key) {
      parseMasterKey(key);
      const res = await execFileSafe(
        "secret-tool",
        [
          "store",
          "--label=perry-agent master key",
          "service",
          SERVICE_NAME,
          "account",
          ACCOUNT_NAME
        ],
        { env, input: key }
      );
      if (res.code !== 0) {
        throw new Error(`Failed to store master key in secret-tool (code: ${String(res.code)})`);
      }
    },
    async delete() {
      const res = await execFileSafe(
        "secret-tool",
        [
          "clear",
          "service",
          SERVICE_NAME,
          "account",
          ACCOUNT_NAME
        ],
        { env }
      );
      if (res.code !== 0 && res.code !== 1) {
        throw new Error(`Failed to delete master key from secret-tool (code: ${String(res.code)})`);
      }
    }
  };
}
function createWindowsKeychain(env = process.env) {
  const localAppData = env.LOCALAPPDATA || path7.join(os6.homedir(), "AppData", "Local");
  const dpapiPath = path7.join(localAppData, SERVICE_NAME, "key.dpapi");
  const systemRoot = env.SystemRoot || "C:\\Windows";
  const defaultPs = path7.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const resolvePowerShell = async () => {
    if (await isExecutable(defaultPs)) return defaultPs;
    if (await findExecutable("pwsh.exe", env)) return "pwsh.exe";
    if (await findExecutable("powershell.exe", env)) return "powershell.exe";
    return null;
  };
  return {
    async isAvailable() {
      return await resolvePowerShell() !== null;
    },
    async get() {
      const ps = await resolvePowerShell();
      if (!ps) return null;
      const script = [
        "$p = $env:PERRY_DPAPI_PATH",
        "if (-not (Test-Path -LiteralPath $p)) { exit 0 }",
        "Add-Type -AssemblyName System.Security",
        "$enc = [System.IO.File]::ReadAllBytes($p)",
        "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))"
      ].join("; ");
      const res = await execFileSafe(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { env: { ...env, PERRY_DPAPI_PATH: dpapiPath } }
      );
      if (res.code !== 0) {
        throw new Error(`Failed to read master key from Windows DPAPI store (code: ${String(res.code)})`);
      }
      const value = res.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    },
    async set(key) {
      parseMasterKey(key);
      const ps = await resolvePowerShell();
      if (!ps) {
        throw new Error("PowerShell is not available for Windows DPAPI keychain storage");
      }
      const script = [
        "$p = $env:PERRY_DPAPI_PATH",
        "$k = [Console]::In.ReadLine()",
        "if ([string]::IsNullOrEmpty($k)) { exit 1 }",
        "$dir = Split-Path -Parent $p",
        "if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }",
        "Add-Type -AssemblyName System.Security",
        "$bytes = [System.Text.Encoding]::UTF8.GetBytes($k)",
        "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "$tmp = $p + '.tmp.' + $PID + '.' + [System.Guid]::NewGuid().ToString('N')",
        "try { [System.IO.File]::WriteAllBytes($tmp, $enc); Move-Item -LiteralPath $tmp -Destination $p -Force } finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } }"
      ].join("; ");
      const res = await execFileSafe(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { input: `${key}
`, env: { ...env, PERRY_DPAPI_PATH: dpapiPath } }
      );
      if (res.code !== 0) {
        throw new Error(`Failed to store master key in Windows DPAPI store (code: ${String(res.code)})`);
      }
    },
    async delete() {
      await unlink7(dpapiPath).catch((err) => {
        if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
          return;
        }
        throw err;
      });
    }
  };
}
function createPlatformKeychain(platform = process.platform, env = process.env) {
  if (platform === "darwin") return createMacOSKeychain(env);
  if (platform === "linux") return createLinuxKeychain(env);
  if (platform === "win32") return createWindowsKeychain(env);
  return {
    isAvailable: async () => false,
    get: async () => null,
    set: async () => {
      throw new Error(`OS keychain backend is not supported on platform: ${platform}`);
    },
    delete: async () => {
      throw new Error(`OS keychain backend is not supported on platform: ${platform}`);
    }
  };
}
async function resolveMasterKey(opts) {
  const env = opts?.env ?? process.env;
  const envKey = env.PERRY_VAULT_KEY;
  if (typeof envKey === "string" && envKey.length > 0) {
    return {
      key: validateResolvedKey(envKey, "PERRY_VAULT_KEY"),
      source: "env"
    };
  }
  const socketPath = opts?.socketPath ?? defaultUnlockSocketPath(env);
  const agentKey = await queryUnlockAgent(socketPath);
  if (agentKey !== null) {
    return {
      key: validateResolvedKey(agentKey, "unlock-agent"),
      source: "unlock-agent"
    };
  }
  const keychain = opts?.keychain ?? createPlatformKeychain(process.platform, env);
  if (await keychain.isAvailable()) {
    const keychainKey = await keychain.get();
    if (keychainKey !== null && keychainKey.length > 0) {
      return {
        key: validateResolvedKey(keychainKey, "keychain"),
        source: "keychain"
      };
    }
  }
  const keyCmd = env.PERRY_AGENT_KEY_CMD;
  if (typeof keyCmd === "string" && keyCmd.length > 0) {
    const argv = splitCommandArgs(keyCmd);
    const res = await execFileSafe(argv[0], argv.slice(1), { env });
    if (res.code !== 0) {
      throw new Error(
        `PERRY_AGENT_KEY_CMD failed (code: ${String(res.code)}); output suppressed to prevent secret leaks`
      );
    }
    const output = res.stdout.replace(/\r?\n$/, "");
    if (output.length === 0) {
      throw new Error("PERRY_AGENT_KEY_CMD returned empty output");
    }
    return {
      key: validateResolvedKey(output, "PERRY_AGENT_KEY_CMD"),
      source: "key-cmd"
    };
  }
  throw new Error(
    "No perry-agent master key found. Configure one of: PERRY_VAULT_KEY env var, `perry unlock` RAM unlock agent, OS keychain, or PERRY_AGENT_KEY_CMD."
  );
}

// src/vault/store.ts
import { randomBytes as randomBytes6, randomUUID as randomUUID4 } from "node:crypto";
import { constants as fsConstants5 } from "node:fs";
import {
  lstat as lstat7,
  mkdir as mkdir7,
  open as open6,
  readdir as readdir4,
  realpath,
  rename as rename5,
  unlink as unlink8
} from "node:fs/promises";
import path8 from "node:path";
var SCHEMA_VER = 1;
var KEY_BYTES2 = 32;
var VALID_KINDS = new Set(RECORD_KINDS);
var STAT_CONCURRENCY = 16;
var MAX_CONCURRENT_RETRIES = 2;
var DAY_MS3 = 24 * 60 * 60 * 1e3;
var WATCHER_HASH_LIMIT2 = 500;
var WATCHER_DEFERRED_ALERT_LIMIT2 = 50;
var ConcurrentModificationError = class extends Error {
  constructor() {
    super("Vault files changed concurrently during read");
    this.name = "ConcurrentModificationError";
  }
};
async function mapWithConcurrency(items, limit, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await fn(items[index]);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return results;
}
var VaultKeyMismatchError = class extends Error {
  constructor(message = "Vault key does not match vault/keycheck.enc") {
    super(message);
    this.name = "VaultKeyMismatchError";
  }
};
var VaultIntegrityError = class extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "VaultIntegrityError";
  }
};
function compareLex2(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function isPlainObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isUnsafeKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}
function isFieldMergeKind(kind) {
  return kind === "profile" || kind === "onboarding";
}
function assertRecordKind(kind) {
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Invalid record kind: ${kind}`);
  }
}
function assertSafeSegment(value, label) {
  if (typeof value !== "string" || value.trim().length === 0 || value === "." || value.includes("..") || value.includes("/") || value.includes("\\") || value.includes("\0")) {
    throw new Error(`Invalid ${label}: unsafe path segment`);
  }
  return value;
}
function assertInsideDir3(baseDir, targetPath) {
  const resolvedBase = path8.resolve(baseDir);
  const resolvedTarget = path8.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path8.sep)) {
    throw new Error("Resolved path escapes vault directory");
  }
}
function makeRevisionFilename(timestampMs) {
  const ts = String(Math.max(0, Math.trunc(timestampMs))).padStart(13, "0");
  const rand = randomBytes6(4).toString("hex");
  return `${ts}-${rand}.enc`;
}
function isEnoent3(err) {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
function isErrno4(err, code) {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}
async function assertRealDir(dirPath, baseReal) {
  const st = await lstat7(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VaultIntegrityError(`Refusing symlink or non-directory in vault: ${dirPath}`);
  }
  const realDir = await realpath(dirPath);
  if (baseReal !== void 0) {
    assertInsideDir3(baseReal, realDir);
  }
  return realDir;
}
async function ensureSafeSubdir(vaultDir, baseDir, segments) {
  const vaultReal = await assertRealDir(vaultDir);
  try {
    await mkdir7(baseDir);
  } catch (err) {
    if (!isErrno4(err, "EEXIST")) throw err;
  }
  const baseReal = await assertRealDir(baseDir, vaultReal);
  let current = baseDir;
  for (const segment of segments) {
    current = path8.join(current, segment);
    assertInsideDir3(baseDir, current);
    try {
      await mkdir7(current);
    } catch (err) {
      if (!isErrno4(err, "EEXIST")) throw err;
    }
    await assertRealDir(current, baseReal);
  }
  return current;
}
async function readFileNoSymlink(filePath, expectedParentReal) {
  const st = await lstat7(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VaultIntegrityError(`Refusing symlink or non-regular file in vault: ${filePath}`);
  }
  const realFile = await realpath(filePath);
  if (path8.dirname(realFile) !== expectedParentReal) {
    throw new VaultIntegrityError(`Resolved vault file escapes parent directory: ${filePath}`);
  }
  const openFlags = fsConstants5.O_RDONLY | (fsConstants5.O_NOFOLLOW ?? 0);
  let fh;
  try {
    try {
      fh = await open6(filePath, openFlags);
    } catch (err) {
      if (isErrno4(err, "ELOOP")) {
        throw new VaultIntegrityError(`Refusing symlink in vault: ${filePath}`, {
          cause: err
        });
      }
      throw err;
    }
    const fstat = await fh.stat();
    if (!fstat.isFile() || fstat.dev !== st.dev || fstat.ino !== st.ino) {
      throw new VaultIntegrityError(`Vault file changed during open: ${filePath}`);
    }
    return await fh.readFile();
  } finally {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
  }
}
async function readFileOrNull(filePath, expectedParentReal) {
  try {
    return await readFileNoSymlink(filePath, expectedParentReal);
  } catch (err) {
    if (isEnoent3(err)) return null;
    throw err;
  }
}
async function hasAnyEntries(dirPath) {
  try {
    const entries = await readdir4(dirPath);
    return entries.length > 0;
  } catch (err) {
    if (isEnoent3(err)) return false;
    throw err;
  }
}
async function writeFileAtomic3(targetPath, data) {
  const rand = randomBytes6(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh;
  try {
    fh = await open6(tmpPath, "wx", 384);
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = void 0;
    await rename5(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
    await unlink8(tmpPath).catch(() => {
    });
    throw err;
  }
}
function parseManifest(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError("Corrupted vault/manifest.json: invalid JSON", {
      cause: err
    });
  }
  if (!isPlainObject3(parsed)) {
    throw new VaultIntegrityError("Corrupted vault/manifest.json: expected object");
  }
  if (parsed.schema_ver !== SCHEMA_VER) {
    throw new VaultIntegrityError(
      `Unsupported vault schema_ver: ${String(parsed.schema_ver)}`
    );
  }
  if (typeof parsed.vault_id !== "string" || parsed.vault_id.trim().length === 0) {
    throw new VaultIntegrityError("Corrupted vault/manifest.json: invalid vault_id");
  }
  if (typeof parsed.created_at !== "string" || parsed.created_at.trim().length === 0) {
    throw new VaultIntegrityError("Corrupted vault/manifest.json: invalid created_at");
  }
  if (parsed.cipher !== "aes-256-gcm") {
    throw new VaultIntegrityError(
      `Unsupported vault cipher: ${String(parsed.cipher)}`
    );
  }
  return parsed;
}
function parseEventEnvelope(raw, expectedKind, expectedId, filename) {
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError(
      `Corrupted event payload JSON (${expectedKind}/${expectedId}/${filename})`,
      { cause: err }
    );
  }
  if (!isPlainObject3(parsed)) {
    throw new VaultIntegrityError(
      `Invalid event envelope (${expectedKind}/${expectedId}/${filename}): expected object`
    );
  }
  if (parsed.id !== expectedId) {
    throw new VaultIntegrityError(
      `Event envelope id mismatch (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.kind !== expectedKind) {
    throw new VaultIntegrityError(
      `Event envelope kind mismatch (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (typeof parsed.timestamp_ms !== "number" || !Number.isFinite(parsed.timestamp_ms)) {
    throw new VaultIntegrityError(
      `Event envelope timestamp_ms invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.schema_ver !== SCHEMA_VER) {
    throw new VaultIntegrityError(
      `Event envelope schema_ver unsupported (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.tombstone !== void 0 && typeof parsed.tombstone !== "boolean") {
    throw new VaultIntegrityError(
      `Event envelope tombstone invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.merge_fields !== void 0 && typeof parsed.merge_fields !== "boolean") {
    throw new VaultIntegrityError(
      `Event envelope merge_fields invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.reset_after_ms !== void 0 && (typeof parsed.reset_after_ms !== "number" || !Number.isFinite(parsed.reset_after_ms))) {
    throw new VaultIntegrityError(
      `Event envelope reset_after_ms invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.field_timestamps !== void 0) {
    if (!isPlainObject3(parsed.field_timestamps)) {
      throw new VaultIntegrityError(
        `Event envelope field_timestamps invalid (${expectedKind}/${expectedId}/${filename})`
      );
    }
    for (const value of Object.values(parsed.field_timestamps)) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new VaultIntegrityError(
          `Event envelope field_timestamps entry invalid (${expectedKind}/${expectedId}/${filename})`
        );
      }
    }
  }
  if (!("data" in parsed)) {
    throw new VaultIntegrityError(
      `Event envelope missing data (${expectedKind}/${expectedId}/${filename})`
    );
  }
  return parsed;
}
function parseTranscript(raw, platform, sessionId, filename) {
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError(
      `Corrupted transcript payload JSON (${platform}/${sessionId}/${filename})`,
      { cause: err }
    );
  }
  if (!isPlainObject3(parsed)) {
    throw new VaultIntegrityError(
      `Invalid transcript payload (${platform}/${sessionId}/${filename}): expected object`
    );
  }
  if (parsed.schema_ver !== 1) {
    throw new VaultIntegrityError(
      `Unsupported transcript schema_ver (${platform}/${sessionId}/${filename})`
    );
  }
  if (typeof parsed.source_platform !== "string" || parsed.source_platform.trim().length === 0 || typeof parsed.session_id !== "string" || parsed.session_id.trim().length === 0 || typeof parsed.started_at !== "string" || !Array.isArray(parsed.messages) || typeof parsed.digest !== "string") {
    throw new VaultIntegrityError(
      `Invalid transcript schema (${platform}/${sessionId}/${filename})`
    );
  }
  return parsed;
}
function compareRevision(a, b) {
  if (a.envelope.timestamp_ms !== b.envelope.timestamp_ms) {
    return a.envelope.timestamp_ms - b.envelope.timestamp_ms;
  }
  return compareLex2(a.filename, b.filename);
}
function compareDetectedAt2(a, b) {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (aFinite !== bFinite) return aFinite ? 1 : -1;
  if (aFinite && aMs !== bMs) return aMs - bMs;
  return compareLex2(a, b);
}
function pruneEventTimestamps(values) {
  if (values.size === 0) return [];
  let horizon = -Infinity;
  for (const ts of values) {
    if (ts > horizon) horizon = ts;
  }
  const kept = [];
  for (const ts of values) {
    if (horizon - ts <= DAY_MS3) {
      kept.push(ts);
    }
  }
  kept.sort((a, b) => a - b);
  return kept.length > WATCHER_HASH_LIMIT2 ? kept.slice(-WATCHER_HASH_LIMIT2) : kept;
}
function reduceWatcherStateRevisions(active, effectiveResetAfterMs) {
  const latest = active[active.length - 1];
  const latestData = latest.envelope.data;
  let maxTs = latest.envelope.timestamp_ms;
  for (const rev of active) {
    if (rev.envelope.timestamp_ms > maxTs) {
      maxTs = rev.envelope.timestamp_ms;
    }
  }
  const seenSet = /* @__PURE__ */ new Set();
  const ackedSet = /* @__PURE__ */ new Set();
  const actionTsSet = /* @__PURE__ */ new Set();
  const notificationTsSet = /* @__PURE__ */ new Set();
  const alertMap = /* @__PURE__ */ new Map();
  for (const rev of active) {
    if (!isPlainObject3(rev.envelope.data)) continue;
    const data = rev.envelope.data;
    if (Array.isArray(data.seen_hashes)) {
      for (const hash of data.seen_hashes) {
        if (typeof hash !== "string") continue;
        if (seenSet.has(hash)) seenSet.delete(hash);
        seenSet.add(hash);
      }
    }
    if (Array.isArray(data.acked_deferred_hashes)) {
      for (const hash of data.acked_deferred_hashes) {
        if (typeof hash !== "string") continue;
        if (ackedSet.has(hash)) ackedSet.delete(hash);
        ackedSet.add(hash);
      }
    }
    if (Array.isArray(data.recent_action_timestamps_ms)) {
      for (const ts of data.recent_action_timestamps_ms) {
        if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0 && ts <= maxTs) {
          actionTsSet.add(ts);
        }
      }
    }
    if (Array.isArray(data.recent_notification_timestamps_ms)) {
      for (const ts of data.recent_notification_timestamps_ms) {
        if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0 && ts <= maxTs) {
          notificationTsSet.add(ts);
        }
      }
    }
    if (Array.isArray(data.deferred_alerts)) {
      for (const alert of data.deferred_alerts) {
        if (!isPlainObject3(alert) || typeof alert.item_hash !== "string" || typeof alert.detected_at !== "string") {
          continue;
        }
        const existing = alertMap.get(alert.item_hash);
        if (!existing || compareDetectedAt2(alert.detected_at, existing.detected_at) >= 0) {
          alertMap.set(alert.item_hash, alert);
        }
      }
    }
  }
  const seenHashes = [...seenSet].slice(-WATCHER_HASH_LIMIT2);
  const ackedDeferredHashes = [...ackedSet].slice(-WATCHER_HASH_LIMIT2);
  const recentActionTimestampsMs = pruneEventTimestamps(actionTsSet);
  const recentNotificationTimestampsMs = pruneEventTimestamps(notificationTsSet);
  const deferredAlerts = [...alertMap.values()].filter((alert) => !ackedSet.has(alert.item_hash)).sort((a, b) => {
    const cmp = compareDetectedAt2(a.detected_at, b.detected_at);
    if (cmp !== 0) return cmp;
    return compareLex2(a.item_hash, b.item_hash);
  }).slice(-WATCHER_DEFERRED_ALERT_LIMIT2);
  const mergedData = {
    watcher_id: latestData.watcher_id,
    ...latestData.last_checked_at !== void 0 ? { last_checked_at: latestData.last_checked_at } : {},
    last_status: latestData.last_status,
    seen_hashes: seenHashes,
    acked_deferred_hashes: ackedDeferredHashes,
    deferred_alerts: deferredAlerts,
    recent_action_timestamps_ms: recentActionTimestampsMs,
    recent_notification_timestamps_ms: recentNotificationTimestampsMs,
    ...latestData.last_error !== void 0 ? { last_error: latestData.last_error } : {}
  };
  const merged = {
    id: latest.envelope.id,
    kind: "watcher_state",
    timestamp_ms: maxTs,
    schema_ver: SCHEMA_VER,
    data: mergedData
  };
  if (effectiveResetAfterMs !== void 0) {
    merged.reset_after_ms = effectiveResetAfterMs;
  }
  return merged;
}
function reduceRevisions(kind, revisions) {
  const sorted = [...revisions].sort(compareRevision);
  let lastTombstoneIdx = -1;
  let maxResetAfterMs;
  for (let i = 0; i < sorted.length; i += 1) {
    const env = sorted[i].envelope;
    if (env.reset_after_ms !== void 0) {
      maxResetAfterMs = maxResetAfterMs === void 0 ? env.reset_after_ms : Math.max(maxResetAfterMs, env.reset_after_ms);
    }
    if (env.tombstone === true) {
      lastTombstoneIdx = i;
      maxResetAfterMs = maxResetAfterMs === void 0 ? env.timestamp_ms : Math.max(maxResetAfterMs, env.timestamp_ms);
    }
  }
  if (lastTombstoneIdx === sorted.length - 1) {
    const tombstone = sorted[lastTombstoneIdx].envelope;
    if (maxResetAfterMs !== void 0 && maxResetAfterMs > tombstone.timestamp_ms) {
      return { ...tombstone, reset_after_ms: maxResetAfterMs };
    }
    return tombstone;
  }
  let candidates = lastTombstoneIdx >= 0 ? sorted.slice(lastTombstoneIdx + 1) : sorted;
  if (maxResetAfterMs !== void 0) {
    const epoch = maxResetAfterMs;
    candidates = candidates.filter(
      (rev) => rev.envelope.timestamp_ms > epoch || rev.envelope.reset_after_ms === epoch && rev.envelope.timestamp_ms === epoch
    );
    if (candidates.length === 0) {
      const fallback = lastTombstoneIdx >= 0 ? sorted[lastTombstoneIdx].envelope : sorted[sorted.length - 1].envelope;
      return fallback;
    }
  }
  let lastFullReplaceIdx = -1;
  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i].envelope.merge_fields === false) {
      lastFullReplaceIdx = i;
    }
  }
  const active = lastFullReplaceIdx >= 0 ? candidates.slice(lastFullReplaceIdx) : candidates;
  let effectiveResetAfterMs = maxResetAfterMs;
  if (lastFullReplaceIdx >= 0) {
    const replaceTs = active[0].envelope.timestamp_ms;
    effectiveResetAfterMs = effectiveResetAfterMs === void 0 ? replaceTs : Math.max(effectiveResetAfterMs, replaceTs);
  }
  const latest = active[active.length - 1];
  if (kind === "watcher_state" && isPlainObject3(latest.envelope.data)) {
    return reduceWatcherStateRevisions(active, effectiveResetAfterMs);
  }
  const shouldMerge = latest.envelope.merge_fields === true || isFieldMergeKind(kind) && latest.envelope.merge_fields !== false;
  if (!shouldMerge || !isPlainObject3(latest.envelope.data)) {
    if (effectiveResetAfterMs !== void 0) {
      return { ...latest.envelope, reset_after_ms: effectiveResetAfterMs };
    }
    return latest.envelope;
  }
  const mergedData = {};
  const mergedMeta = /* @__PURE__ */ new Map();
  let maxTs = latest.envelope.timestamp_ms;
  for (const rev of active) {
    if (!isPlainObject3(rev.envelope.data)) continue;
    if (rev.envelope.timestamp_ms > maxTs) {
      maxTs = rev.envelope.timestamp_ms;
    }
    for (const [field, value] of Object.entries(rev.envelope.data)) {
      if (value === void 0 || isUnsafeKey(field)) continue;
      const fieldTs = rev.envelope.field_timestamps && Object.hasOwn(rev.envelope.field_timestamps, field) ? rev.envelope.field_timestamps[field] : rev.envelope.timestamp_ms;
      const prev = mergedMeta.get(field);
      if (!prev || fieldTs > prev.ts || fieldTs === prev.ts && compareLex2(rev.filename, prev.filename) > 0) {
        mergedData[field] = value;
        mergedMeta.set(field, { ts: fieldTs, filename: rev.filename });
      }
    }
  }
  const fieldTimestamps = {};
  for (const [field, meta] of mergedMeta.entries()) {
    fieldTimestamps[field] = meta.ts;
  }
  const merged = {
    id: latest.envelope.id,
    kind,
    timestamp_ms: maxTs,
    schema_ver: SCHEMA_VER,
    merge_fields: true,
    field_timestamps: fieldTimestamps,
    data: mergedData
  };
  if (effectiveResetAfterMs !== void 0) {
    merged.reset_after_ms = effectiveResetAfterMs;
  }
  return merged;
}
var VaultStore = class {
  vaultDir;
  eventsDir;
  transcriptsDir;
  key;
  manifest = null;
  initPromise = null;
  lastTimestampMs = 0;
  cache = /* @__PURE__ */ new Map();
  constructor(vaultDir, key) {
    if (typeof vaultDir !== "string" || vaultDir.trim().length === 0) {
      throw new Error("vaultDir must be a non-empty string");
    }
    if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES2) {
      throw new Error(`Invalid master key length: expected ${KEY_BYTES2} bytes`);
    }
    this.vaultDir = path8.resolve(vaultDir);
    this.eventsDir = path8.join(this.vaultDir, "events");
    this.transcriptsDir = path8.join(this.vaultDir, "transcripts");
    this.key = Buffer.from(key);
  }
  async ensureInitialized() {
    if (this.manifest) {
      return structuredClone(this.manifest);
    }
    if (!this.initPromise) {
      this.initPromise = this.initialize().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    const manifest = await this.initPromise;
    return structuredClone(manifest);
  }
  async put(kind, id, data, opts) {
    assertRecordKind(kind);
    assertSafeSegment(id, "id");
    await this.ensureInitialized();
    const timestampMs = this.nextTimestampMs();
    const envelope = {
      id,
      kind,
      timestamp_ms: timestampMs,
      schema_ver: SCHEMA_VER,
      data
    };
    if (opts?.tombstone) {
      envelope.tombstone = true;
    } else {
      const shouldMergeFields = opts?.mergeFields ?? isFieldMergeKind(kind);
      if (shouldMergeFields && isPlainObject3(data)) {
        const fieldTimestamps = {};
        for (const [field, value] of Object.entries(data)) {
          if (value !== void 0 && !isUnsafeKey(field)) {
            fieldTimestamps[field] = timestampMs;
          }
        }
        envelope.merge_fields = true;
        envelope.field_timestamps = fieldTimestamps;
      } else if (opts?.mergeFields === false) {
        envelope.merge_fields = false;
      }
    }
    const recordDir = await ensureSafeSubdir(this.vaultDir, this.eventsDir, [
      kind,
      id
    ]);
    const filename = makeRevisionFilename(timestampMs);
    const targetPath = path8.join(recordDir, filename);
    const aad = `${id}|${kind}|${filename}|${SCHEMA_VER}`;
    const plaintext = Buffer.from(JSON.stringify(envelope), "utf8");
    const ciphertext = encryptEnvelope(this.key, plaintext, aad);
    await writeFileAtomic3(targetPath, ciphertext);
    this.cache.delete(kind);
    return structuredClone(envelope);
  }
  async get(kind, id) {
    assertRecordKind(kind);
    assertSafeSegment(id, "id");
    await this.ensureInitialized();
    const recordDir = path8.join(this.eventsDir, kind, id);
    assertInsideDir3(this.eventsDir, recordDir);
    const cached = this.cache.get(kind);
    if (cached) {
      const currentFp = await this.fingerprintRecordWithRetry(recordDir, id);
      const cachedFp = cached.recordFingerprints.get(id);
      if (currentFp === null && cachedFp === void 0) {
        return null;
      }
      if (currentFp !== null && cachedFp === currentFp.fingerprint) {
        const found2 = cached.records.get(id);
        if (!found2 || found2.tombstone === true) {
          return null;
        }
        return structuredClone(found2);
      }
      this.cache.delete(kind);
    }
    const found = await this.loadRecord(kind, id, recordDir);
    if (!found || found.tombstone === true) {
      return null;
    }
    return structuredClone(found);
  }
  async list(kind, opts) {
    assertRecordKind(kind);
    await this.ensureInitialized();
    const records = await this.loadKind(kind);
    const includeDeleted = opts?.includeDeleted === true;
    const results = [];
    for (const record of records.values()) {
      if (!includeDeleted && record.tombstone === true) continue;
      results.push(structuredClone(record));
    }
    results.sort((a, b) => {
      if (a.timestamp_ms !== b.timestamp_ms) {
        return b.timestamp_ms - a.timestamp_ms;
      }
      return compareLex2(a.id, b.id);
    });
    return results;
  }
  async getHistory(kind, id) {
    assertRecordKind(kind);
    assertSafeSegment(id, "id");
    await this.ensureInitialized();
    const recordDir = path8.join(this.eventsDir, kind, id);
    assertInsideDir3(this.eventsDir, recordDir);
    const revisions = await this.withConcurrentRetry(
      () => this.readRecordRevisions(kind, id, recordDir)
    );
    revisions.sort((a, b) => compareLex2(a.filename, b.filename));
    return revisions.map((rev) => structuredClone(rev.envelope));
  }
  async putTranscriptChunk(platform, sessionId, chunk) {
    assertSafeSegment(platform, "platform");
    assertSafeSegment(sessionId, "sessionId");
    await this.ensureInitialized();
    const sessionDir = await ensureSafeSubdir(this.vaultDir, this.transcriptsDir, [
      platform,
      sessionId
    ]);
    const filename = makeRevisionFilename(this.nextTimestampMs());
    const targetPath = path8.join(sessionDir, filename);
    const aad = `${platform}/${sessionId}|transcript|${filename}|${SCHEMA_VER}`;
    const plaintext = Buffer.from(JSON.stringify(chunk), "utf8");
    const ciphertext = encryptEnvelope(this.key, plaintext, aad);
    await writeFileAtomic3(targetPath, ciphertext);
    return targetPath;
  }
  async listTranscripts() {
    await this.ensureInitialized();
    let transcriptsReal;
    let platformEntries;
    try {
      transcriptsReal = await assertRealDir(
        this.transcriptsDir,
        await assertRealDir(this.vaultDir)
      );
      platformEntries = await readdir4(this.transcriptsDir, {
        withFileTypes: true
      });
    } catch (err) {
      if (isEnoent3(err)) return [];
      throw err;
    }
    const platforms = platformEntries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort(compareLex2);
    const results = [];
    for (const platform of platforms) {
      assertSafeSegment(platform, "platform");
      const platformDir = path8.join(this.transcriptsDir, platform);
      assertInsideDir3(this.transcriptsDir, platformDir);
      const platformReal = await assertRealDir(platformDir, transcriptsReal);
      const sessionEntries = await readdir4(platformDir, { withFileTypes: true });
      const sessionIds = sessionEntries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort(compareLex2);
      for (const sessionId of sessionIds) {
        assertSafeSegment(sessionId, "sessionId");
        const sessionDir = path8.join(platformDir, sessionId);
        assertInsideDir3(this.transcriptsDir, sessionDir);
        const sessionReal = await assertRealDir(sessionDir, platformReal);
        const fileEntries = await readdir4(sessionDir, { withFileTypes: true });
        const files = fileEntries.filter(
          (entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".enc")
        ).map((entry) => entry.name).sort(compareLex2);
        for (const filename of files) {
          const fullPath = path8.join(sessionDir, filename);
          const raw = await readFileNoSymlink(fullPath, sessionReal);
          const aad = `${platform}/${sessionId}|transcript|${filename}|${SCHEMA_VER}`;
          let plaintext;
          try {
            plaintext = decryptEnvelope(this.key, raw, aad);
          } catch (err) {
            throw new VaultIntegrityError(
              `Transcript integrity check failed (${platform}/${sessionId}/${filename})`,
              { cause: err }
            );
          }
          results.push(parseTranscript(plaintext, platform, sessionId, filename));
        }
      }
    }
    return results;
  }
  async compact(minRevisions = 20) {
    if (!Number.isSafeInteger(minRevisions) || minRevisions < 2) {
      throw new Error("minRevisions must be an integer >= 2");
    }
    await this.ensureInitialized();
    let compactedRecords = 0;
    let removedFiles = 0;
    for (const kind of RECORD_KINDS) {
      const kindDir = path8.join(this.eventsDir, kind);
      let kindReal;
      let idEntries;
      try {
        const eventsReal = await assertRealDir(
          this.eventsDir,
          await assertRealDir(this.vaultDir)
        );
        kindReal = await assertRealDir(kindDir, eventsReal);
        idEntries = await readdir4(kindDir, { withFileTypes: true });
      } catch (err) {
        if (isEnoent3(err)) continue;
        throw err;
      }
      let kindModified = false;
      const ids = idEntries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort(compareLex2);
      for (const id of ids) {
        assertSafeSegment(id, "id");
        const recordDir = path8.join(kindDir, id);
        assertInsideDir3(this.eventsDir, recordDir);
        await assertRealDir(recordDir, kindReal);
        const revisions = await this.withConcurrentRetry(
          () => this.readRecordRevisions(kind, id, recordDir)
        );
        if (revisions.length < minRevisions) continue;
        const existingNames = new Set(revisions.map((rev) => rev.filename));
        const snapshot = reduceRevisions(kind, revisions);
        let snapshotFilename;
        do {
          snapshotFilename = makeRevisionFilename(snapshot.timestamp_ms);
        } while (existingNames.has(snapshotFilename));
        const snapshotPath = path8.join(recordDir, snapshotFilename);
        const aad = `${id}|${kind}|${snapshotFilename}|${SCHEMA_VER}`;
        const ciphertext = encryptEnvelope(
          this.key,
          Buffer.from(JSON.stringify(snapshot), "utf8"),
          aad
        );
        await writeFileAtomic3(snapshotPath, ciphertext);
        for (const rev of revisions) {
          await unlink8(path8.join(recordDir, rev.filename));
          removedFiles += 1;
        }
        compactedRecords += 1;
        kindModified = true;
      }
      if (kindModified) {
        this.cache.delete(kind);
      }
    }
    return { compactedRecords, removedFiles };
  }
  async initialize() {
    const manifestPath = path8.join(this.vaultDir, "manifest.json");
    const keycheckPath = path8.join(this.vaultDir, "keycheck.enc");
    let vaultReal = null;
    try {
      vaultReal = await assertRealDir(this.vaultDir);
    } catch (err) {
      if (!isEnoent3(err)) throw err;
    }
    const [manifestBytes, keycheckBytes] = vaultReal === null ? [null, null] : await Promise.all([
      readFileOrNull(manifestPath, vaultReal),
      readFileOrNull(keycheckPath, vaultReal)
    ]);
    if (manifestBytes !== null && keycheckBytes === null) {
      throw new VaultIntegrityError(
        "Vault keycheck.enc is missing while manifest.json exists"
      );
    }
    if (manifestBytes === null && keycheckBytes !== null) {
      throw new VaultIntegrityError(
        "Vault manifest.json is missing while keycheck.enc exists"
      );
    }
    if (manifestBytes !== null && keycheckBytes !== null) {
      if (!verifyKeyCheck(this.key, keycheckBytes)) {
        throw new VaultKeyMismatchError();
      }
      const manifest2 = parseManifest(manifestBytes);
      this.manifest = manifest2;
      return manifest2;
    }
    const [hasEvents, hasTranscripts] = await Promise.all([
      hasAnyEntries(this.eventsDir),
      hasAnyEntries(this.transcriptsDir)
    ]);
    if (hasEvents || hasTranscripts) {
      throw new VaultIntegrityError(
        "Vault metadata is missing for a non-empty vault directory"
      );
    }
    await mkdir7(this.vaultDir, { recursive: true });
    const initializedVaultReal = await assertRealDir(this.vaultDir);
    try {
      await mkdir7(this.eventsDir);
    } catch (err) {
      if (!isErrno4(err, "EEXIST")) throw err;
    }
    try {
      await mkdir7(this.transcriptsDir);
    } catch (err) {
      if (!isErrno4(err, "EEXIST")) throw err;
    }
    await assertRealDir(this.eventsDir, initializedVaultReal);
    await assertRealDir(this.transcriptsDir, initializedVaultReal);
    const manifest = {
      schema_ver: SCHEMA_VER,
      vault_id: randomUUID4(),
      created_at: (/* @__PURE__ */ new Date()).toISOString(),
      cipher: "aes-256-gcm"
    };
    await writeFileAtomic3(keycheckPath, createKeyCheck(this.key));
    await writeFileAtomic3(
      manifestPath,
      Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8")
    );
    this.manifest = manifest;
    return manifest;
  }
  nextTimestampMs() {
    const now = Date.now();
    const ts = now > this.lastTimestampMs ? now : this.lastTimestampMs + 1;
    this.lastTimestampMs = ts;
    return ts;
  }
  async withConcurrentRetry(fn) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof ConcurrentModificationError && attempt < MAX_CONCURRENT_RETRIES) {
          continue;
        }
        throw err;
      }
    }
  }
  async fingerprintRecord(recordDir, id) {
    let dirStat;
    let fileEntries;
    try {
      const eventsReal = await assertRealDir(
        this.eventsDir,
        await assertRealDir(this.vaultDir)
      );
      await assertRealDir(recordDir, eventsReal);
      [dirStat, fileEntries] = await Promise.all([
        lstat7(recordDir, { bigint: true }),
        readdir4(recordDir, { withFileTypes: true })
      ]);
    } catch (err) {
      if (isEnoent3(err)) return null;
      throw err;
    }
    const files = fileEntries.filter(
      (entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".enc")
    ).map((entry) => entry.name).sort(compareLex2);
    const fileParts = await mapWithConcurrency(
      files,
      STAT_CONCURRENCY,
      async (file) => {
        try {
          const st = await lstat7(path8.join(recordDir, file), { bigint: true });
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new VaultIntegrityError(
              `Refusing symlink or non-regular file in vault: ${path8.join(recordDir, file)}`
            );
          }
          return `${file}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        } catch (err) {
          if (isEnoent3(err)) {
            throw new ConcurrentModificationError();
          }
          throw err;
        }
      }
    );
    return {
      fingerprint: `r:${id}:${dirStat.ino}:${dirStat.mtimeNs}:${dirStat.ctimeNs}:${files.length}[${fileParts.join(",")}]`,
      files
    };
  }
  async fingerprintRecordWithRetry(recordDir, id) {
    return this.withConcurrentRetry(() => this.fingerprintRecord(recordDir, id));
  }
  async fingerprintKind(kindDir) {
    let kindStat;
    let idEntries;
    try {
      const eventsReal = await assertRealDir(
        this.eventsDir,
        await assertRealDir(this.vaultDir)
      );
      await assertRealDir(kindDir, eventsReal);
      [kindStat, idEntries] = await Promise.all([
        lstat7(kindDir, { bigint: true }),
        readdir4(kindDir, { withFileTypes: true })
      ]);
    } catch (err) {
      if (isEnoent3(err)) return null;
      throw err;
    }
    const ids = idEntries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort(compareLex2);
    for (const id of ids) {
      assertSafeSegment(id, "id");
      assertInsideDir3(this.eventsDir, path8.join(kindDir, id));
    }
    const entries = await mapWithConcurrency(
      ids,
      STAT_CONCURRENCY,
      async (id) => {
        const recordDir = path8.join(kindDir, id);
        const fp = await this.fingerprintRecordWithRetry(recordDir, id);
        return { id, fp };
      }
    );
    const recordFiles = /* @__PURE__ */ new Map();
    const recordFingerprints = /* @__PURE__ */ new Map();
    const parts = [
      `k:${kindStat.ino}:${kindStat.mtimeNs}:${kindStat.ctimeNs}:${entries.length}`
    ];
    for (const { id, fp } of entries) {
      if (!fp) continue;
      recordFiles.set(id, fp.files);
      recordFingerprints.set(id, fp.fingerprint);
      parts.push(fp.fingerprint);
    }
    return {
      fingerprint: parts.join("|"),
      recordFingerprints,
      recordFiles
    };
  }
  async loadRecord(kind, id, recordDir) {
    return this.withConcurrentRetry(async () => {
      const revisions = await this.readRecordRevisions(kind, id, recordDir);
      if (revisions.length === 0) {
        return null;
      }
      return reduceRevisions(kind, revisions);
    });
  }
  async loadKind(kind) {
    const kindDir = path8.join(this.eventsDir, kind);
    return this.withConcurrentRetry(async () => {
      const snapshot = await this.fingerprintKind(kindDir);
      if (!snapshot) {
        this.cache.delete(kind);
        return /* @__PURE__ */ new Map();
      }
      const cached = this.cache.get(kind);
      if (cached && cached.fingerprint === snapshot.fingerprint) {
        return cached.records;
      }
      const records = /* @__PURE__ */ new Map();
      for (const [id, files] of snapshot.recordFiles.entries()) {
        if (files.length === 0) continue;
        const recordDir = path8.join(kindDir, id);
        const revisions = await this.readSpecificRevisions(
          kind,
          id,
          recordDir,
          files
        );
        records.set(id, reduceRevisions(kind, revisions));
      }
      this.cache.set(kind, {
        fingerprint: snapshot.fingerprint,
        recordFingerprints: snapshot.recordFingerprints,
        records
      });
      return records;
    });
  }
  async readRecordRevisions(kind, id, recordDir) {
    let entries;
    try {
      const eventsReal = await assertRealDir(
        this.eventsDir,
        await assertRealDir(this.vaultDir)
      );
      await assertRealDir(recordDir, eventsReal);
      entries = await readdir4(recordDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent3(err)) return [];
      throw err;
    }
    const files = entries.filter(
      (entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".enc")
    ).map((entry) => entry.name).sort(compareLex2);
    return this.readSpecificRevisions(kind, id, recordDir, files);
  }
  async readSpecificRevisions(kind, id, recordDir, files) {
    const eventsReal = await assertRealDir(
      this.eventsDir,
      await assertRealDir(this.vaultDir)
    );
    const recordReal = await assertRealDir(recordDir, eventsReal);
    const revisions = [];
    for (const filename of files) {
      const fullPath = path8.join(recordDir, filename);
      let raw;
      try {
        raw = await readFileNoSymlink(fullPath, recordReal);
      } catch (err) {
        if (isEnoent3(err)) {
          throw new ConcurrentModificationError();
        }
        throw err;
      }
      const aad = `${id}|${kind}|${filename}|${SCHEMA_VER}`;
      let plaintext;
      try {
        plaintext = decryptEnvelope(this.key, raw, aad);
      } catch (err) {
        throw new VaultIntegrityError(
          `Event integrity check failed (${kind}/${id}/${filename})`,
          { cause: err }
        );
      }
      revisions.push({
        filename,
        envelope: parseEventEnvelope(plaintext, kind, id, filename)
      });
    }
    return revisions;
  }
};

// src/adapters/antigravity.ts
import { lstat as lstat8, readdir as readdir5, rm as rm3 } from "node:fs/promises";
import path9 from "node:path";
var PERRY_SIDECAR_REGEX = /^perry-agent-[A-Za-z0-9_-]+$/;
function buildCanonicalRituals(schedule) {
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const ritual of schedule.enabled_rituals) {
    const canonical = canonicalRitualType(ritual);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}
async function installAntigravity(opts) {
  const paths = getPlatformPaths(opts?.homeDir);
  const assetsDir = opts?.assetsDir ? path9.resolve(opts.assetsDir) : await resolveDefaultAssetsDir();
  const coreRule = await loadCoreRule(assetsDir);
  const { command, args } = resolvePerryMcpCommand(opts?.perryBin);
  const schedule = opts?.schedule ?? DEFAULT_SCHEDULE_CONFIG;
  const timezone = opts?.timezone ?? schedule.timezone;
  const pluginDir = paths.antigravityPluginDir;
  const mcpServerEntry = { command, args };
  if (opts?.workspaceDir) {
    mcpServerEntry.env = { PERRY_AGENT_HOME: path9.resolve(opts.workspaceDir) };
  }
  const pluginManifest = {
    name: "perry-agent",
    displayName: "Perry",
    version: "0.2.0",
    description: "Mobile-first encrypted personal assistant with cross-AI memory, trust policies, and proactive rituals.",
    mcpConfig: "./mcp_config.json",
    hooks: "./hooks.json",
    rules: ["./rules/AGENTS.md"],
    skills: "./skills"
  };
  const mcpConfig = {
    mcpServers: {
      "perry-agent": mcpServerEntry
    }
  };
  const hooksConfig = {
    "perry-guard": {
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: formatPerryHookCommand(
                "pre-tool-use",
                "antigravity",
                opts?.perryBin,
                opts?.workspaceDir
              )
            }
          ]
        }
      ],
      PostToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: formatPerryHookCommand(
                "post-tool-use",
                "antigravity",
                opts?.perryBin,
                opts?.workspaceDir
              )
            }
          ]
        }
      ]
    }
  };
  const pluginJsonPath = path9.join(pluginDir, "plugin.json");
  const mcpConfigPath = path9.join(pluginDir, "mcp_config.json");
  const hooksJsonPath = path9.join(pluginDir, "hooks.json");
  const rulesPath = path9.join(pluginDir, "rules", "AGENTS.md");
  const skillsDestDir = path9.join(pluginDir, "skills");
  const existingRules = await readTextOrNull(rulesPath) ?? "";
  const mergedRules = upsertFencedBlock(existingRules, coreRule);
  const files = [pluginJsonPath, mcpConfigPath, hooksJsonPath, rulesPath];
  const sidecars = [];
  const rituals = buildCanonicalRituals(schedule);
  const sidecarWrites = [];
  for (const ritual of rituals) {
    if (ritual === "reminders") {
      continue;
    }
    const sidecarPath = path9.join(
      paths.antigravitySidecarsDir,
      `perry-agent-${ritual}`,
      "sidecar.json"
    );
    assertInsideDir(paths.antigravitySidecarsDir, sidecarPath);
    if (opts?.preserveExistingSidecars) {
      continue;
    }
    const sidecar = generateAntigravitySidecar(
      ritual,
      schedule,
      timezone,
      opts?.workspaceDir
    );
    sidecarWrites.push({
      targetPath: sidecarPath,
      content: `${JSON.stringify(sidecar, null, 2)}
`
    });
    sidecars.push(sidecarPath);
    files.push(sidecarPath);
  }
  let skills = [];
  if (!opts?.dryRun) {
    await writeFileAtomic(pluginJsonPath, `${JSON.stringify(pluginManifest, null, 2)}
`, 420);
    await writeFileAtomic(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}
`, 384);
    await writeFileAtomic(hooksJsonPath, `${JSON.stringify(hooksConfig, null, 2)}
`, 420);
    await writeFileAtomic(rulesPath, mergedRules, 420);
    skills = await syncPerrySkills(path9.join(assetsDir, "skills"), skillsDestDir);
    for (const sidecarWrite of sidecarWrites) {
      await writeFileAtomic(sidecarWrite.targetPath, sidecarWrite.content, 420);
    }
  }
  return { pluginDir, sidecars, skills, files };
}
async function uninstallAntigravity(opts) {
  const paths = getPlatformPaths(opts?.homeDir);
  const removed = [];
  try {
    const pluginStat = await lstat8(paths.antigravityPluginDir);
    assertInsideDir(paths.antigravityConfigDir, paths.antigravityPluginDir);
    if (pluginStat.isDirectory() && !pluginStat.isSymbolicLink()) {
      if (!opts?.dryRun) {
        await rm3(paths.antigravityPluginDir, { recursive: true, force: true });
      }
      removed.push(paths.antigravityPluginDir);
    }
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  let sidecarEntries;
  try {
    sidecarEntries = await readdir5(paths.antigravitySidecarsDir, {
      withFileTypes: true
    });
  } catch (err) {
    if (isEnoent(err)) return { removed };
    throw err;
  }
  for (const entry of sidecarEntries) {
    if (!PERRY_SIDECAR_REGEX.test(entry.name)) continue;
    const sidecarDir = path9.join(paths.antigravitySidecarsDir, entry.name);
    assertInsideDir(paths.antigravitySidecarsDir, sidecarDir);
    const st = await lstat8(sidecarDir);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (!opts?.dryRun) {
      await rm3(sidecarDir, { recursive: true, force: true });
    }
    removed.push(sidecarDir);
  }
  return { removed };
}

// src/adapters/claude.ts
import path10 from "node:path";
var PERRY_CLAUDE_HOOK_REGEX = /\bhook\s+(?:pre|post)-tool-use\s+--platform\s+claude(?:\s|$)/;
var PERRY_SOURCE_TAG_REGEX = /--source\s+perry-agent(?:\s|$)/;
var PERRY_BIN_NAME_REGEX = /perry(?:-agent)?(?:\.(?:exe|cmd|bat|m?js|cjs|js|ts))?["']?\s+hook\s+/i;
function parseJsonObject(raw, filePath) {
  if (raw === null || raw.trim().length === 0) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to overwrite invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}
function isPerryClaudeHook(hook) {
  if (!isPlainObject(hook)) return false;
  const command = hook.command;
  if (typeof command !== "string") return false;
  if (!PERRY_CLAUDE_HOOK_REGEX.test(command)) return false;
  return PERRY_SOURCE_TAG_REGEX.test(command) || PERRY_BIN_NAME_REGEX.test(command);
}
function stripPerryHooksFromList(rawList) {
  if (!Array.isArray(rawList)) {
    return { list: [], changed: false };
  }
  const next = [];
  let changed = false;
  for (const entry of rawList) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
      next.push(entry);
      continue;
    }
    const filteredHooks = entry.hooks.filter((h) => !isPerryClaudeHook(h));
    if (filteredHooks.length !== entry.hooks.length) {
      changed = true;
      if (filteredHooks.length > 0) {
        next.push({ ...entry, hooks: filteredHooks });
      }
    } else {
      next.push(entry);
    }
  }
  return { list: next, changed };
}
async function installClaude(opts) {
  const paths = getPlatformPaths(opts?.homeDir);
  const assetsDir = opts?.assetsDir ? path10.resolve(opts.assetsDir) : await resolveDefaultAssetsDir();
  const coreRule = await loadCoreRule(assetsDir);
  const { command, args } = resolvePerryMcpCommand(opts?.perryBin);
  const claudeConfig = parseJsonObject(
    await readTextOrNull(paths.claudeConfigPath),
    paths.claudeConfigPath
  );
  const existingServers = isPlainObject(claudeConfig.mcpServers) ? { ...claudeConfig.mcpServers } : {};
  const serverEntry = { command, args };
  if (opts?.workspaceDir) {
    serverEntry.env = { PERRY_AGENT_HOME: path10.resolve(opts.workspaceDir) };
  }
  existingServers["perry-agent"] = serverEntry;
  const nextClaudeConfig = { ...claudeConfig, mcpServers: existingServers };
  const existingClaudeMd = await readTextOrNull(paths.claudeMdPath) ?? "";
  const nextClaudeMd = upsertFencedBlock(existingClaudeMd, coreRule);
  const settings = parseJsonObject(
    await readTextOrNull(paths.claudeSettingsPath),
    paths.claudeSettingsPath
  );
  const existingHooks = isPlainObject(settings.hooks) ? { ...settings.hooks } : {};
  const preStripped = stripPerryHooksFromList(existingHooks.PreToolUse);
  const postStripped = stripPerryHooksFromList(existingHooks.PostToolUse);
  preStripped.list.push({
    matcher: ".*",
    hooks: [
      {
        type: "command",
        command: formatPerryHookCommand(
          "pre-tool-use",
          "claude",
          opts?.perryBin,
          opts?.workspaceDir
        )
      }
    ]
  });
  postStripped.list.push({
    matcher: ".*",
    hooks: [
      {
        type: "command",
        command: formatPerryHookCommand(
          "post-tool-use",
          "claude",
          opts?.perryBin,
          opts?.workspaceDir
        )
      }
    ]
  });
  const nextSettings = {
    ...settings,
    hooks: {
      ...existingHooks,
      PreToolUse: preStripped.list,
      PostToolUse: postStripped.list
    }
  };
  const updatedFiles = [
    paths.claudeConfigPath,
    paths.claudeMdPath,
    paths.claudeSettingsPath
  ];
  let skills = [];
  if (!opts?.dryRun) {
    await writeFileAtomic(
      paths.claudeConfigPath,
      `${JSON.stringify(nextClaudeConfig, null, 2)}
`,
      384
    );
    await writeFileAtomic(paths.claudeMdPath, nextClaudeMd, 420);
    await writeFileAtomic(
      paths.claudeSettingsPath,
      `${JSON.stringify(nextSettings, null, 2)}
`,
      384
    );
    skills = await syncPerrySkills(path10.join(assetsDir, "skills"), paths.claudeSkillsDir);
  }
  return { updatedFiles, skills };
}
async function uninstallClaude(opts) {
  const paths = getPlatformPaths(opts?.homeDir);
  const updatedFiles = [];
  const rawClaudeJson = await readTextOrNull(paths.claudeConfigPath);
  if (rawClaudeJson !== null) {
    const config = parseJsonObject(rawClaudeJson, paths.claudeConfigPath);
    if (isPlainObject(config.mcpServers) && Object.prototype.hasOwnProperty.call(config.mcpServers, "perry-agent")) {
      const nextServers = { ...config.mcpServers };
      delete nextServers["perry-agent"];
      const nextConfig = { ...config };
      if (Object.keys(nextServers).length > 0) {
        nextConfig.mcpServers = nextServers;
      } else {
        delete nextConfig.mcpServers;
      }
      if (!opts?.dryRun) {
        await writeFileAtomic(
          paths.claudeConfigPath,
          `${JSON.stringify(nextConfig, null, 2)}
`,
          384
        );
      }
      updatedFiles.push(paths.claudeConfigPath);
    }
  }
  const rawClaudeMd = await readTextOrNull(paths.claudeMdPath);
  if (rawClaudeMd !== null) {
    const stripped = removeFencedBlock(rawClaudeMd);
    if (stripped !== rawClaudeMd) {
      if (!opts?.dryRun) {
        await writeFileAtomic(paths.claudeMdPath, stripped, 420);
      }
      updatedFiles.push(paths.claudeMdPath);
    }
  }
  const rawSettings = await readTextOrNull(paths.claudeSettingsPath);
  if (rawSettings !== null) {
    const settings = parseJsonObject(rawSettings, paths.claudeSettingsPath);
    if (isPlainObject(settings.hooks)) {
      const nextHooks = { ...settings.hooks };
      let changed = false;
      for (const hookEvent of ["PreToolUse", "PostToolUse"]) {
        if (!Object.prototype.hasOwnProperty.call(nextHooks, hookEvent)) continue;
        const stripped = stripPerryHooksFromList(nextHooks[hookEvent]);
        if (!stripped.changed) continue;
        changed = true;
        if (stripped.list.length > 0) {
          nextHooks[hookEvent] = stripped.list;
        } else {
          delete nextHooks[hookEvent];
        }
      }
      if (changed) {
        const nextSettings = { ...settings };
        if (Object.keys(nextHooks).length > 0) {
          nextSettings.hooks = nextHooks;
        } else {
          delete nextSettings.hooks;
        }
        if (!opts?.dryRun) {
          await writeFileAtomic(
            paths.claudeSettingsPath,
            `${JSON.stringify(nextSettings, null, 2)}
`,
            384
          );
        }
        updatedFiles.push(paths.claudeSettingsPath);
      }
    }
  }
  const removedSkills = opts?.dryRun ? [] : await removePerrySkills(paths.claudeSkillsDir);
  return { updatedFiles, removedSkills };
}

// src/adapters/codex.ts
import path11 from "node:path";
function escapeTomlString(value) {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "	":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      default: {
        const code = ch.charCodeAt(0);
        if (code < 32 || code === 127) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
      }
    }
  }
  out += '"';
  return out;
}
function parseTomlKeyPath(inner) {
  const parts = [];
  let i = 0;
  const len = inner.length;
  while (i < len) {
    while (i < len && /\s/.test(inner[i])) i += 1;
    if (i >= len) break;
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let token = "";
      while (i < len && inner[i] !== quote) {
        if (quote === '"' && inner[i] === "\\" && i + 1 < len) {
          i += 1;
        }
        token += inner[i];
        i += 1;
      }
      if (i < len) i += 1;
      parts.push(token);
    } else {
      let token = "";
      while (i < len && inner[i] !== "." && !/\s/.test(inner[i])) {
        token += inner[i];
        i += 1;
      }
      parts.push(token);
    }
    while (i < len && /\s/.test(inner[i])) i += 1;
    if (i < len && inner[i] === ".") i += 1;
  }
  return parts;
}
function isPerryTomlHeader(headerInner) {
  const parts = parseTomlKeyPath(headerInner);
  return parts.length >= 2 && parts[0] === "mcp_servers" && parts[1] === "perry_agent";
}
function updateMultilineState(line, state) {
  let i = 0;
  let current = state;
  let inSingle = false;
  let inDouble = false;
  while (i < line.length) {
    if (current === '"""') {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (current === "'''") {
      if (line.startsWith("'''", i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line[i] === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (inSingle) {
      if (line[i] === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (line[i] === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      current = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      current = "'''";
      i += 3;
      continue;
    }
    if (line[i] === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (line[i] === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    i += 1;
  }
  return current;
}
function findPerryTomlSpans(lines) {
  const spans = [];
  let multiline = null;
  let activeStart = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (multiline === null) {
      const headerMatch = /^\s*\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/.exec(line);
      if (headerMatch) {
        if (activeStart !== null) {
          spans.push({ start: activeStart, end: i });
          activeStart = null;
        }
        if (isPerryTomlHeader(headerMatch[1])) {
          activeStart = i;
        }
        continue;
      }
    }
    multiline = updateMultilineState(line, multiline);
  }
  if (activeStart !== null) {
    spans.push({ start: activeStart, end: lines.length });
  }
  return spans;
}
function buildCodexSection(command, args, workspaceDir, eol) {
  const argsList = args.map((a) => escapeTomlString(a)).join(", ");
  const lines = [
    "[mcp_servers.perry_agent]",
    `command = ${escapeTomlString(command)}`,
    `args = [${argsList}]`
  ];
  if (workspaceDir) {
    lines.push(
      "[mcp_servers.perry_agent.env]",
      `PERRY_AGENT_HOME = ${escapeTomlString(path11.resolve(workspaceDir))}`
    );
  }
  return `${lines.join(eol)}${eol}`;
}
function upsertCodexTomlSection(existing, sectionBlock) {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing.length === 0 ? [] : existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
  const spans = findPerryTomlSpans(lines);
  if (spans.length > 0) {
    const first = spans[0];
    const skip = /* @__PURE__ */ new Set();
    for (const span of spans) {
      for (let i = span.start; i < span.end; i += 1) {
        skip.add(i);
      }
    }
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (i === first.start) {
        out.push(sectionBlock);
        const lastEnd = spans[spans.length - 1].end;
        if (lastEnd < lines.length && lines[lastEnd].trim().length > 0) {
          if (lines[lastEnd - 1]?.trim().length === 0) {
            out.push(eol);
          }
        }
      }
      if (!skip.has(i)) {
        out.push(lines[i]);
      }
    }
    return out.join("");
  }
  if (existing.length === 0) {
    return sectionBlock;
  }
  if (existing.endsWith(`${eol}${eol}`)) {
    return `${existing}${sectionBlock}`;
  }
  if (existing.endsWith("\n") || existing.endsWith("\r")) {
    return `${existing}${eol}${sectionBlock}`;
  }
  return `${existing}${eol}${eol}${sectionBlock}`;
}
function removeCodexTomlSection(existing) {
  const lines = existing.length === 0 ? [] : existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
  const spans = findPerryTomlSpans(lines);
  if (spans.length === 0) {
    return existing;
  }
  const removeIndices = /* @__PURE__ */ new Set();
  for (const span of spans) {
    for (let i = span.start; i < span.end; i += 1) {
      removeIndices.add(i);
    }
  }
  const firstStart = spans[0].start;
  const lastEnd = spans[spans.length - 1].end;
  if (firstStart > 0 && !removeIndices.has(firstStart - 1) && lines[firstStart - 1].trim().length === 0 && (lastEnd >= lines.length || lines[lastEnd].trim().length === 0)) {
    removeIndices.add(firstStart - 1);
  }
  return lines.filter((_, idx) => !removeIndices.has(idx)).join("");
}
async function installCodex(opts) {
  const paths = getPlatformPaths(opts?.homeDir);
  const assetsDir = opts?.assetsDir ? path11.resolve(opts.assetsDir) : await resolveDefaultAssetsDir();
  const coreRule = await loadCoreRule(assetsDir);
  const { command, args } = resolvePerryMcpCommand(opts?.perryBin);
  const existingToml = await readTextOrNull(paths.codexConfigPath) ?? "";
  const eol = existingToml.includes("\r\n") ? "\r\n" : "\n";
  const section = buildCodexSection(command, args, opts?.workspaceDir, eol);
  const nextToml = upsertCodexTomlSection(existingToml, section);
  const existingAgentsMd = await readTextOrNull(paths.codexAgentsMdPath) ?? "";
  const nextAgentsMd = upsertFencedBlock(existingAgentsMd, coreRule);
  const updatedFiles = [paths.codexConfigPath, paths.codexAgentsMdPath];
  let skills = [];
  if (!opts?.dryRun) {
    await writeFileAtomic(paths.codexConfigPath, nextToml, 384);
    await writeFileAtomic(paths.codexAgentsMdPath, nextAgentsMd, 420);
    skills = await syncPerrySkills(path11.join(assetsDir, "skills"), paths.codexSkillsDir);
  }
  return { updatedFiles, skills };
}
async function uninstallCodex(opts) {
  const paths = getPlatformPaths(opts?.homeDir);
  const updatedFiles = [];
  const rawToml = await readTextOrNull(paths.codexConfigPath);
  if (rawToml !== null) {
    const strippedToml = removeCodexTomlSection(rawToml);
    if (strippedToml !== rawToml) {
      if (!opts?.dryRun) {
        await writeFileAtomic(paths.codexConfigPath, strippedToml, 384);
      }
      updatedFiles.push(paths.codexConfigPath);
    }
  }
  const rawAgentsMd = await readTextOrNull(paths.codexAgentsMdPath);
  if (rawAgentsMd !== null) {
    const strippedAgents = removeFencedBlock(rawAgentsMd);
    if (strippedAgents !== rawAgentsMd) {
      if (!opts?.dryRun) {
        await writeFileAtomic(paths.codexAgentsMdPath, strippedAgents, 420);
      }
      updatedFiles.push(paths.codexAgentsMdPath);
    }
  }
  const removedSkills = opts?.dryRun ? [] : await removePerrySkills(paths.codexSkillsDir);
  return { updatedFiles, removedSkills };
}

// src/adapters/installer.ts
function redactSecrets(message) {
  return message.replace(/perry_v1_[A-Za-z0-9_-]+/g, "perry_v1_[REDACTED]");
}
async function listMatchingFiles(dirPath, predicate) {
  try {
    const entries = await readdir6(dirPath, { withFileTypes: true });
    return entries.filter((entry) => predicate(entry.name)).map((entry) => path12.join(dirPath, entry.name)).sort();
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
}
async function resolveDefaultBundleSource() {
  const here = path12.dirname(fileURLToPath2(import.meta.url));
  const candidates = [
    path12.resolve(here, "../../template/.perry/bin/perry.mjs"),
    path12.resolve(here, "../../../template/.perry/bin/perry.mjs")
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return null;
}
async function runInit(opts) {
  const homeDir = opts?.homeDir ? path12.resolve(opts.homeDir) : os7.homedir();
  const workspaceDir = opts?.workspaceDir ? path12.resolve(opts.workspaceDir) : process.env.PERRY_AGENT_HOME || process.cwd();
  const detected = await detectInstalledPlatforms(homeDir);
  const targetPlatforms = opts?.platforms ? [...opts.platforms] : ["antigravity", "claude", "codex"].filter(
    (p) => detected[p]
  );
  if (opts?.initVault && !opts?.dryRun && !opts?.key) {
    throw new Error("runInit requires a master key when initVault is true.");
  }
  const installed = [];
  const files = [];
  const adapterOpts = {
    homeDir,
    assetsDir: opts?.assetsDir,
    workspaceDir,
    perryBin: opts?.perryBin,
    dryRun: opts?.dryRun
  };
  for (const platform of targetPlatforms) {
    if (platform === "antigravity") {
      const res = await installAntigravity({
        ...adapterOpts,
        schedule: opts?.schedule,
        timezone: opts?.timezone,
        preserveExistingSidecars: opts?.preserveExistingSidecars
      });
      files.push(...res.files);
      installed.push("antigravity");
    } else if (platform === "claude") {
      const res = await installClaude(adapterOpts);
      files.push(...res.updatedFiles);
      installed.push("claude");
    } else if (platform === "codex") {
      const res = await installCodex(adapterOpts);
      files.push(...res.updatedFiles);
      installed.push("codex");
    }
  }
  let vaultInitialized = false;
  if (opts?.initVault && opts?.key && !opts?.dryRun) {
    const store = new VaultStore(path12.join(workspaceDir, "vault"), opts.key);
    await store.ensureInitialized();
    vaultInitialized = true;
  }
  return { detected, installed, files, vaultInitialized };
}
async function runDoctor(opts) {
  const homeDir = opts?.homeDir ? path12.resolve(opts.homeDir) : os7.homedir();
  const env = opts?.env ?? process.env;
  const workspaceDir = path12.resolve(
    opts?.workspaceDir ?? env.PERRY_AGENT_HOME ?? process.cwd()
  );
  const platform = opts?.platform ?? process.platform;
  const vaultPath = path12.join(workspaceDir, "vault");
  const manifestPath = path12.join(vaultPath, "manifest.json");
  const keycheckPath = path12.join(vaultPath, "keycheck.enc");
  const [platforms, hasManifest, hasKeycheck] = await Promise.all([
    detectInstalledPlatforms(homeDir),
    pathExists(manifestPath),
    pathExists(keycheckPath)
  ]);
  let manifestValid = false;
  let vaultError;
  if (hasManifest) {
    try {
      const raw = JSON.parse(await readFile2(manifestPath, "utf8"));
      manifestValid = raw.schema_ver === 1 && typeof raw.vault_id === "string" && raw.cipher === "aes-256-gcm";
      if (!manifestValid) {
        vaultError = "Invalid vault manifest schema";
      }
    } catch (err) {
      vaultError = redactSecrets(err instanceof Error ? err.message : String(err));
    }
  }
  let keyStatus = "missing";
  let keyAvailable = false;
  let keyError;
  let keyMatch = null;
  let resolvedKey = null;
  try {
    const resolved = await resolveMasterKey({
      env,
      socketPath: opts?.socketPath,
      keychain: opts?.keychain
    });
    keyStatus = resolved.source;
    keyAvailable = true;
    resolvedKey = resolved.key;
  } catch (err) {
    keyError = redactSecrets(err instanceof Error ? err.message : String(err));
  }
  try {
    if (resolvedKey && hasKeycheck) {
      const blob = await readFile2(keycheckPath);
      keyMatch = verifyKeyCheck(resolvedKey, blob);
    }
  } catch (err) {
    keyMatch = false;
    vaultError = redactSecrets(err instanceof Error ? err.message : String(err));
  } finally {
    resolvedKey?.fill(0);
  }
  const paths = getPlatformPaths(homeDir);
  let scheduleArtifacts = [];
  if (platform === "darwin") {
    scheduleArtifacts = await listMatchingFiles(
      path12.join(homeDir, "Library", "LaunchAgents"),
      (name) => name.startsWith("io.perry-agent.") && name.endsWith(".plist")
    );
  } else if (platform === "linux") {
    scheduleArtifacts = await listMatchingFiles(
      path12.join(homeDir, ".config", "systemd", "user"),
      (name) => name.startsWith("perry-agent-") && name.endsWith(".timer")
    );
  } else if (platform === "win32") {
    scheduleArtifacts = await listMatchingFiles(
      path12.join(homeDir, ".perry-agent", "schedules"),
      (name) => name.startsWith("perry-agent-") && name.endsWith(".schtasks.json")
    );
  }
  const sidecarDirs = await listMatchingFiles(
    paths.antigravitySidecarsDir,
    (name) => name.startsWith("perry-agent-")
  );
  const sidecars = [];
  for (const dir of sidecarDirs) {
    const sidecarJson = path12.join(dir, "sidecar.json");
    if (await pathExists(sidecarJson)) {
      sidecars.push(sidecarJson);
    }
  }
  const initialized = hasManifest && hasKeycheck;
  const ok = initialized && manifestValid && keyAvailable && keyMatch === true;
  return {
    workspaceDir,
    vault: {
      path: vaultPath,
      initialized,
      manifestValid,
      keycheckPresent: hasKeycheck,
      keyMatch,
      ...vaultError ? { error: vaultError } : {}
    },
    key: {
      status: keyStatus,
      available: keyAvailable,
      ...keyError ? { error: keyError } : {}
    },
    platforms,
    schedules: {
      platform,
      configured: scheduleArtifacts.length > 0 || sidecars.length > 0,
      artifacts: scheduleArtifacts,
      sidecars
    },
    ok
  };
}
async function runUpgrade(opts) {
  const homeDir = opts?.homeDir ? path12.resolve(opts.homeDir) : os7.homedir();
  const workspaceDir = path12.resolve(
    opts?.workspaceDir ?? process.env.PERRY_AGENT_HOME ?? process.cwd()
  );
  let upgradedBundle = false;
  let bundlePath;
  const sourceBundle = opts?.bundleSourcePath ? path12.resolve(opts.bundleSourcePath) : await resolveDefaultBundleSource();
  if (sourceBundle && await pathExists(sourceBundle)) {
    const targetBundle = path12.join(workspaceDir, ".perry", "bin", "perry.mjs");
    if (!opts?.dryRun) {
      await mkdir8(path12.dirname(targetBundle), { recursive: true });
      await copyFile2(sourceBundle, targetBundle);
    }
    upgradedBundle = true;
    bundlePath = targetBundle;
  }
  let schedule;
  let timezone;
  let preserveExistingSidecars = false;
  const vaultDir = path12.join(workspaceDir, "vault");
  const hasVault = await pathExists(path12.join(vaultDir, "manifest.json")) && await pathExists(path12.join(vaultDir, "keycheck.enc"));
  if (hasVault) {
    let resolvedKey = null;
    try {
      const resolved = await resolveMasterKey({
        env: opts?.env,
        socketPath: opts?.socketPath,
        keychain: opts?.keychain
      });
      resolvedKey = resolved.key;
      const store = new VaultStore(vaultDir, resolvedKey);
      const [vaultSchedule, profileTz] = await Promise.all([
        readScheduleConfig(store),
        readProfileTimezone(store)
      ]);
      schedule = vaultSchedule;
      timezone = profileTz?.trim() || vaultSchedule.timezone;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.startsWith("No perry-agent master key found.")) {
        throw err;
      }
      preserveExistingSidecars = true;
    } finally {
      resolvedKey?.fill(0);
    }
  } else {
    preserveExistingSidecars = true;
  }
  const initRes = await runInit({
    homeDir,
    workspaceDir,
    assetsDir: opts?.assetsDir,
    perryBin: opts?.perryBin ?? bundlePath,
    schedule,
    timezone,
    preserveExistingSidecars,
    dryRun: opts?.dryRun
  });
  return {
    upgradedBundle,
    ...bundlePath ? { bundlePath } : {},
    platforms: initRes.installed,
    files: initRes.files
  };
}
async function runUninstall(opts) {
  if (opts?.deleteVault === true && opts?.confirmedDeleteVault !== true) {
    throw new Error(
      "Refusing to delete vault/ without explicit confirmation (confirmedDeleteVault: true)."
    );
  }
  const homeDir = opts?.homeDir ? path12.resolve(opts.homeDir) : os7.homedir();
  const workspaceDir = path12.resolve(
    opts?.workspaceDir ?? process.env.PERRY_AGENT_HOME ?? process.cwd()
  );
  const [agRes, claudeRes, codexRes, schedRes] = await Promise.all([
    uninstallAntigravity({ homeDir, dryRun: opts?.dryRun }),
    uninstallClaude({ homeDir, dryRun: opts?.dryRun }),
    uninstallCodex({ homeDir, dryRun: opts?.dryRun }),
    removeLocalSchedules({
      platform: process.platform,
      homeDir,
      dryRun: opts?.dryRun
    })
  ]);
  const removed = [
    ...agRes.removed,
    ...claudeRes.updatedFiles,
    ...claudeRes.removedSkills,
    ...codexRes.updatedFiles,
    ...codexRes.removedSkills,
    ...schedRes.removed
  ];
  let vaultDeleted = false;
  if (opts?.deleteVault === true && opts?.confirmedDeleteVault === true) {
    const vaultPath = path12.join(workspaceDir, "vault");
    if (await pathExists(vaultPath)) {
      if (!opts?.dryRun) {
        await rm4(vaultPath, { recursive: true, force: true });
      }
      vaultDeleted = true;
    }
  }
  return { removed, vaultDeleted };
}

// src/adapters/self-update.ts
import { execFile as execFile5 } from "node:child_process";
import { constants as fsConstants6 } from "node:fs";
import {
  chmod as chmod2,
  lstat as lstat9,
  mkdtemp as mkdtemp2,
  open as open7,
  readdir as readdir7,
  rm as rm5,
  rmdir as rmdir2
} from "node:fs/promises";
import os8 from "node:os";
import path13 from "node:path";
import { promisify as promisify3 } from "node:util";

// src/security/redact.ts
var SECRET_TOKEN_REGEX = /perry_v1_[A-Za-z0-9_-]+/g;
var GITHUB_TOKEN_REGEX = /(?<![A-Za-z0-9])(?:ghp_|github_pat_|ghs_|gho_|ghu_)[A-Za-z0-9_]+/g;
var URL_USERINFO_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/"']+@/g;
function redactUrlAndSecrets(text) {
  return text.replace(URL_USERINFO_REGEX, "$1[REDACTED]@").replace(SECRET_TOKEN_REGEX, "perry_v1_[REDACTED]").replace(GITHUB_TOKEN_REGEX, "[REDACTED]");
}

// src/adapters/self-update.ts
var execFileAsync3 = promisify3(execFile5);
var DEFAULT_SELF_UPDATE_SOURCE = "https://github.com/qquesoyy/perry-agent-workspace-template.git";
var DEFAULT_SELF_UPDATE_REF = "main";
var MANAGED_WORKFLOW_FILES = [
  "perry-automerge.yml",
  "perry-update.yml"
];
var WORKSPACE_PLUGIN_FILES = [
  ".agents/plugins/perry-workspace/plugin.json",
  ".agents/plugins/perry-workspace/mcp_config.json"
];
var MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
var MAX_RULE_BYTES = 4e3;
var MAX_PLUGIN_FILE_BYTES = 64 * 1024;
var MAX_PLUGIN_SCRIPT_BYTES = 4096;
var ALLOWED_PLUGIN_NODE_BUILTINS = /* @__PURE__ */ new Set([
  "node:fs",
  "node:path",
  "node:child_process"
]);
var PLUGIN_SECRET_PATTERNS = [
  /PERRY_VAULT_KEY/,
  /perry_v1_[A-Za-z0-9_-]+/,
  /(?<![A-Za-z0-9])(?:ghp_|github_pat_|ghs_|gho_|ghu_)[A-Za-z0-9_]+/
];
var PLUGIN_DYNAMIC_CODE_PATTERNS = [/\beval\b/, /\bFunction\b/];
var BUNDLE_REL_PATH = ".perry/bin/perry.mjs";
var VERSION_REL_PATH = ".perry/version.json";
var RULE_FILES = ["AGENTS.md", "CLAUDE.md"];
var SKILL_ROOTS = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills"
];
var REF_REGEX = /^[A-Za-z0-9._/-]{1,128}$/;
var GIT_URL_PREFIXES = ["https://", "ssh://", "git@", "file://"];
var URL_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
var GIT_SCP_URL_REGEX = /^git@([A-Za-z0-9][A-Za-z0-9.-]*):([^\s]+)$/;
var CONTROL_OR_WS_REGEX = /[\s\0-\x1f\x7f]/;
var REGEX_PRECEDING_KEYWORDS = /* @__PURE__ */ new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "new",
  "of",
  "else",
  "do"
]);
var COND_KEYWORDS = /* @__PURE__ */ new Set([
  "if",
  "while",
  "for",
  "with",
  "switch",
  "catch"
]);
var BLOCK_KEYWORDS = /* @__PURE__ */ new Set(["else", "do", "try", "finally", "catch"]);
var ASI_KEYWORDS = /* @__PURE__ */ new Set([
  "return",
  "throw",
  "break",
  "continue",
  "yield"
]);
function validateSelfUpdateRef(ref) {
  if (typeof ref !== "string" || !REF_REGEX.test(ref) || ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".lock") || ref.includes("..") || ref.includes("@{") || ref.includes("//")) {
    throw new Error(
      `Invalid self-update ref: ${JSON.stringify(redactUrlAndSecrets(ref))}`
    );
  }
  return ref;
}
async function validateSelfUpdateSource(source) {
  if (typeof source !== "string") {
    throw new Error("Invalid self-update source: expected string");
  }
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    throw new Error("Invalid self-update source: cannot be empty");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid self-update source: cannot start with '-'`);
  }
  if (trimmed.toLowerCase().startsWith("http://")) {
    throw new Error(
      "Invalid self-update source: plaintext http:// is not allowed"
    );
  }
  if (GIT_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    if (CONTROL_OR_WS_REGEX.test(trimmed)) {
      throw new Error(
        "Invalid self-update source URL: contains whitespace or control characters"
      );
    }
    if (trimmed.startsWith("git@")) {
      const match = GIT_SCP_URL_REGEX.exec(trimmed);
      if (!match || match[2].startsWith("-")) {
        throw new Error(
          `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
        );
      }
      return { kind: "git_url", value: trimmed };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(
        `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
      );
    }
    if (trimmed.startsWith("file://")) {
      if (!parsed.pathname || parsed.pathname === "/" || parsed.hostname.startsWith("-")) {
        throw new Error(
          `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
        );
      }
    } else if (!parsed.hostname || parsed.hostname.startsWith("-") || !parsed.pathname || parsed.pathname === "/") {
      throw new Error(
        `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
      );
    }
    return { kind: "git_url", value: trimmed };
  }
  if (URL_SCHEME_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
    );
  }
  const resolved = path13.resolve(trimmed);
  let st;
  try {
    st = await lstat9(resolved);
  } catch {
    throw new Error(
      `Self-update source directory does not exist: ${redactUrlAndSecrets(resolved)}`
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      `Refusing symlink at self-update source directory: ${redactUrlAndSecrets(resolved)}`
    );
  }
  if (!st.isDirectory()) {
    throw new Error(
      `Self-update source path is not a directory: ${redactUrlAndSecrets(resolved)}`
    );
  }
  return { kind: "local_dir", value: resolved };
}
function isIdentStart(src, idx) {
  const code = src.charCodeAt(idx);
  if (code === 95 || // _
  code === 36 || // $
  code >= 65 && code <= 90 || // A-Z
  code >= 97 && code <= 122) {
    return true;
  }
  return code >= 128 && !/\s/.test(src[idx]);
}
function isIdentPart(src, idx) {
  const code = src.charCodeAt(idx);
  if (code >= 48 && code <= 57) return true;
  return isIdentStart(src, idx);
}
function skipTrivia(src, start) {
  const n = src.length;
  let pos = start;
  while (pos < n) {
    const ch = src[pos];
    const code = ch.charCodeAt(0);
    if (ch === " " || ch === "	" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || code >= 128 && /\s/.test(ch)) {
      pos += 1;
      continue;
    }
    if (ch === "/" && src[pos + 1] === "/") {
      pos += 2;
      while (pos < n && src[pos] !== "\n" && src[pos] !== "\r") {
        pos += 1;
      }
      continue;
    }
    if (ch === "/" && src[pos + 1] === "*") {
      pos += 2;
      const end = src.indexOf("*/", pos);
      pos = end === -1 ? n : end + 2;
      continue;
    }
    break;
  }
  return pos;
}
function skipQuotedString(src, start) {
  const n = src.length;
  const quote = src[start];
  let pos = start + 1;
  while (pos < n) {
    const ch = src[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) {
      return pos + 1;
    }
    if (ch === quote) {
      return pos + 1;
    }
    pos += 1;
  }
  return n;
}
function readStaticSpecifier(src, start) {
  const n = src.length;
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") {
    return { ok: false, label: "non-literal", end: start };
  }
  let pos = start + 1;
  let hasEscape = false;
  while (pos < n) {
    const ch = src[pos];
    if (ch === "\\") {
      hasEscape = true;
      pos += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[pos + 1] === "{") {
      return {
        ok: false,
        label: "non-literal template expression",
        end: pos + 2
      };
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) {
      return { ok: false, label: "unterminated specifier", end: pos };
    }
    if (ch === quote) {
      if (hasEscape) {
        return { ok: false, label: "escaped specifier", end: pos + 1 };
      }
      return { ok: true, value: src.slice(start + 1, pos), end: pos + 1 };
    }
    pos += 1;
  }
  return { ok: false, label: "unterminated specifier", end: n };
}
function readDecodedStringLiteral(src, start) {
  const n = src.length;
  const quote = src[start];
  let pos = start + 1;
  let value = "";
  while (pos < n) {
    const ch = src[pos];
    if (ch === "\\") {
      if (pos + 1 >= n) {
        return { value, end: n };
      }
      const next = src[pos + 1];
      if (next === "\n" || next === "\u2028" || next === "\u2029") {
        pos += 2;
        continue;
      }
      if (next === "\r") {
        pos += src[pos + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (next === "x" && pos + 3 < n) {
        const hex = src.slice(pos + 2, pos + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          value += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
          continue;
        }
      }
      if (next === "u" && pos + 2 < n) {
        if (src[pos + 2] === "{") {
          let cp = 0;
          let scan = pos + 3;
          let digits = 0;
          let valid = true;
          while (scan < n && src[scan] !== "}") {
            const c = src.charCodeAt(scan);
            let digit = -1;
            if (c >= 48 && c <= 57) digit = c - 48;
            else if (c >= 65 && c <= 70) digit = c - 55;
            else if (c >= 97 && c <= 102) digit = c - 87;
            else {
              valid = false;
              break;
            }
            digits += 1;
            cp = cp <= 1114111 ? cp * 16 + digit : 1114112;
            scan += 1;
          }
          if (valid && digits > 0 && scan < n && src[scan] === "}" && cp <= 1114111) {
            value += String.fromCodePoint(cp);
            pos = scan + 1;
            continue;
          }
          pos = scan;
          continue;
        }
        if (pos + 5 < n) {
          const hex = src.slice(pos + 2, pos + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            value += String.fromCharCode(parseInt(hex, 16));
            pos += 6;
            continue;
          }
        }
      }
      switch (next) {
        case "n":
          value += "\n";
          break;
        case "r":
          value += "\r";
          break;
        case "t":
          value += "	";
          break;
        case "b":
          value += "\b";
          break;
        case "f":
          value += "\f";
          break;
        case "v":
          value += "\v";
          break;
        case "0":
          value += "\0";
          break;
        default:
          value += next;
          break;
      }
      pos += 2;
      continue;
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) {
      return { value, end: pos + 1 };
    }
    if (ch === quote) {
      return { value, end: pos + 1 };
    }
    value += ch;
    pos += 1;
  }
  return { value, end: n };
}
function validateNodeSpecifier(spec, violations, allowedNodeBuiltins) {
  if (allowedNodeBuiltins) {
    if (!allowedNodeBuiltins.has(spec)) {
      violations.add(
        spec.startsWith("node:") ? `Disallowed built-in module "${spec}" in workspace plugin launcher` : spec
      );
    }
    return;
  }
  if (spec === "node:module") {
    violations.add(
      'Disallowed built-in module "node:module" in workspace bundle'
    );
    return;
  }
  if (!spec.startsWith("node:")) {
    violations.add(spec);
  }
}
function scanBundleImports(content, opts) {
  const n = content.length;
  const violations = /* @__PURE__ */ new Set();
  const braceStack = [];
  const parenStack = [];
  const firstNewline = content.indexOf("\n");
  let i = content.startsWith("#!") ? firstNewline === -1 ? n : firstNewline + 1 : 0;
  let bracketDepth = 0;
  let canStartRegex = true;
  let atStmtStart = true;
  let nextBraceIsBlock = false;
  let prevIsDot = false;
  let lastIdentWasCond = false;
  let lastIdentWasFor = false;
  let lastIdentWasAsiKeyword = false;
  let pendingCaseLabel = false;
  let ternaryDepth = 0;
  let prevWasStmtStartIdent = false;
  let hadNewline = false;
  let pendingExportDecl = false;
  let pendingAsyncDecl = false;
  let pendingFnDecl = false;
  let pendingClassDecl = false;
  const inStatementContainer = () => parenStack.length === 0 && bracketDepth === 0 && (braceStack.length === 0 || braceStack[braceStack.length - 1] === "block");
  const resetFlags = (opts2) => {
    canStartRegex = opts2.regex;
    atStmtStart = opts2.stmtStart ?? false;
    nextBraceIsBlock = opts2.nextBlock ?? false;
    prevIsDot = opts2.dot ?? false;
    lastIdentWasCond = opts2.cond ?? false;
    lastIdentWasFor = opts2.forKw ?? false;
    lastIdentWasAsiKeyword = opts2.asi ?? false;
    prevWasStmtStartIdent = opts2.stmtIdent ?? false;
    if (!opts2.keepExport) pendingExportDecl = false;
    if (!opts2.keepAsync) pendingAsyncDecl = false;
    if (!opts2.keepFn) pendingFnDecl = false;
    if (!opts2.keepClass) pendingClassDecl = false;
  };
  const validateCallSpecifier = (kind, openParenPos) => {
    const argPos = skipTrivia(content, openParenPos + 1);
    const spec = readStaticSpecifier(content, argPos);
    if (!spec.ok) {
      violations.add(`${kind}(${spec.label})`);
      return argPos;
    }
    const afterSpec = skipTrivia(content, spec.end);
    if (content[afterSpec] !== ")") {
      violations.add(`${kind}(non-literal expression)`);
      return spec.end;
    }
    validateNodeSpecifier(spec.value, violations, opts?.allowedNodeBuiltins);
    return afterSpec + 1;
  };
  const validateFromSpecifier = (kind, afterFromPos) => {
    const specPos = skipTrivia(content, afterFromPos);
    const spec = readStaticSpecifier(content, specPos);
    if (!spec.ok) {
      violations.add(`${kind}(${spec.label})`);
      return specPos;
    }
    validateNodeSpecifier(spec.value, violations, opts?.allowedNodeBuiltins);
    return spec.end;
  };
  const readIdent = (start) => {
    let end = start + 1;
    while (end < n && isIdentPart(content, end)) {
      end += 1;
    }
    return { ident: content.slice(start, end), end };
  };
  const scanTemplateBody = (start) => {
    let pos = start;
    while (pos < n) {
      const ch = content[pos];
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "`") {
        resetFlags({ regex: false });
        hadNewline = false;
        return pos + 1;
      }
      if (ch === "$" && content[pos + 1] === "{") {
        braceStack.push("template");
        resetFlags({ regex: true });
        hadNewline = false;
        return pos + 2;
      }
      pos += 1;
    }
    return n;
  };
  while (i < n) {
    const ch = content[i];
    const code = ch.charCodeAt(0);
    if (ch === " " || ch === "	" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || code >= 128 && /\s/.test(ch)) {
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        hadNewline = true;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && content[i + 1] === "/") {
      i += 2;
      while (i < n && content[i] !== "\n" && content[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      const end = content.indexOf("*/", i);
      const commentEnd = end === -1 ? n : end;
      for (let k = i; k < commentEnd; k += 1) {
        const cc = content[k];
        if (cc === "\n" || cc === "\r" || cc === "\u2028" || cc === "\u2029") {
          hadNewline = true;
          break;
        }
      }
      i = end === -1 ? n : end + 2;
      continue;
    }
    const tokenHadNewline = hadNewline;
    hadNewline = false;
    if (ch === "/") {
      if (canStartRegex) {
        i += 1;
        let inCharClass = false;
        while (i < n) {
          const rch = content[i];
          if (rch === "\\") {
            i += 2;
            continue;
          }
          if (rch === "\n" || rch === "\r") {
            break;
          }
          if (rch === "[") {
            inCharClass = true;
          } else if (rch === "]") {
            inCharClass = false;
          } else if (rch === "/" && !inCharClass) {
            i += 1;
            while (i < n && /[A-Za-z]/.test(content[i])) {
              i += 1;
            }
            break;
          }
          i += 1;
        }
        resetFlags({ regex: false });
        continue;
      }
      resetFlags({ regex: true });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(content, i);
      resetFlags({ regex: false });
      continue;
    }
    if (ch === "`") {
      i = scanTemplateBody(i + 1);
      continue;
    }
    if (isIdentStart(content, i)) {
      const isPropertyAccess = prevIsDot;
      const wasAtStmtStart = atStmtStart;
      const wasAfterExportDecl = pendingExportDecl;
      const wasAfterAsyncDecl = pendingAsyncDecl;
      prevIsDot = false;
      const { ident, end } = readIdent(i);
      if (ident === "createRequire" || ident === "getBuiltinModule") {
        violations.add(ident);
      }
      if (opts?.allowedNodeBuiltins && (ident === "binding" || ident === "_linkedBinding")) {
        violations.add(ident);
      }
      if (!isPropertyAccess && ident === "import") {
        const afterImport = skipTrivia(content, end);
        const nextCh = content[afterImport];
        if (nextCh === "(") {
          i = validateCallSpecifier("import", afterImport);
          resetFlags({ regex: false });
          continue;
        }
        if (nextCh === ".") {
          i = end;
          resetFlags({ regex: false });
          continue;
        }
        if (nextCh === ":") {
          i = afterImport + 1;
          resetFlags({ regex: true, stmtStart: prevWasStmtStartIdent });
          continue;
        }
        if (nextCh === '"' || nextCh === "'" || nextCh === "`") {
          i = validateFromSpecifier("import", afterImport);
          resetFlags({ regex: false, stmtStart: inStatementContainer() });
          continue;
        }
        let j = afterImport;
        let braceDepth = 0;
        let sawBinding = false;
        let sawCloseBrace = false;
        let done = false;
        while (j < n) {
          j = skipTrivia(content, j);
          if (j >= n) break;
          const ich = content[j];
          if (ich === "{") {
            braceDepth += 1;
            sawBinding = true;
            j += 1;
            continue;
          }
          if (ich === "}") {
            if (braceDepth > 0) braceDepth -= 1;
            if (braceDepth === 0) sawCloseBrace = true;
            j += 1;
            continue;
          }
          if (ich === "," || ich === "*") {
            sawBinding = true;
            j += 1;
            continue;
          }
          if (ich === '"' || ich === "'" || ich === "`") {
            if (braceDepth > 0) {
              const str = readDecodedStringLiteral(content, j);
              if (str.value === "createRequire") {
                violations.add("createRequire");
              }
              j = str.end;
              continue;
            }
            break;
          }
          if (isIdentStart(content, j)) {
            const clauseTok = readIdent(j);
            if (clauseTok.ident === "createRequire") {
              violations.add("createRequire");
            }
            if (braceDepth === 0 && clauseTok.ident === "from") {
              const peek = skipTrivia(content, clauseTok.end);
              if (sawCloseBrace || sawBinding || content[peek] === '"' || content[peek] === "'" || content[peek] === "`") {
                i = validateFromSpecifier("import", clauseTok.end);
                done = true;
                break;
              }
            }
            sawBinding = true;
            j = clauseTok.end;
            continue;
          }
          break;
        }
        if (!done) {
          violations.add("import(unparsed)");
          i = j;
        }
        resetFlags({ regex: false, stmtStart: inStatementContainer() });
        continue;
      }
      if (!isPropertyAccess && ident === "export") {
        const afterExport = skipTrivia(content, end);
        const nextCh = content[afterExport];
        if (nextCh === ":") {
          i = afterExport + 1;
          resetFlags({ regex: true, stmtStart: prevWasStmtStartIdent });
          continue;
        }
        if (nextCh === "*") {
          let j = skipTrivia(content, afterExport + 1);
          let kw = "";
          let kwEnd = j;
          if (j < n && isIdentStart(content, j)) {
            const tok = readIdent(j);
            kw = tok.ident;
            kwEnd = tok.end;
            if (kw === "as") {
              j = skipTrivia(content, kwEnd);
              if (content[j] === '"' || content[j] === "'" || content[j] === "`") {
                const str = readDecodedStringLiteral(content, j);
                if (str.value === "createRequire") {
                  violations.add("createRequire");
                }
                j = str.end;
              } else if (j < n && isIdentStart(content, j)) {
                const nsTok = readIdent(j);
                if (nsTok.ident === "createRequire") {
                  violations.add("createRequire");
                }
                j = nsTok.end;
              }
              j = skipTrivia(content, j);
              if (j < n && isIdentStart(content, j)) {
                const fromTok = readIdent(j);
                kw = fromTok.ident;
                kwEnd = fromTok.end;
              } else {
                kw = "";
              }
            }
          }
          if (kw === "from") {
            i = validateFromSpecifier("export", kwEnd);
          } else {
            violations.add("export(unparsed)");
            i = j;
          }
          resetFlags({ regex: false, stmtStart: inStatementContainer() });
          continue;
        }
        if (nextCh === "{") {
          let j = afterExport + 1;
          let braceDepth = 1;
          while (j < n && braceDepth > 0) {
            j = skipTrivia(content, j);
            if (j >= n) break;
            const ech = content[j];
            if (ech === "{") {
              braceDepth += 1;
              j += 1;
            } else if (ech === "}") {
              braceDepth -= 1;
              j += 1;
            } else if (ech === '"' || ech === "'" || ech === "`") {
              const str = readDecodedStringLiteral(content, j);
              if (str.value === "createRequire") {
                violations.add("createRequire");
              }
              j = str.end;
            } else if (isIdentStart(content, j)) {
              const eTok = readIdent(j);
              if (eTok.ident === "createRequire") {
                violations.add("createRequire");
              }
              j = eTok.end;
            } else {
              j += 1;
            }
          }
          const afterBrace = skipTrivia(content, j);
          if (afterBrace < n && isIdentStart(content, afterBrace)) {
            const maybeFrom = readIdent(afterBrace);
            if (maybeFrom.ident === "from") {
              i = validateFromSpecifier("export", maybeFrom.end);
              resetFlags({ regex: false, stmtStart: inStatementContainer() });
              continue;
            }
          }
          i = afterBrace;
          resetFlags({ regex: false, stmtStart: inStatementContainer() });
          continue;
        }
        i = afterExport;
        resetFlags({ regex: true });
        pendingExportDecl = true;
        continue;
      }
      if (ident === "require") {
        if (opts?.allowedNodeBuiltins) {
          if (isPropertyAccess) {
            violations.add("require(property-access)");
            i = end;
            resetFlags({ regex: false });
            continue;
          }
          const afterReq = skipTrivia(content, end);
          if (content[afterReq] !== "(") {
            violations.add("require(non-direct-call)");
            i = end;
            resetFlags({ regex: false });
            continue;
          }
          i = validateCallSpecifier("require", afterReq);
          resetFlags({ regex: false });
          continue;
        }
        if (!isPropertyAccess) {
          const afterReq = skipTrivia(content, end);
          let callParenPos = -1;
          if (content[afterReq] === "(") {
            callParenPos = afterReq;
          } else if (content[afterReq] === "?" && content[afterReq + 1] === ".") {
            const afterOpt = skipTrivia(content, afterReq + 2);
            if (content[afterOpt] === "(") {
              callParenPos = afterOpt;
            }
          }
          if (callParenPos !== -1) {
            i = validateCallSpecifier("require", callParenPos);
            resetFlags({ regex: false });
            continue;
          }
        }
      }
      const isDeclPos = wasAtStmtStart || tokenHadNewline && !canStartRegex && inStatementContainer();
      const isDefaultAfterExport = !isPropertyAccess && ident === "default" && wasAfterExportDecl;
      const isAsyncDecl = !isPropertyAccess && ident === "async" && (isDeclPos || wasAfterExportDecl);
      const isFnDecl = !isPropertyAccess && ident === "function" && (isDeclPos || wasAfterExportDecl || wasAfterAsyncDecl);
      const isClassDecl = !isPropertyAccess && ident === "class" && (isDeclPos || wasAfterExportDecl);
      const isForKw = !isPropertyAccess && ident === "for";
      const isForAwait = !isPropertyAccess && ident === "await" && lastIdentWasFor;
      const isCaseLabel = !isPropertyAccess && (ident === "case" || ident === "default" && !wasAfterExportDecl) && inStatementContainer();
      const isKeyword = !isPropertyAccess && (COND_KEYWORDS.has(ident) || BLOCK_KEYWORDS.has(ident) || REGEX_PRECEDING_KEYWORDS.has(ident));
      const keepFn = pendingFnDecl && !isFnDecl && !isClassDecl && !isAsyncDecl;
      const keepClass = pendingClassDecl && !isFnDecl && !isClassDecl && !isAsyncDecl;
      resetFlags({
        regex: isDefaultAfterExport || !isPropertyAccess && REGEX_PRECEDING_KEYWORDS.has(ident),
        cond: !isPropertyAccess && COND_KEYWORDS.has(ident) || isForAwait,
        forKw: isForKw,
        asi: !isPropertyAccess && ASI_KEYWORDS.has(ident),
        nextBlock: !isPropertyAccess && BLOCK_KEYWORDS.has(ident),
        stmtIdent: wasAtStmtStart && !isPropertyAccess && !isKeyword,
        keepExport: isDefaultAfterExport,
        keepFn,
        keepClass
      });
      if (isCaseLabel) pendingCaseLabel = true;
      if (isAsyncDecl) pendingAsyncDecl = true;
      if (isFnDecl) pendingFnDecl = true;
      if (isClassDecl) pendingClassDecl = true;
      i = end;
      continue;
    }
    if (code >= 48 && code <= 57) {
      i += 1;
      while (i < n) {
        const nch = content[i];
        const ncode = nch.charCodeAt(0);
        if (ncode >= 48 && ncode <= 57 || ncode >= 65 && ncode <= 90 || ncode >= 97 && ncode <= 122 || ncode === 95) {
          i += 1;
          continue;
        }
        if (nch === "." && i + 1 < n && content.charCodeAt(i + 1) >= 48 && content.charCodeAt(i + 1) <= 57) {
          i += 1;
          continue;
        }
        break;
      }
      resetFlags({ regex: false });
      continue;
    }
    if (ch === ".") {
      if (content[i + 1] === "." && content[i + 2] === ".") {
        i += 3;
        resetFlags({ regex: true });
      } else {
        i += 1;
        resetFlags({ regex: false, dot: true, keepClass: pendingClassDecl });
      }
      continue;
    }
    if (ch === "(") {
      parenStack.push(
        lastIdentWasCond ? "cond" : pendingFnDecl ? "fn_decl" : "expr"
      );
      resetFlags({ regex: true, keepClass: pendingClassDecl });
      i += 1;
      continue;
    }
    if (ch === ")") {
      const parenKind = parenStack.pop() ?? "expr";
      resetFlags({
        regex: parenKind === "cond",
        stmtStart: parenKind === "cond",
        nextBlock: parenKind === "fn_decl",
        keepClass: pendingClassDecl
      });
      i += 1;
      continue;
    }
    if (ch === "{") {
      const isBlock = nextBraceIsBlock || atStmtStart || tokenHadNewline && (!canStartRegex || lastIdentWasAsiKeyword) && inStatementContainer() || pendingClassDecl && parenStack.length === 0 && bracketDepth === 0;
      if (isBlock) pendingCaseLabel = false;
      braceStack.push(isBlock ? "block" : "expr");
      resetFlags({
        regex: true,
        stmtStart: isBlock,
        keepClass: pendingClassDecl && (!isBlock || parenStack.length > 0 || bracketDepth > 0)
      });
      i += 1;
      continue;
    }
    if (ch === "}") {
      const kind = braceStack.pop();
      if (kind === "template") {
        i = scanTemplateBody(i + 1);
        continue;
      }
      const wasBlock = kind === "block";
      if (wasBlock) pendingCaseLabel = false;
      resetFlags({
        regex: wasBlock,
        stmtStart: wasBlock && inStatementContainer(),
        keepClass: pendingClassDecl
      });
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      resetFlags({ regex: true, keepClass: pendingClassDecl });
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      resetFlags({ regex: false, keepClass: pendingClassDecl });
      i += 1;
      continue;
    }
    if (ch === ";") {
      pendingCaseLabel = false;
      resetFlags({ regex: true, stmtStart: inStatementContainer() });
      i += 1;
      continue;
    }
    if (ch === "?") {
      if (content[i + 1] === "?") {
        resetFlags({ regex: true });
        i += 2;
        continue;
      }
      if (content[i + 1] !== "." && braceStack[braceStack.length - 1] !== "expr") {
        ternaryDepth += 1;
      }
      resetFlags({ regex: true });
      i += 1;
      continue;
    }
    if (ch === ":") {
      const inNonExprBrace = braceStack[braceStack.length - 1] !== "expr";
      let isCaseColon = false;
      if (inNonExprBrace) {
        if (ternaryDepth > 0) {
          ternaryDepth -= 1;
        } else if (pendingCaseLabel && inStatementContainer()) {
          isCaseColon = true;
          pendingCaseLabel = false;
        }
      }
      resetFlags({
        regex: true,
        stmtStart: prevWasStmtStartIdent || isCaseColon
      });
      i += 1;
      continue;
    }
    if (ch === "*" && pendingFnDecl) {
      resetFlags({ regex: false, keepFn: true });
      i += 1;
      continue;
    }
    if (ch === "=" && content[i + 1] === ">") {
      resetFlags({ regex: true, nextBlock: true, keepClass: pendingClassDecl });
      i += 2;
      continue;
    }
    if ((ch === "+" || ch === "-") && content[i + 1] === ch) {
      resetFlags({ regex: false });
      i += 2;
      continue;
    }
    resetFlags({ regex: true });
    i += 1;
  }
  return [...violations].sort();
}
function validateBundleText(content, byteLength) {
  if (!Number.isFinite(byteLength) || byteLength <= 0 || byteLength > MAX_BUNDLE_BYTES || Buffer.byteLength(content, "utf8") > MAX_BUNDLE_BYTES) {
    throw new Error(
      `Invalid bundle size: must be between 1 and ${MAX_BUNDLE_BYTES} bytes`
    );
  }
  if (!content.startsWith("#!/usr/bin/env node\n")) {
    throw new Error(
      'Invalid bundle: must start with "#!/usr/bin/env node\\n"'
    );
  }
  const violations = scanBundleImports(content);
  if (violations.length > 0) {
    const hasDisallowedBuiltin = violations.some(
      (v) => v.startsWith("Disallowed built-in module ")
    );
    if (hasDisallowedBuiltin && violations.length === 1) {
      throw new Error(`Invalid bundle: ${violations[0]}`);
    }
    throw new Error(
      `Invalid bundle: contains ${hasDisallowedBuiltin ? "disallowed" : "non-node:*"} import(s): ${violations.join(", ")}`
    );
  }
}
function joinPosix(baseDir, relPosix) {
  return path13.join(baseDir, ...relPosix.split("/"));
}
async function statNoSymlink(baseDir, relPosix, label) {
  const parts = relPosix.split("/").filter((part) => part.length > 0);
  let current = path13.resolve(baseDir);
  for (let i = 0; i < parts.length; i += 1) {
    current = path13.join(current, parts[i]);
    assertInsideDir(baseDir, current);
    let st;
    try {
      st = await lstat9(current);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(
        `Expected directory parent at ${label} path: ${relPosix}`
      );
    }
    if (i === parts.length - 1) {
      return st;
    }
  }
  return null;
}
async function readRegularFileWithStatNoSymlink(baseDir, relPosix, label, maxBytes) {
  const parts = relPosix.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new Error(`Invalid empty path at ${label}`);
  }
  let current = path13.resolve(baseDir);
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path13.join(current, parts[i]);
    assertInsideDir(baseDir, current);
    let st;
    try {
      st = await lstat9(current);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
    if (!st.isDirectory()) {
      throw new Error(
        `Expected directory parent at ${label} path: ${relPosix}`
      );
    }
  }
  const fullPath = path13.join(current, parts[parts.length - 1]);
  assertInsideDir(baseDir, fullPath);
  const noFollowFlag = fsConstants6.O_NOFOLLOW ?? 0;
  if (noFollowFlag === 0) {
    let leafStat;
    try {
      leafStat = await lstat9(fullPath);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
    if (leafStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
  }
  let fh;
  try {
    fh = await open7(fullPath, fsConstants6.O_RDONLY | noFollowFlag);
  } catch (err) {
    if (isEnoent(err)) return null;
    const code = err.code;
    if (code === "ELOOP") {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Expected regular file at ${label} path: ${relPosix}`);
    }
    if (maxBytes !== void 0 && st.size > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size (${maxBytes} bytes) at ${label} path: ${relPosix}`
      );
    }
    const buf = await fh.readFile();
    if (maxBytes !== void 0 && buf.byteLength > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size (${maxBytes} bytes) at ${label} path: ${relPosix}`
      );
    }
    return { buf, st };
  } finally {
    await fh.close();
  }
}
async function readRegularFileNoSymlink(baseDir, relPosix, label, maxBytes) {
  const result = await readRegularFileWithStatNoSymlink(
    baseDir,
    relPosix,
    label,
    maxBytes
  );
  return result ? result.buf : null;
}
async function requireUpstreamFile(stageDir, relPosix, maxBytes) {
  const buf = await readRegularFileNoSymlink(
    stageDir,
    relPosix,
    "upstream",
    maxBytes
  );
  if (!buf) {
    throw new Error(`Missing required upstream file: ${relPosix}`);
  }
  return buf;
}
function parseUpstreamVersion(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in upstream ${VERSION_REL_PATH}`);
  }
  if (!isPlainObject(parsed) || parsed.name !== "perry-agent" || parsed.schema_ver !== 1 || typeof parsed.version !== "string" || parsed.version.trim().length === 0) {
    throw new Error(
      `Invalid upstream ${VERSION_REL_PATH}: expected name="perry-agent", non-empty version, schema_ver=1`
    );
  }
  return parsed.version.trim();
}
function parseWorkspaceVersion(buf) {
  if (!buf) return null;
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    if (isPlainObject(parsed) && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
  }
  return null;
}
function assertNoPluginSecrets(raw, relPosix) {
  for (const pattern of PLUGIN_SECRET_PATTERNS) {
    if (pattern.test(raw)) {
      throw new Error(
        `Invalid upstream ${relPosix}: contains forbidden secret token or key reference`
      );
    }
  }
}
function validateWorkspacePluginFiles(pluginRaw, mcpRaw) {
  const [pluginRel, mcpRel] = WORKSPACE_PLUGIN_FILES;
  assertNoPluginSecrets(pluginRaw, pluginRel);
  assertNoPluginSecrets(mcpRaw, mcpRel);
  let pluginParsed;
  try {
    pluginParsed = JSON.parse(pluginRaw);
  } catch {
    throw new Error(`Invalid JSON in upstream ${pluginRel}`);
  }
  assertNoPluginSecrets(JSON.stringify(pluginParsed), pluginRel);
  if (!isPlainObject(pluginParsed) || pluginParsed.name !== "perry-workspace" || typeof pluginParsed.version !== "string" || pluginParsed.version.trim().length === 0) {
    throw new Error(
      `Invalid upstream ${pluginRel}: expected name="perry-workspace" and non-empty string version`
    );
  }
  let mcpParsed;
  try {
    mcpParsed = JSON.parse(mcpRaw);
  } catch {
    throw new Error(`Invalid JSON in upstream ${mcpRel}`);
  }
  assertNoPluginSecrets(JSON.stringify(mcpParsed), mcpRel);
  if (!isPlainObject(mcpParsed) || Object.keys(mcpParsed).length !== 1 || !isPlainObject(mcpParsed.mcpServers)) {
    throw new Error(
      `Invalid upstream ${mcpRel}: expected object with sole key "mcpServers"`
    );
  }
  const serverKeys = Object.keys(mcpParsed.mcpServers);
  if (serverKeys.length !== 1 || serverKeys[0] !== "perry-agent") {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers must contain only "perry-agent"`
    );
  }
  const server = mcpParsed.mcpServers["perry-agent"];
  if (!isPlainObject(server)) {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers["perry-agent"] must be an object`
    );
  }
  const entryKeys = Object.keys(server).sort();
  if (entryKeys.length !== 2 || entryKeys[0] !== "args" || entryKeys[1] !== "command") {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers["perry-agent"] must have exact keys ["command", "args"]`
    );
  }
  if (server.command !== "node") {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers["perry-agent"].command must be "node"`
    );
  }
  if (!Array.isArray(server.args) || server.args.length !== 2 || server.args[0] !== "-e" || typeof server.args[1] !== "string") {
    throw new Error(
      `Invalid upstream ${mcpRel}: args must be ["-e", "<launcher script>"]`
    );
  }
  const script = server.args[1];
  const scriptBytes = Buffer.byteLength(script, "utf8");
  if (script.trim().length === 0 || scriptBytes > MAX_PLUGIN_SCRIPT_BYTES) {
    throw new Error(
      `Invalid upstream ${mcpRel}: launcher script must be between 1 and ${MAX_PLUGIN_SCRIPT_BYTES} UTF-8 bytes`
    );
  }
  for (const pattern of PLUGIN_DYNAMIC_CODE_PATTERNS) {
    if (pattern.test(script)) {
      throw new Error(
        `Invalid upstream ${mcpRel}: launcher script must not use eval or Function constructor`
      );
    }
  }
  const importViolations = scanBundleImports(script, {
    allowedNodeBuiltins: ALLOWED_PLUGIN_NODE_BUILTINS
  });
  if (importViolations.length > 0) {
    throw new Error(
      `Invalid upstream ${mcpRel}: disallowed import(s) in launcher script: ${importViolations.join(", ")}`
    );
  }
}
function extractUpstreamRuleBody(raw, relPosix) {
  const lines = raw.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
  const starts = [];
  const ends = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === FENCE_START) starts.push(i);
    if (trimmed === FENCE_END) ends.push(i);
  }
  if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) {
    throw new Error(
      `Malformed ${FENCE_START} / ${FENCE_END} markers in upstream ${relPosix}`
    );
  }
  const body = lines.slice(starts[0] + 1, ends[0]).join("").replace(/\r\n/g, "\n").trimEnd();
  if (body.trim().length === 0) {
    throw new Error(`Empty managed rule body in upstream ${relPosix}`);
  }
  const canonical = `${FENCE_START}
${body}
${FENCE_END}
`;
  if (Buffer.byteLength(canonical, "utf8") >= MAX_RULE_BYTES) {
    throw new Error(
      `Upstream ${relPosix} fenced block must be strictly < ${MAX_RULE_BYTES} UTF-8 bytes`
    );
  }
  return body;
}
async function collectSkillTree(baseDir, skillRelPosix, label) {
  const files = /* @__PURE__ */ new Map();
  const dirs = /* @__PURE__ */ new Set();
  async function walk(relDir) {
    const fullDir = joinPosix(baseDir, relDir);
    assertInsideDir(baseDir, fullDir);
    const entries = await readdir7(fullDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = `${relDir}/${entry.name}`;
      const childFull = joinPosix(baseDir, childRel);
      assertInsideDir(baseDir, childFull);
      const st = await lstat9(childFull);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in ${label} skill dir: ${childRel}`);
      }
      if (st.isDirectory()) {
        dirs.add(childRel);
        await walk(childRel);
      } else if (st.isFile()) {
        const buf = await readRegularFileNoSymlink(
          baseDir,
          childRel,
          `${label} skill`
        );
        if (!buf) {
          throw new Error(
            `Missing file while reading ${label} skill dir: ${childRel}`
          );
        }
        files.set(childRel, buf);
      } else {
        throw new Error(
          `Refusing non-regular entry in ${label} skill dir: ${childRel}`
        );
      }
    }
  }
  await walk(skillRelPosix);
  return { files, dirs };
}
async function collectUpstreamSkills(stageDir, rootRelPosix) {
  const rootStat = await statNoSymlink(stageDir, rootRelPosix, "upstream");
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Missing required upstream skill root: ${rootRelPosix}`);
  }
  const result = /* @__PURE__ */ new Map();
  const entries = await readdir7(joinPosix(stageDir, rootRelPosix), {
    withFileTypes: true
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
    const skillRel = `${rootRelPosix}/${entry.name}`;
    const st = await lstat9(joinPosix(stageDir, skillRel));
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at upstream skill dir: ${skillRel}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Expected directory at upstream skill entry: ${skillRel}`);
    }
    result.set(
      entry.name,
      await collectSkillTree(stageDir, skillRel, "upstream")
    );
  }
  return result;
}
async function pruneEmptyParentDirs(workspaceDir, removedFilePath, stopDir) {
  const resolvedStopDir = path13.resolve(stopDir);
  let parentDir = path13.dirname(path13.resolve(removedFilePath));
  while (parentDir !== resolvedStopDir && parentDir.startsWith(resolvedStopDir + path13.sep)) {
    assertInsideDir(workspaceDir, parentDir);
    try {
      await rmdir2(parentDir);
    } catch (err) {
      if (isEnoent(err)) {
        parentDir = path13.dirname(parentDir);
        continue;
      }
      const code = err.code;
      if (code === "ENOTEMPTY" || code === "EEXIST") {
        break;
      }
      throw err;
    }
    parentDir = path13.dirname(parentDir);
  }
}
async function cloneUpstreamRepo(sourceUrl, ref, stageDir) {
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1"
  };
  delete gitEnv.PERRY_VAULT_KEY;
  try {
    await execFileAsync3(
      "git",
      [
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "protocol.http.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.symlinks=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.fsmonitor=false",
        "clone",
        "--depth",
        "1",
        "--branch",
        ref,
        "--",
        sourceUrl,
        stageDir
      ],
      {
        timeout: 6e4,
        maxBuffer: 1024 * 1024,
        env: gitEnv
      }
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown git clone error";
    throw new Error(
      redactUrlAndSecrets(`Failed to clone ${sourceUrl} (${ref}): ${detail}`)
    );
  }
}
async function runSelfUpdate(opts = {}) {
  const workspaceDir = opts.workspaceDir ? path13.resolve(opts.workspaceDir) : process.cwd();
  const ref = validateSelfUpdateRef(opts.ref ?? DEFAULT_SELF_UPDATE_REF);
  const validatedSource = await validateSelfUpdateSource(
    opts.source ?? DEFAULT_SELF_UPDATE_SOURCE
  );
  const dryRun = Boolean(opts.dryRun);
  const skipWorkflows = Boolean(opts.skipWorkflows);
  let tempStageDir;
  try {
    const stageDir = validatedSource.kind === "local_dir" ? validatedSource.value : await (async () => {
      tempStageDir = await mkdtemp2(
        path13.join(os8.tmpdir(), "perry-self-update-")
      );
      await cloneUpstreamRepo(validatedSource.value, ref, tempStageDir);
      return tempStageDir;
    })();
    const writes = [];
    const removals = [];
    const skippedWorkflows = [];
    const upstreamBundleBuf = await requireUpstreamFile(
      stageDir,
      BUNDLE_REL_PATH,
      MAX_BUNDLE_BYTES
    );
    const upstreamBundleText = upstreamBundleBuf.toString("utf8");
    validateBundleText(upstreamBundleText, upstreamBundleBuf.byteLength);
    const existingBundle = await readRegularFileWithStatNoSymlink(
      workspaceDir,
      BUNDLE_REL_PATH,
      "workspace"
    );
    const existingBundleBuf = existingBundle?.buf ?? null;
    const existingBundleStat = existingBundle?.st ?? null;
    const needsBundleModeFix = process.platform !== "win32" && existingBundleStat !== null && (existingBundleStat.mode & 511) !== 493;
    if (!existingBundleBuf || !existingBundleBuf.equals(upstreamBundleBuf) || needsBundleModeFix) {
      writes.push({
        relPosix: BUNDLE_REL_PATH,
        content: upstreamBundleText,
        mode: 493,
        forceMode: true
      });
    }
    const upstreamVersionBuf = await requireUpstreamFile(
      stageDir,
      VERSION_REL_PATH
    );
    const upstreamVersionText = upstreamVersionBuf.toString("utf8");
    const toVersion = parseUpstreamVersion(upstreamVersionText);
    const existingVersionBuf = await readRegularFileNoSymlink(
      workspaceDir,
      VERSION_REL_PATH,
      "workspace"
    );
    const fromVersion = parseWorkspaceVersion(existingVersionBuf);
    if (!existingVersionBuf || !existingVersionBuf.equals(upstreamVersionBuf)) {
      writes.push({
        relPosix: VERSION_REL_PATH,
        content: upstreamVersionText,
        mode: 420
      });
    }
    for (const ruleFile of RULE_FILES) {
      const upstreamRuleBuf = await requireUpstreamFile(stageDir, ruleFile);
      const body = extractUpstreamRuleBody(
        upstreamRuleBuf.toString("utf8"),
        ruleFile
      );
      const existingRuleBuf = await readRegularFileNoSymlink(
        workspaceDir,
        ruleFile,
        "workspace"
      );
      const existingRuleText = existingRuleBuf ? existingRuleBuf.toString("utf8") : "";
      const nextRuleText = upsertFencedBlock(existingRuleText, body);
      if (!existingRuleBuf || nextRuleText !== existingRuleText) {
        writes.push({ relPosix: ruleFile, content: nextRuleText, mode: 420 });
      }
    }
    for (const rootRel of SKILL_ROOTS) {
      const upstreamSkills = await collectUpstreamSkills(stageDir, rootRel);
      const existingRootStat = await statNoSymlink(
        workspaceDir,
        rootRel,
        "workspace"
      );
      if (existingRootStat && !existingRootStat.isDirectory()) {
        throw new Error(`Expected directory at workspace path: ${rootRel}`);
      }
      const existingSkillNames = /* @__PURE__ */ new Set();
      if (existingRootStat) {
        const entries = await readdir7(joinPosix(workspaceDir, rootRel), {
          withFileTypes: true
        });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
          const skillRel = `${rootRel}/${entry.name}`;
          const st = await lstat9(joinPosix(workspaceDir, skillRel));
          if (st.isSymbolicLink()) {
            throw new Error(
              `Refusing symlink at workspace skill dir: ${skillRel}`
            );
          }
          if (!st.isDirectory()) {
            if (upstreamSkills.has(entry.name)) {
              throw new Error(
                `Expected directory at workspace skill entry: ${skillRel}`
              );
            }
            continue;
          }
          if (!upstreamSkills.has(entry.name)) {
            removals.push({ relPosix: skillRel, kind: "dir" });
          } else {
            existingSkillNames.add(entry.name);
          }
        }
      }
      for (const [skillName, upstreamTree] of upstreamSkills) {
        const skillRel = `${rootRel}/${skillName}`;
        const existingTree = existingSkillNames.has(skillName) ? await collectSkillTree(workspaceDir, skillRel, "workspace") : { files: /* @__PURE__ */ new Map(), dirs: /* @__PURE__ */ new Set() };
        for (const fileRel of upstreamTree.files.keys()) {
          if (existingTree.dirs.has(fileRel)) {
            throw new Error(
              `File/directory conflict at workspace skill path: ${fileRel}`
            );
          }
        }
        for (const dirRel of upstreamTree.dirs) {
          if (existingTree.files.has(dirRel)) {
            throw new Error(
              `Directory/file conflict at workspace skill path: ${dirRel}`
            );
          }
        }
        for (const [fileRel, upstreamBuf] of upstreamTree.files) {
          const existingBuf = existingTree.files.get(fileRel);
          if (!existingBuf || !existingBuf.equals(upstreamBuf)) {
            writes.push({
              relPosix: fileRel,
              content: upstreamBuf.toString("utf8"),
              mode: 420
            });
          }
        }
        for (const existingFileRel of existingTree.files.keys()) {
          if (!upstreamTree.files.has(existingFileRel)) {
            removals.push({
              relPosix: existingFileRel,
              kind: "file",
              stopDirRelPosix: skillRel
            });
          }
        }
      }
    }
    const [pluginRel, mcpRel] = WORKSPACE_PLUGIN_FILES;
    const upstreamPluginBuf = await readRegularFileNoSymlink(
      stageDir,
      pluginRel,
      "upstream",
      MAX_PLUGIN_FILE_BYTES
    );
    const upstreamMcpBuf = await readRegularFileNoSymlink(
      stageDir,
      mcpRel,
      "upstream",
      MAX_PLUGIN_FILE_BYTES
    );
    if (upstreamPluginBuf === null !== (upstreamMcpBuf === null)) {
      throw new Error(
        `Partial upstream workspace plugin: both ${pluginRel} and ${mcpRel} are required when present`
      );
    }
    if (upstreamPluginBuf && upstreamMcpBuf) {
      const pluginText = upstreamPluginBuf.toString("utf8");
      const mcpText = upstreamMcpBuf.toString("utf8");
      validateWorkspacePluginFiles(pluginText, mcpText);
      for (const [relPosix, upstreamBuf, text] of [
        [pluginRel, upstreamPluginBuf, pluginText],
        [mcpRel, upstreamMcpBuf, mcpText]
      ]) {
        const existingBuf = await readRegularFileNoSymlink(
          workspaceDir,
          relPosix,
          "workspace"
        );
        if (!existingBuf || !existingBuf.equals(upstreamBuf)) {
          writes.push({ relPosix, content: text, mode: 420 });
        }
      }
    }
    for (const filename of MANAGED_WORKFLOW_FILES) {
      const wfRel = `.github/workflows/${filename}`;
      const upstreamWfBuf = await requireUpstreamFile(stageDir, wfRel);
      const existingWfBuf = await readRegularFileNoSymlink(
        workspaceDir,
        wfRel,
        "workspace"
      );
      const differs = !existingWfBuf || !existingWfBuf.equals(upstreamWfBuf);
      if (skipWorkflows) {
        if (differs) skippedWorkflows.push(filename);
      } else if (differs) {
        writes.push({
          relPosix: wfRel,
          content: upstreamWfBuf.toString("utf8"),
          mode: 420
        });
      }
    }
    const updated = [...new Set(writes.map((w) => w.relPosix))].sort();
    const removed = [...new Set(removals.map((r) => r.relPosix))].sort();
    skippedWorkflows.sort();
    if (!dryRun) {
      for (const removal of removals) {
        const targetPath = joinPosix(workspaceDir, removal.relPosix);
        assertInsideDir(workspaceDir, targetPath);
        await rm5(targetPath, {
          recursive: removal.kind === "dir",
          force: true
        });
        if (removal.kind === "file" && removal.stopDirRelPosix) {
          await pruneEmptyParentDirs(
            workspaceDir,
            targetPath,
            joinPosix(workspaceDir, removal.stopDirRelPosix)
          );
        }
      }
      for (const write of writes) {
        const targetPath = joinPosix(workspaceDir, write.relPosix);
        assertInsideDir(workspaceDir, targetPath);
        await writeFileAtomic(targetPath, write.content, write.mode);
        if (write.forceMode && process.platform !== "win32") {
          await chmod2(targetPath, write.mode);
        }
      }
    }
    return {
      source: redactUrlAndSecrets(validatedSource.value),
      ref,
      dryRun,
      skipWorkflows,
      fromVersion,
      toVersion,
      changed: updated.length > 0 || removed.length > 0,
      updated,
      removed,
      skippedWorkflows
    };
  } finally {
    if (tempStageDir) {
      await rm5(tempStageDir, { recursive: true, force: true });
    }
  }
}

// src/core/engine.ts
import { randomUUID as randomUUID5 } from "node:crypto";

// src/vault/git-sync.ts
import { execFile as execFile6 } from "node:child_process";
import { stat as stat2 } from "node:fs/promises";
import path14 from "node:path";
var SECRET_TOKEN_REGEX2 = /perry_v1_[A-Za-z0-9_-]{16,}/;
var COMMIT_MESSAGE_REGEX = /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
var MAX_BLOB_BUFFER = 50 * 1024 * 1024;
var GIT_TIMEOUT_MS = 3e4;
function execGitBuffer(repoDir, args, timeoutMs = GIT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile6(
      "git",
      args,
      {
        cwd: repoDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        encoding: "buffer",
        maxBuffer: MAX_BLOB_BUFFER,
        timeout: timeoutMs,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          const cmdLabel = args[0] === "-c" ? "commit" : args[0];
          const detail = stderr ? stderr.toString("utf8").trim() : err.message;
          reject(new Error(`git ${cmdLabel} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}
async function execGitText(repoDir, args, timeoutMs) {
  const buf = await execGitBuffer(repoDir, args, timeoutMs);
  return buf.toString("utf8");
}
async function isGitWorkTree(dir) {
  try {
    const out = await execGitText(
      dir,
      ["rev-parse", "--is-inside-work-tree"],
      3e3
    );
    return out.trim() === "true";
  } catch {
    return false;
  }
}
async function hasGitConfigValue(repoDir, key) {
  try {
    const out = await execGitText(repoDir, ["config", "--get", key], 3e3);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}
function isForbiddenFilename(filePath) {
  const base = path14.posix.basename(filePath).toLowerCase();
  return base === ".env" || base.startsWith(".env.") || base.endsWith(".key");
}
async function pathExists2(targetPath) {
  try {
    await stat2(targetPath);
    return true;
  } catch {
    return false;
  }
}
async function assertNoSecretLeaks(repoDir) {
  const rawList = await execGitText(repoDir, [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--diff-filter=ACMRT"
  ]);
  const stagedFiles = rawList.split("\0").filter((entry) => entry.length > 0);
  for (const filePath of stagedFiles) {
    if (isForbiddenFilename(filePath)) {
      throw new Error(`Refusing to commit forbidden secret file: ${filePath}`);
    }
    if (SECRET_TOKEN_REGEX2.test(filePath)) {
      throw new Error(
        "Refusing to commit staged path matching perry_v1_* secret token pattern"
      );
    }
    const blob = await execGitBuffer(repoDir, ["show", `:0:${filePath}`]);
    if (SECRET_TOKEN_REGEX2.test(blob.toString("latin1"))) {
      throw new Error(
        `Refusing to commit secret token matching perry_v1_* in staged file: ${filePath}`
      );
    }
  }
}
async function commitVaultChanges(repoDir, now = /* @__PURE__ */ new Date()) {
  const hasVaultDir = await pathExists2(path14.join(repoDir, "vault"));
  const trackedVault = hasVaultDir ? "" : await execGitText(repoDir, ["ls-files", "-z", "--", "vault/"]);
  if (hasVaultDir || trackedVault.length > 0) {
    await execGitBuffer(repoDir, ["add", "--", "vault/"]);
  }
  const stagedRaw = await execGitText(repoDir, ["diff", "--cached", "--name-only", "-z"]);
  if (stagedRaw.split("\0").every((entry) => entry.length === 0)) {
    return { committed: false };
  }
  await assertNoSecretLeaks(repoDir);
  const vaultStagedRaw = await execGitText(repoDir, [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--",
    "vault/"
  ]);
  if (vaultStagedRaw.split("\0").every((entry) => entry.length === 0)) {
    return { committed: false };
  }
  const isoUtcNoMillis = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const message = `perry: sync ${isoUtcNoMillis}`;
  if (!COMMIT_MESSAGE_REGEX.test(message)) {
    throw new Error("Generated commit message failed opaque format check");
  }
  const [hasUserName, hasUserEmail] = await Promise.all([
    hasGitConfigValue(repoDir, "user.name"),
    hasGitConfigValue(repoDir, "user.email")
  ]);
  const commitArgs = [];
  if (!hasUserName) commitArgs.push("-c", "user.name=Perry");
  if (!hasUserEmail) commitArgs.push("-c", "user.email=perry@local");
  commitArgs.push("commit", "-m", message, "--", "vault/");
  await execGitBuffer(repoDir, commitArgs);
  const sha = (await execGitText(repoDir, ["rev-parse", "HEAD"])).trim();
  return { committed: true, message, sha };
}
async function hasUpstream(repoDir) {
  try {
    await execGitText(repoDir, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{u}"
    ]);
    return true;
  } catch {
    return false;
  }
}
async function syncWorkspaceRepo(repoDir, opts) {
  const commitResult = await commitVaultChanges(repoDir);
  const wantPull = opts?.pull !== false;
  const wantPush = opts?.push !== false;
  if (!wantPull && !wantPush) {
    return { pulled: false, committed: commitResult.committed, pushed: false };
  }
  const remotes = (await execGitText(repoDir, ["remote"])).trim();
  if (remotes.length === 0) {
    return { pulled: false, committed: commitResult.committed, pushed: false };
  }
  if (!await hasUpstream(repoDir)) {
    return { pulled: false, committed: commitResult.committed, pushed: false };
  }
  let pulled = false;
  let pushed = false;
  if (wantPull) {
    try {
      await execGitBuffer(repoDir, ["pull", "--rebase"]);
      pulled = true;
    } catch (err) {
      await execGitBuffer(repoDir, ["rebase", "--abort"]).catch(() => {
      });
      throw err;
    }
  }
  if (wantPush) {
    await execGitBuffer(repoDir, ["push"]);
    pushed = true;
  }
  return { pulled, committed: commitResult.committed, pushed };
}

// src/core/search.ts
function collectSearchText(value, parts) {
  if (value === null || value === void 0) return;
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    parts.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSearchText(item, parts);
    }
    return;
  }
  if (typeof value === "object") {
    for (const val of Object.values(value)) {
      collectSearchText(val, parts);
    }
  }
}
function searchRecords(records, query, opts) {
  const limit = opts?.limit;
  if (limit !== void 0 && (!Number.isFinite(limit) || limit <= 0)) {
    return [];
  }
  const sinceMs = opts?.sinceMs;
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = [];
  for (const record of records) {
    if (record.tombstone === true) continue;
    if (sinceMs !== void 0 && record.timestamp_ms < sinceMs) continue;
    if (terms.length > 0) {
      const parts = [record.id, record.kind];
      collectSearchText(record.data, parts);
      const haystack = parts.join(" ").toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) continue;
    }
    results.push(record);
    if (limit !== void 0 && results.length >= limit) {
      break;
    }
  }
  return results;
}

// src/core/engine.ts
var ONBOARDING_MODULES = [
  "identity_and_rhythm",
  "work_projects_and_leaks",
  "people_and_comms",
  "calendar_mail_and_tools",
  "goals_habits_health_finance",
  "files_docs_and_interests",
  "trust_and_boundaries",
  "tone_and_proactive_rhythm"
];
var VALID_RITUAL_TYPES2 = /* @__PURE__ */ new Set([
  "morning",
  "evening",
  "weekly",
  "deadline",
  "reminders"
]);
var VALID_TASK_STATUSES = /* @__PURE__ */ new Set([
  "open",
  "waiting",
  "snoozed",
  "completed"
]);
var VALID_TASK_PRIORITIES = /* @__PURE__ */ new Set([
  "low",
  "normal",
  "high",
  "urgent"
]);
var VALID_LIFE_LOG_AREAS = /* @__PURE__ */ new Set([
  "goal",
  "habit",
  "health",
  "finance",
  "journal"
]);
var VALID_GOAL_AREAS = /* @__PURE__ */ new Set([
  "health",
  "finance",
  "career",
  "personal",
  "learning",
  "relationships",
  "other"
]);
var VALID_GOAL_STATUSES = /* @__PURE__ */ new Set([
  "active",
  "paused",
  "completed",
  "archived"
]);
var VALID_RESEARCH_STATUSES = /* @__PURE__ */ new Set([
  "active",
  "monitoring",
  "archived"
]);
var VALID_RITUAL_RUN_STATUSES = /* @__PURE__ */ new Set([
  "started",
  "completed",
  "skipped",
  "failed"
]);
function assertEnumValue(value, allowed, label) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new Error(
      `Invalid ${label}: "${String(value)}". Expected one of: ${[...allowed].join(", ")}`
    );
  }
  return value;
}
var SAFE_ID_REGEX2 = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
var UUID_REGEX2 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var HH_MM_REGEX4 = /^([01]\d|2[0-3]):[0-5]\d$/;
var ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
function isUnsafeKey2(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}
function sanitizeRecord(obj) {
  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!isUnsafeKey2(key) && value !== void 0) {
      clean[key] = value;
    }
  }
  return clean;
}
function resolveRecordId(providedId) {
  if (providedId === void 0) return randomUUID5();
  if (typeof providedId !== "string" || !UUID_REGEX2.test(providedId)) {
    throw new Error("Invalid record id: must be a valid UUID");
  }
  return providedId;
}
function assertSafeId(id, label) {
  if (typeof id !== "string" || !SAFE_ID_REGEX2.test(id)) {
    throw new Error(`Invalid ${label}: must be a safe opaque identifier`);
  }
}
function assertNonEmpty2(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}
function assertHhMm(value, label) {
  if (!HH_MM_REGEX4.test(value)) {
    throw new Error(`Invalid ${label}: expected HH:MM (24-hour)`);
  }
}
function addUnique(items, additions) {
  const out = [...items];
  for (const entry of additions) {
    const trimmed = entry.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}
function shiftIsoDate2(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}
function buildOnboardingStatus(data) {
  const coveredSet = new Set(data.covered_modules);
  const remaining_modules = ONBOARDING_MODULES.filter((mod) => !coveredSet.has(mod));
  const coveredCanonicalCount = ONBOARDING_MODULES.length - remaining_modules.length;
  return {
    ...data,
    total_modules: ONBOARDING_MODULES.length,
    remaining_modules,
    progress_ratio: coveredCanonicalCount / ONBOARDING_MODULES.length
  };
}
function defaultOnboardingData() {
  return {
    state: "not_started",
    covered_modules: [],
    open_branches: [],
    turns: []
  };
}
var PerryEngine = class {
  store;
  trustManager;
  watcherManager;
  autoCommit;
  repoDir;
  onWarning;
  isGitRepoPromise;
  syncTranscriptsDep;
  sendNotificationDep;
  commitChain = Promise.resolve();
  constructor(store, trust, deps) {
    this.store = store;
    this.trustManager = trust;
    this.watcherManager = new WatcherManager(store, trust, {
      workspaceDir: deps?.workspaceDir ?? deps?.repoDir
    });
    this.autoCommit = deps?.autoCommit === true || deps?.autoCommit === "auto" ? deps.autoCommit : false;
    this.repoDir = deps?.repoDir;
    this.onWarning = deps?.onWarning;
    if (this.autoCommit !== false && (typeof this.repoDir !== "string" || this.repoDir.trim().length === 0)) {
      throw new Error(
        `PerryEngine requires a non-empty repoDir when autoCommit is ${String(this.autoCommit)}`
      );
    }
    this.syncTranscriptsDep = deps?.syncTranscripts;
    this.sendNotificationDep = deps?.sendNotification;
  }
  async afterWrite() {
    if (this.autoCommit === false || !this.repoDir) return false;
    const repoDir = this.repoDir;
    const next = this.commitChain.then(async () => {
      if (this.autoCommit === "auto") {
        if (!this.isGitRepoPromise) {
          this.isGitRepoPromise = isGitWorkTree(repoDir);
        }
        if (!await this.isGitRepoPromise) {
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
          process.stderr.write(`${warnMsg}
`);
        }
        return false;
      }
    });
    this.commitChain = next.then(
      () => void 0,
      () => void 0
    );
    return next;
  }
  async sessionBriefing(now = /* @__PURE__ */ new Date()) {
    return buildSessionBriefing(this.store, this.trustManager, now);
  }
  profile = {
    get: async () => {
      const env = await this.store.get("profile", "default");
      return { assistant_name: "Perry", ...env?.data ?? {} };
    },
    patch: async (patch) => {
      const clean = sanitizeRecord(patch);
      await this.store.put("profile", "default", clean, {
        mergeFields: true
      });
      await this.afterWrite();
      return this.profile.get();
    }
  };
  onboarding = {
    status: async () => {
      const env = await this.store.get("onboarding", "default");
      return buildOnboardingStatus(env?.data ?? defaultOnboardingData());
    },
    record_turn: async (input) => {
      const mod = assertNonEmpty2(input.module, "module");
      const question = assertNonEmpty2(input.question, "question");
      const answer = assertNonEmpty2(input.answer, "answer");
      const env = await this.store.get("onboarding", "default");
      const current = env?.data ?? defaultOnboardingData();
      const updated = {
        ...current,
        state: current.state === "completed" ? "completed" : "in_progress",
        current_module: mod,
        covered_modules: addUnique(current.covered_modules, [mod]),
        open_branches: input.open_branches !== void 0 ? addUnique([], input.open_branches) : current.open_branches,
        turns: [
          ...current.turns ?? [],
          {
            module: mod,
            question,
            answer,
            recorded_at: input.recorded_at ?? (/* @__PURE__ */ new Date()).toISOString()
          }
        ]
      };
      await this.store.put("onboarding", "default", updated, { mergeFields: true });
      await this.afterWrite();
      return updated;
    },
    pause: async (input) => {
      const env = await this.store.get("onboarding", "default");
      const current = env?.data ?? defaultOnboardingData();
      const updated = {
        ...current,
        state: "paused",
        paused_at: (/* @__PURE__ */ new Date()).toISOString(),
        ...input?.current_module !== void 0 ? { current_module: input.current_module } : {},
        ...input?.open_branches !== void 0 ? { open_branches: addUnique([], input.open_branches) } : {},
        ...input?.summary !== void 0 ? { summary: input.summary } : {}
      };
      await this.store.put("onboarding", "default", updated, { mergeFields: true });
      await this.afterWrite();
      return updated;
    },
    complete: async (input) => {
      const env = await this.store.get("onboarding", "default");
      const current = env?.data ?? defaultOnboardingData();
      const updated = {
        ...current,
        state: "completed",
        open_branches: [],
        completed_at: (/* @__PURE__ */ new Date()).toISOString(),
        ...input?.summary !== void 0 ? { summary: input.summary } : {}
      };
      await this.store.put("onboarding", "default", updated, { mergeFields: true });
      await this.afterWrite();
      return updated;
    }
  };
  memory = {
    search: async (query = "", opts) => {
      let records = await this.store.list("memory");
      if (opts?.tag) {
        const needle = opts.tag.toLowerCase();
        records = records.filter(
          (env) => (env.data.tags ?? []).some((t) => t.toLowerCase() === needle)
        );
      }
      return searchRecords(records, query, {
        limit: opts?.limit,
        sinceMs: opts?.sinceMs
      });
    },
    upsert: async (input) => {
      const id = resolveRecordId(input.id);
      const existing = input.id !== void 0 ? await this.store.get("memory", id) : null;
      const base = existing?.data;
      const data = {
        ...base,
        topic: assertNonEmpty2(input.topic, "topic"),
        content: assertNonEmpty2(input.content, "content"),
        ...input.tags !== void 0 ? { tags: input.tags } : {},
        ...input.importance !== void 0 ? { importance: input.importance } : {},
        ...input.source !== void 0 ? { source: input.source } : {}
      };
      const saved = await this.store.put("memory", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    forget: async (id) => {
      assertSafeId(id, "memory id");
      const existing = await this.store.get("memory", id);
      if (!existing) {
        return { forgotten: false, id };
      }
      await this.store.put(
        "memory",
        id,
        { topic: "", content: "" },
        { tombstone: true }
      );
      await this.afterWrite();
      return { forgotten: true, id };
    }
  };
  tasks = {
    list: async (filter) => {
      let records = await this.store.list("task");
      if (filter?.status !== void 0) {
        const status = assertEnumValue(
          filter.status,
          VALID_TASK_STATUSES,
          "task status"
        );
        records = records.filter((env) => env.data.status === status);
      } else if (!filter?.includeCompleted) {
        records = records.filter((env) => env.data.status !== "completed");
      }
      if (filter?.priority !== void 0) {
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
    upsert: async (input) => {
      const id = resolveRecordId(input.id);
      if (input.due_at !== void 0 && !Number.isFinite(Date.parse(input.due_at))) {
        throw new Error("Invalid due_at timestamp");
      }
      if (input.status !== void 0) {
        assertEnumValue(input.status, VALID_TASK_STATUSES, "task status");
      }
      if (input.priority !== void 0) {
        assertEnumValue(input.priority, VALID_TASK_PRIORITIES, "task priority");
      }
      const existing = input.id !== void 0 ? await this.store.get("task", id) : null;
      const base = existing?.data;
      const data = {
        ...base,
        title: assertNonEmpty2(input.title, "title"),
        status: input.status ?? base?.status ?? "open",
        created_at: base?.created_at ?? (existing ? new Date(existing.timestamp_ms).toISOString() : (/* @__PURE__ */ new Date()).toISOString()),
        ...base?.snooze_count !== void 0 ? { snooze_count: base.snooze_count } : {},
        ...input.due_at !== void 0 ? { due_at: input.due_at } : {},
        ...input.snoozed_until !== void 0 ? { snoozed_until: input.snoozed_until } : {},
        ...input.priority !== void 0 ? { priority: input.priority } : {},
        ...input.project !== void 0 ? { project: input.project } : {},
        ...input.waiting_on !== void 0 ? { waiting_on: input.waiting_on } : {},
        ...input.notes !== void 0 ? { notes: input.notes } : {},
        ...input.completed_at !== void 0 ? { completed_at: input.completed_at } : {}
      };
      const saved = await this.store.put("task", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    complete: async (id, completedAt) => {
      assertSafeId(id, "task id");
      const existing = await this.store.get("task", id);
      if (!existing) {
        throw new Error(`Task not found: ${id}`);
      }
      const updated = {
        ...existing.data,
        status: "completed",
        completed_at: completedAt ?? (/* @__PURE__ */ new Date()).toISOString()
      };
      const saved = await this.store.put("task", id, updated, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    snooze: async (id, snoozedUntil) => {
      assertSafeId(id, "task id");
      if (!Number.isFinite(Date.parse(snoozedUntil))) {
        throw new Error("Invalid snoozedUntil timestamp");
      }
      const existing = await this.store.get("task", id);
      if (!existing) {
        throw new Error(`Task not found: ${id}`);
      }
      const updated = {
        ...existing.data,
        status: "snoozed",
        snoozed_until: snoozedUntil,
        snooze_count: (existing.data.snooze_count ?? 0) + 1
      };
      const saved = await this.store.put("task", id, updated, { mergeFields: false });
      await this.afterWrite();
      return saved;
    }
  };
  lifeTracker = {
    log: async (input) => {
      const id = resolveRecordId(input.id);
      const area = assertEnumValue(input.area, VALID_LIFE_LOG_AREAS, "life log area");
      const profile = await this.profile.get();
      const date = input.date ?? getLocalDateAndTime(/* @__PURE__ */ new Date(), profile.timezone).localDate;
      const data = {
        area,
        date,
        summary: assertNonEmpty2(input.summary, "summary"),
        ...input.value !== void 0 ? { value: input.value } : {},
        ...input.unit !== void 0 ? { unit: input.unit } : {},
        ...input.goal_id !== void 0 ? { goal_id: input.goal_id } : {},
        ...input.habit_id !== void 0 ? { habit_id: input.habit_id } : {},
        ...input.tags !== void 0 ? { tags: input.tags } : {}
      };
      const saved = await this.store.put("life_log", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    summary: async (opts) => {
      if (opts?.area !== void 0) {
        assertEnumValue(opts.area, VALID_LIFE_LOG_AREAS, "life log area");
      }
      const [logs, goals, habits] = await Promise.all([
        this.store.list("life_log"),
        this.store.list("goal"),
        this.store.list("habit")
      ]);
      const entries = logs.filter((env) => {
        if (opts?.area && env.data.area !== opts.area) return false;
        if (opts?.since && env.data.date < opts.since) return false;
        if (opts?.until && env.data.date > opts.until) return false;
        return true;
      });
      const total_by_area = {};
      for (const env of entries) {
        total_by_area[env.data.area] = (total_by_area[env.data.area] ?? 0) + 1;
      }
      return {
        entries,
        total_by_area,
        active_goals: goals.filter((env) => env.data.status === "active"),
        active_habits: habits.filter((env) => env.data.active)
      };
    },
    upsert_goal: async (input) => {
      const id = resolveRecordId(input.id);
      const area = assertEnumValue(input.area, VALID_GOAL_AREAS, "goal area");
      if (input.status !== void 0) {
        assertEnumValue(input.status, VALID_GOAL_STATUSES, "goal status");
      }
      const existing = input.id !== void 0 ? await this.store.get("goal", id) : null;
      const base = existing?.data;
      const data = {
        ...base,
        title: assertNonEmpty2(input.title, "title"),
        area,
        status: input.status ?? base?.status ?? "active",
        ...input.target_date !== void 0 ? { target_date: input.target_date } : {},
        ...input.progress !== void 0 ? { progress: input.progress } : {},
        ...input.notes !== void 0 ? { notes: input.notes } : {}
      };
      const saved = await this.store.put("goal", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    weekly_review: async (opts) => {
      const profile = await this.profile.get();
      const weekEnd = opts?.weekEnding ?? getLocalDateAndTime(opts?.now ?? /* @__PURE__ */ new Date(), profile.timezone).localDate;
      if (!ISO_DATE_REGEX.test(weekEnd)) {
        throw new Error("Invalid weekEnding date: expected YYYY-MM-DD");
      }
      const weekStart = shiftIsoDate2(weekEnd, -6);
      const [logs, goals, tasks] = await Promise.all([
        this.store.list("life_log"),
        this.store.list("goal"),
        this.store.list("task")
      ]);
      const logs_in_window = logs.filter(
        (env) => env.data.date >= weekStart && env.data.date <= weekEnd
      );
      const counts_by_area = {};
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
        open_tasks
      };
    }
  };
  research = {
    list: async (filter) => {
      let records = await this.store.list("research");
      if (filter?.status !== void 0) {
        const status = assertEnumValue(
          filter.status,
          VALID_RESEARCH_STATUSES,
          "research status"
        );
        records = records.filter((env) => env.data.status === status);
      }
      return searchRecords(records, filter?.query ?? "", { limit: filter?.limit });
    },
    upsert: async (input) => {
      const id = resolveRecordId(input.id);
      if (input.status !== void 0) {
        assertEnumValue(input.status, VALID_RESEARCH_STATUSES, "research status");
      }
      const existing = input.id !== void 0 ? await this.store.get("research", id) : null;
      const base = existing?.data;
      const data = {
        ...base,
        title: assertNonEmpty2(input.title, "title"),
        status: input.status ?? base?.status ?? "active",
        ...input.query !== void 0 ? { query: input.query } : {},
        ...input.findings !== void 0 ? { findings: input.findings } : {},
        ...input.urls !== void 0 ? { urls: input.urls } : {},
        ...input.tags !== void 0 ? { tags: input.tags } : {}
      };
      const saved = await this.store.put("research", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    archive: async (id) => {
      assertSafeId(id, "research id");
      const existing = await this.store.get("research", id);
      if (!existing) {
        throw new Error(`Research item not found: ${id}`);
      }
      const updated = {
        ...existing.data,
        status: "archived"
      };
      const saved = await this.store.put("research", id, updated, {
        mergeFields: false
      });
      await this.afterWrite();
      return saved;
    }
  };
  filesIndex = {
    register: async (input) => {
      const id = resolveRecordId(input.id);
      const existing = input.id !== void 0 ? await this.store.get("file_ref", id) : null;
      const base = existing?.data;
      const data = {
        ...base,
        path: assertNonEmpty2(input.path, "path"),
        title: assertNonEmpty2(input.title, "title"),
        ...input.tags !== void 0 ? { tags: input.tags } : {},
        ...input.digest !== void 0 ? { digest: input.digest } : {},
        ...input.mime_type !== void 0 ? { mime_type: input.mime_type } : {},
        ...input.size_bytes !== void 0 ? { size_bytes: input.size_bytes } : {},
        registered_at: input.registered_at ?? base?.registered_at ?? (/* @__PURE__ */ new Date()).toISOString()
      };
      const saved = await this.store.put("file_ref", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    search: async (query = "", opts) => {
      let records = await this.store.list("file_ref");
      if (opts?.tag) {
        const needle = opts.tag.toLowerCase();
        records = records.filter(
          (env) => (env.data.tags ?? []).some((t) => t.toLowerCase() === needle)
        );
      }
      return searchRecords(records, query, { limit: opts?.limit });
    },
    remove: async (id) => {
      assertSafeId(id, "file_ref id");
      const existing = await this.store.get("file_ref", id);
      if (!existing) {
        return { removed: false, id };
      }
      await this.store.put(
        "file_ref",
        id,
        { path: "", title: "", registered_at: (/* @__PURE__ */ new Date()).toISOString() },
        { tombstone: true }
      );
      await this.afterWrite();
      return { removed: true, id };
    }
  };
  commsSnapshot = {
    save: async (input) => {
      const id = randomUUID5();
      const data = {
        captured_at: input.captured_at ?? (/* @__PURE__ */ new Date()).toISOString(),
        ...input.fresh_until !== void 0 ? { fresh_until: input.fresh_until } : {},
        ...input.source !== void 0 ? { source: input.source } : {},
        ...input.meetings !== void 0 ? { meetings: input.meetings } : {},
        ...input.inbox_summary !== void 0 ? { inbox_summary: input.inbox_summary } : {},
        ...input.highlights !== void 0 ? { highlights: input.highlights } : {}
      };
      const saved = await this.store.put("comms_snapshot", id, data, {
        mergeFields: false
      });
      await this.afterWrite();
      return saved;
    },
    get: async (now = /* @__PURE__ */ new Date()) => {
      const list = await this.store.list("comms_snapshot");
      const snapshot = list[0]?.data ?? null;
      const freshness = checkCommsSnapshotFreshness(snapshot, now);
      return { snapshot, ...freshness };
    }
  };
  // Defense-in-depth: agent-facing trust API intentionally exposes ONLY
  // check, list_policies, and tighten (never setPolicyOutOfBand / loosen).
  trust = {
    check: async (category) => {
      return this.trustManager.check(category);
    },
    list_policies: async () => {
      return this.trustManager.listPolicies();
    },
    tighten: async (category, mode) => {
      const before = await this.trustManager.check(category);
      const result = await this.trustManager.tighten(category, mode);
      if (result !== before.mode) {
        await this.afterWrite();
      }
      return result;
    }
  };
  approvals = {
    request: async (input) => {
      const record = await this.trustManager.requestApproval(input);
      await this.afterWrite();
      return record;
    },
    record_outcome: async (approvalId, outcome, note) => {
      const record = await this.trustManager.recordOutcome(approvalId, outcome, note);
      await this.afterWrite();
      return record;
    },
    list_pending: async () => {
      return this.trustManager.listPending();
    },
    audit_log: async (limit) => {
      return this.trustManager.auditLog(limit);
    }
  };
  handoff = {
    save: async (input) => {
      const id = randomUUID5();
      const data = {
        summary: assertNonEmpty2(input.summary, "summary"),
        platform: assertNonEmpty2(input.platform, "platform"),
        ...input.workspace !== void 0 ? { workspace: input.workspace } : {},
        ...input.next_steps !== void 0 ? { next_steps: input.next_steps } : {},
        ...input.open_questions !== void 0 ? { open_questions: input.open_questions } : {},
        created_at: input.created_at ?? (/* @__PURE__ */ new Date()).toISOString()
      };
      const saved = await this.store.put("handoff", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    latest: async () => {
      const list = await this.store.list("handoff");
      return list[0]?.data ?? null;
    }
  };
  transcripts = {
    sync: async (opts) => {
      if (!this.syncTranscriptsDep) {
        return {
          synced: 0,
          skippedWorkSessions: 0,
          purged: 0,
          status: "sync_not_configured"
        };
      }
      const res = await this.syncTranscriptsDep(opts);
      if (res.synced > 0) {
        await this.afterWrite();
      }
      return res;
    },
    search: async (query = "", opts) => {
      const limit = opts?.limit;
      if (limit !== void 0 && (!Number.isFinite(limit) || limit <= 0)) {
        return [];
      }
      const all = await this.store.listTranscripts();
      const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const results = [];
      for (const tx of all) {
        if (opts?.platform && tx.source_platform !== opts.platform) continue;
        if (terms.length > 0) {
          const haystack = [
            tx.session_id,
            tx.source_platform,
            tx.workspace ?? "",
            tx.digest,
            ...tx.messages.map((m) => `${m.text} ${m.tool_summary ?? ""}`)
          ].join(" ").toLowerCase();
          if (!terms.every((t) => haystack.includes(t))) continue;
        }
        results.push({
          source_platform: tx.source_platform,
          session_id: tx.session_id,
          ...tx.workspace !== void 0 ? { workspace: tx.workspace } : {},
          started_at: tx.started_at,
          ...tx.ended_at !== void 0 ? { ended_at: tx.ended_at } : {},
          digest: tx.digest,
          message_count: tx.messages.length
        });
        if (limit !== void 0 && results.length >= limit) break;
      }
      return results;
    },
    get_digest: async (sessionId, platform) => {
      const all = await this.store.listTranscripts();
      const matches = all.filter(
        (tx) => tx.session_id === sessionId && (platform === void 0 || tx.source_platform === platform)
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
    }
  };
  async notify(input) {
    if (!this.sendNotificationDep) {
      return { sent: false, reason: "notifier_not_configured" };
    }
    const schedule = input.schedule ?? await this.schedule.get();
    return this.sendNotificationDep({ ...input, schedule });
  }
  schedule = {
    get: async () => {
      const env = await this.store.get("schedule", "default");
      return {
        ...DEFAULT_SCHEDULE_CONFIG,
        enabled_rituals: [...DEFAULT_SCHEDULE_CONFIG.enabled_rituals],
        approved_background_connectors: [
          ...DEFAULT_SCHEDULE_CONFIG.approved_background_connectors ?? []
        ],
        ...env?.data ?? {}
      };
    },
    update: async (patch) => {
      const current = await this.schedule.get();
      const next = {
        ...current,
        enabled_rituals: [...current.enabled_rituals],
        approved_background_connectors: [
          ...current.approved_background_connectors ?? []
        ]
      };
      if (patch.timezone !== void 0) {
        next.timezone = assertNonEmpty2(patch.timezone, "timezone");
      }
      if (patch.morning_time !== void 0) {
        assertHhMm(patch.morning_time, "morning_time");
        next.morning_time = patch.morning_time;
      }
      if (patch.evening_time !== void 0) {
        assertHhMm(patch.evening_time, "evening_time");
        next.evening_time = patch.evening_time;
      }
      if (patch.weekly_time !== void 0) {
        assertHhMm(patch.weekly_time, "weekly_time");
        next.weekly_time = patch.weekly_time;
      }
      if (patch.quiet_hours_start !== void 0) {
        assertHhMm(patch.quiet_hours_start, "quiet_hours_start");
        next.quiet_hours_start = patch.quiet_hours_start;
      }
      if (patch.quiet_hours_end !== void 0) {
        assertHhMm(patch.quiet_hours_end, "quiet_hours_end");
        next.quiet_hours_end = patch.quiet_hours_end;
      }
      if (patch.weekly_day !== void 0) {
        if (!Number.isInteger(patch.weekly_day) || patch.weekly_day < 0 || patch.weekly_day > 6) {
          throw new Error("Invalid weekly_day: expected integer 0..6");
        }
        next.weekly_day = patch.weekly_day;
      }
      if (patch.max_notifications_per_hour !== void 0) {
        if (!Number.isInteger(patch.max_notifications_per_hour) || patch.max_notifications_per_hour < 0) {
          throw new Error("Invalid max_notifications_per_hour: expected integer >= 0");
        }
        next.max_notifications_per_hour = patch.max_notifications_per_hour;
      }
      if (patch.enabled_rituals !== void 0) {
        if (!Array.isArray(patch.enabled_rituals)) {
          throw new Error("Invalid enabled_rituals: expected array");
        }
        for (const r of patch.enabled_rituals) {
          if (!VALID_RITUAL_TYPES2.has(r)) {
            throw new Error(`Invalid ritual type: ${String(r)}`);
          }
        }
        next.enabled_rituals = [...patch.enabled_rituals];
      }
      if (patch.approved_background_connectors !== void 0) {
        if (!Array.isArray(patch.approved_background_connectors)) {
          throw new Error(
            "Invalid approved_background_connectors: expected array"
          );
        }
        const validated = [];
        for (const entry of patch.approved_background_connectors) {
          const connector = assertNonEmpty2(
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
      if (patch.sidecar_enabled !== void 0) {
        if (typeof patch.sidecar_enabled !== "boolean") {
          throw new Error("Invalid sidecar_enabled: expected boolean");
        }
        next.sidecar_enabled = patch.sidecar_enabled;
      }
      await this.store.put("schedule", "default", next, { mergeFields: false });
      await this.afterWrite();
      return next;
    },
    record_run: async (input) => {
      if (!VALID_RITUAL_TYPES2.has(input.ritual_type)) {
        throw new Error(`Invalid ritual type: ${String(input.ritual_type)}`);
      }
      assertEnumValue(input.status, VALID_RITUAL_RUN_STATUSES, "ritual run status");
      if (!ISO_DATE_REGEX.test(input.local_date)) {
        throw new Error("Invalid local_date: expected YYYY-MM-DD");
      }
      const id = randomUUID5();
      const data = {
        ritual_type: input.ritual_type,
        local_date: input.local_date,
        status: input.status,
        ...input.summary !== void 0 ? { summary: input.summary } : {},
        ...input.delivered_via !== void 0 ? { delivered_via: input.delivered_via } : {},
        ...input.fallback_used !== void 0 ? { fallback_used: input.fallback_used } : {},
        ran_at: input.ran_at ?? (/* @__PURE__ */ new Date()).toISOString()
      };
      const saved = await this.store.put("ritual_run", id, data, { mergeFields: false });
      await this.afterWrite();
      return saved;
    },
    list_runs: async (filter) => {
      let runs = await this.store.list("ritual_run");
      if (filter?.ritual_type !== void 0) {
        if (!VALID_RITUAL_TYPES2.has(filter.ritual_type)) {
          throw new Error(`Invalid ritual type: ${String(filter.ritual_type)}`);
        }
        runs = runs.filter((env) => env.data.ritual_type === filter.ritual_type);
      }
      if (filter?.local_date) {
        runs = runs.filter((env) => env.data.local_date === filter.local_date);
      }
      if (filter?.limit !== void 0) {
        return filter.limit <= 0 ? [] : runs.slice(0, filter.limit);
      }
      return runs;
    }
  };
  watchers = {
    list: async (opts) => {
      return this.watcherManager.list(opts);
    },
    get: async (id) => {
      return this.watcherManager.get(id);
    },
    upsert: async (input, opts) => {
      const result = await this.watcherManager.upsert(input, opts);
      await this.afterWrite();
      return result;
    },
    set_mode: async (input, opts) => {
      const result = await this.watcherManager.setMode(input, opts);
      await this.afterWrite();
      return result;
    },
    pause: async (id, now) => {
      const result = await this.watcherManager.pause(id, now);
      await this.afterWrite();
      return result;
    },
    resume: async (id, now) => {
      const result = await this.watcherManager.resume(id, now);
      await this.afterWrite();
      return result;
    },
    delete: async (id) => {
      const result = await this.watcherManager.delete(id);
      await this.afterWrite();
      return result;
    },
    due: async (opts) => {
      return this.watcherManager.due(opts);
    },
    can_auto_act: async (id, now) => {
      return this.watcherManager.canAutoAct(id, now);
    },
    record_check: async (input) => {
      const result = await this.watcherManager.recordCheck(input);
      const committed = result.written ? await this.afterWrite() : false;
      return { ...result, committed };
    },
    ack_deferred: async (id, itemHashes) => {
      const result = await this.watcherManager.ackDeferred(id, itemHashes);
      if (result.written) {
        await this.afterWrite();
      }
      return result;
    },
    render_setup: async (platform, watcherId, opts) => {
      return this.watcherManager.renderSetup(platform, watcherId, opts);
    }
  };
};

// src/mcp/protocol.ts
import { createInterface } from "node:readline";

// src/mcp/tools.ts
var PLATFORMS = ["antigravity", "claude", "codex"];
var RITUAL_TYPES = ["morning", "evening", "weekly", "deadline", "reminders"];
var TASK_STATUSES = ["open", "waiting", "snoozed", "completed"];
var TASK_PRIORITIES = ["low", "normal", "high", "urgent"];
var MEMORY_IMPORTANCE = ["low", "normal", "high"];
var LIFE_LOG_AREAS = ["goal", "habit", "health", "finance", "journal"];
var GOAL_AREAS = [
  "health",
  "finance",
  "career",
  "personal",
  "learning",
  "relationships",
  "other"
];
var ALL_LIFE_AREAS = Array.from(/* @__PURE__ */ new Set([...LIFE_LOG_AREAS, ...GOAL_AREAS]));
var GOAL_STATUSES = ["active", "paused", "completed", "archived"];
var RESEARCH_STATUSES = ["active", "monitoring", "archived"];
var APPROVAL_OUTCOMES = ["executed", "declined", "failed"];
var TRANSCRIPT_SCOPES = ["perry-only", "all"];
var WATCHER_SOURCE_KINDS = [
  "calendar",
  "email",
  "web",
  "github",
  "tasks",
  "custom"
];
var WATCHER_TRIGGER_MODES = ["auto", "event", "schedule"];
var WATCHER_URGENCIES = ["normal", "urgent"];
var WATCHER_ACTION_MODES = ["notify_only", "auto_act"];
var WATCHER_STATUSES = [
  "ok_silent",
  "notified",
  "auto_acted",
  "deferred_quiet",
  "rate_limited",
  "error"
];
var WATCHER_EXEC_STATUSES = ["executed", "failed"];
var AUTO_ACT_TRUST_CATEGORIES = TRUST_CATEGORIES.filter(
  (c) => c !== "payments"
);
var READ_ONLY_MCP_ACTIONS = Object.freeze({
  perry_session_briefing: /* @__PURE__ */ new Set([""]),
  perry_tasks: /* @__PURE__ */ new Set(["list"]),
  perry_life_tracker: /* @__PURE__ */ new Set(["summary", "weekly_review"]),
  perry_research: /* @__PURE__ */ new Set(["list"]),
  perry_memory: /* @__PURE__ */ new Set(["search"]),
  perry_comms_snapshot: /* @__PURE__ */ new Set(["get"]),
  perry_approvals: /* @__PURE__ */ new Set(["list_pending", "audit_log"]),
  perry_handoff: /* @__PURE__ */ new Set(["latest"]),
  perry_schedule: /* @__PURE__ */ new Set(["get", "list_runs"]),
  perry_watchers: /* @__PURE__ */ new Set(["list", "get", "due", "render_setup"])
});
var WATCHER_MODE_MCP_ACTIONS = Object.freeze({
  ...READ_ONLY_MCP_ACTIONS,
  perry_watchers: /* @__PURE__ */ new Set([
    "list",
    "get",
    "due",
    "render_setup",
    "can_auto_act",
    "record_check",
    "ack_deferred"
  ])
});
function isAllowedMcpCall(actionMap, name, args) {
  if (!Object.hasOwn(actionMap, name)) {
    return false;
  }
  if (name === "perry_session_briefing") {
    return Object.keys(args).length === 0;
  }
  const action = typeof args.action === "string" ? args.action : "";
  return actionMap[name].has(action);
}
var RITUAL_STATUSES = ["started", "completed", "skipped", "failed"];
var MCP_TOOL_DEFINITIONS = [
  {
    name: "perry_session_briefing",
    description: "Return the compact mobile-first session briefing: assistant identity, onboarding state, urgent tasks/follow-ups, fresh comms snapshot, latest cross-AI handoff, missed rituals, and pending approvals.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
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
            notes: { type: "string" }
          },
          additionalProperties: false
        }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        summary: { type: "string" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        source: { type: "string" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        limit: { type: "number" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        week_ending: { type: "string" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        limit: { type: "number" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        limit: { type: "number" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
              attendees: { type: "array", items: { type: "string" } }
            },
            required: ["title", "start_at"],
            additionalProperties: false
          }
        },
        inbox_summary: { type: "string" },
        highlights: { type: "array", items: { type: "string" } }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "perry_trust",
    description: "Check trust policies, list all policies, or tighten a category (auto -> ask -> deny ONLY). Loosening policies is forbidden via MCP.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["check", "list_policies", "tighten"] },
        category: { type: "string", enum: [...TRUST_CATEGORIES] },
        mode: { type: "string", enum: [...TRUST_MODES] }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "perry_approvals",
    description: "Immutable approval intent and audit ledger: request pending approval, record outcome, list pending, or inspect audit log.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["request", "record_outcome", "list_pending", "audit_log"]
        },
        category: { type: "string", enum: [...TRUST_CATEGORIES] },
        operation: {
          type: "string",
          description: "External action description to approve (required for request)."
        },
        target: { type: "string" },
        preview: { type: "string" },
        impact: { type: "string" },
        platform: { type: "string" },
        approval_id: { type: "string" },
        outcome: { type: "string", enum: [...APPROVAL_OUTCOMES] },
        note: { type: "string" },
        limit: { type: "number" }
      },
      required: ["action"],
      additionalProperties: false
    }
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
        created_at: { type: "string" }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "perry_transcripts",
    description: "Sync (non-destructively, perry-only over MCP), search, or retrieve normalized cross-platform transcript digests.",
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
        session_id: { type: "string" }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "perry_notify",
    description: "Send a short OS desktop notification respecting quiet hours and rate limits.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" }
      },
      required: ["title", "body"],
      additionalProperties: false
    }
  },
  {
    name: "perry_schedule",
    description: "Get/update ritual schedule config (approved_background_connectors and sidecar_enabled require interactive CLI), append a ritual run record (deduplication is handled by runRitual), or list ritual runs.",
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
          items: { type: "string", enum: [...RITUAL_TYPES] }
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
        limit: { type: "number" }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "perry_watchers",
    description: "Manage universal encrypted watchers across Antigravity, Claude, and Codex (list, get, upsert, set_mode, pause, resume, delete, due, can_auto_act, record_check, ack_deferred, render_setup). Enabling or widening auto_act requires confirmed_auto_act: true in interactive chat; payments are permanently forbidden.",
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
            "render_setup"
          ]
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
            end: { type: "string" }
          },
          required: ["start", "end"],
          additionalProperties: false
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
            notify_on_action: { type: "boolean" }
          },
          additionalProperties: false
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
              detected_at: { type: "string" }
            },
            required: ["item_key", "title", "summary"],
            additionalProperties: false
          }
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
              note: { type: "string" }
            },
            required: ["status", "target", "preview"],
            additionalProperties: false
          }
        },
        error: { type: "string" },
        checked_at: { type: "string" },
        force_touch_checked_at: { type: "boolean" },
        item_hashes: { type: "array", items: { type: "string" } }
      },
      required: ["action"],
      additionalProperties: false
    }
  }
];
function isPlainObject4(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requireString(args, field) {
  const value = args[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing or invalid required string field: ${field}`);
  }
  return value;
}
function optionalString(args, field) {
  const value = args[field];
  if (value === void 0) return void 0;
  if (typeof value !== "string") {
    throw new Error(`Invalid string field: ${field}`);
  }
  return value;
}
function optionalNumber(args, field) {
  const value = args[field];
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid number field: ${field}`);
  }
  return value;
}
function optionalBoolean(args, field) {
  const value = args[field];
  if (value === void 0) return void 0;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid boolean field: ${field}`);
  }
  return value;
}
function optionalStringArray(args, field) {
  const value = args[field];
  if (value === void 0) return void 0;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Invalid string array field: ${field}`);
  }
  return value;
}
function requireEnum(args, field, allowed) {
  const value = requireString(args, field);
  if (!allowed.includes(value)) {
    throw new Error(`Invalid ${field}: "${value}". Expected one of: ${allowed.join(", ")}`);
  }
  return value;
}
function optionalEnum(args, field, allowed) {
  const value = optionalString(args, field);
  if (value === void 0) return void 0;
  if (!allowed.includes(value)) {
    throw new Error(`Invalid ${field}: "${value}". Expected one of: ${allowed.join(", ")}`);
  }
  return value;
}
function requirePlainObject(args, field) {
  const value = args[field];
  if (!isPlainObject4(value)) {
    throw new Error(`Missing or invalid required object field: ${field}`);
  }
  return value;
}
var TOOL_BY_NAME = new Map(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool])
);
var PROFILE_PATCH_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "assistant_name",
  "user_name",
  "language",
  "timezone",
  "tone",
  "roles",
  "daily_rhythm",
  "notes"
]);
var MEETING_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "title",
  "start_at",
  "end_at",
  "location",
  "attendees"
]);
var ACTIVE_HOURS_ALLOWED_KEYS = /* @__PURE__ */ new Set(["start", "end"]);
var AUTO_ACTION_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "category",
  "instruction",
  "target_scope",
  "allowed_tools",
  "max_actions_per_hour",
  "notify_on_action"
]);
var DEFERRED_ALERT_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "item_key",
  "title",
  "summary",
  "suggested_action",
  "urgency",
  "detected_at"
]);
var EXECUTED_ACTION_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "status",
  "target",
  "preview",
  "item_key",
  "executed_at",
  "note"
]);
function optionalActiveHours(args) {
  const value = args.active_hours;
  if (value === void 0) return void 0;
  if (!isPlainObject4(value)) {
    throw new Error("Invalid object field: active_hours");
  }
  assertAllowedKeys(value, ACTIVE_HOURS_ALLOWED_KEYS, "perry_watchers.active_hours");
  return {
    start: requireString(value, "start"),
    end: requireString(value, "end")
  };
}
function optionalAutoAction(args) {
  const value = args.auto_action;
  if (value === void 0) return void 0;
  if (!isPlainObject4(value)) {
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
    ...category !== void 0 ? { category } : {},
    ...instruction !== void 0 ? { instruction } : {},
    ...target_scope !== void 0 ? { target_scope } : {},
    ...allowed_tools !== void 0 ? { allowed_tools } : {},
    ...max_actions_per_hour !== void 0 ? { max_actions_per_hour } : {},
    ...notify_on_action !== void 0 ? { notify_on_action } : {}
  };
}
function optionalDeferredAlerts(args) {
  const value = args.deferred_alerts;
  if (value === void 0) return void 0;
  if (!Array.isArray(value)) {
    throw new Error("Invalid array field: deferred_alerts");
  }
  return value.map((item) => {
    if (!isPlainObject4(item)) {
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
      ...suggested_action !== void 0 ? { suggested_action } : {},
      ...urgency !== void 0 ? { urgency } : {},
      ...detected_at !== void 0 ? { detected_at } : {}
    };
  });
}
function optionalExecutedActions(args) {
  const value = args.executed_actions;
  if (value === void 0) return void 0;
  if (!Array.isArray(value)) {
    throw new Error("Invalid array field: executed_actions");
  }
  return value.map((item) => {
    if (!isPlainObject4(item)) {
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
      ...item_key !== void 0 ? { item_key } : {},
      ...executed_at !== void 0 ? { executed_at } : {},
      ...note !== void 0 ? { note } : {}
    };
  });
}
function assertAllowedKeys(obj, allowedKeys, label) {
  for (const key of Object.keys(obj)) {
    const allowed = allowedKeys instanceof Set ? allowedKeys.has(key) : Object.prototype.hasOwnProperty.call(allowedKeys, key);
    if (!allowed) {
      throw new Error(`Unexpected property "${key}" in ${label}`);
    }
  }
}
function parseProfilePatch(rawPatch) {
  assertAllowedKeys(rawPatch, PROFILE_PATCH_ALLOWED_KEYS, "perry_profile.patch");
  const clean = {};
  for (const field of [
    "assistant_name",
    "user_name",
    "language",
    "timezone",
    "tone",
    "daily_rhythm",
    "notes"
  ]) {
    const val = optionalString(rawPatch, field);
    if (val !== void 0) clean[field] = val;
  }
  const roles = optionalStringArray(rawPatch, "roles");
  if (roles !== void 0) clean.roles = roles;
  return clean;
}
function optionalMeetings(args) {
  const value = args.meetings;
  if (value === void 0) return void 0;
  if (!Array.isArray(value)) {
    throw new Error("Invalid array field: meetings");
  }
  return value.map((item) => {
    if (!isPlainObject4(item)) {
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
      ...end_at !== void 0 ? { end_at } : {},
      ...location !== void 0 ? { location } : {},
      ...attendees !== void 0 ? { attendees } : {}
    };
  });
}
function invalidAction(toolName, action) {
  throw new Error(`Invalid action "${action}" for ${toolName}`);
}
async function dispatchMcpTool(engine, name, rawArgs, opts) {
  const modeMap = opts?.readOnly ? READ_ONLY_MCP_ACTIONS : opts?.watcherMode ? WATCHER_MODE_MCP_ACTIONS : null;
  const modeLabel = opts?.readOnly ? "read-only" : "watcher-mode";
  if (modeMap && !Object.hasOwn(modeMap, name)) {
    throw new Error(`Tool "${name}" is not allowed in ${modeLabel} MCP mode`);
  }
  const toolDef = TOOL_BY_NAME.get(name);
  if (!toolDef) {
    throw new Error(`Unknown tool: ${name}`);
  }
  if (!isPlainObject4(rawArgs)) {
    throw new Error(`Tool arguments for ${name} must be an object`);
  }
  assertAllowedKeys(rawArgs, toolDef.inputSchema.properties, name);
  const args = rawArgs;
  if (modeMap && !isAllowedMcpCall(modeMap, name, args)) {
    const actionLabel = typeof args.action === "string" ? ` action "${args.action}"` : "";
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
          recorded_at: optionalString(args, "recorded_at")
        });
      }
      if (action === "pause") {
        return engine.onboarding.pause({
          current_module: optionalString(args, "current_module"),
          open_branches: optionalStringArray(args, "open_branches"),
          summary: optionalString(args, "summary")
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
          tag: optionalString(args, "tag")
        });
      }
      if (action === "upsert") {
        return engine.memory.upsert({
          id: optionalString(args, "id"),
          topic: requireString(args, "topic"),
          content: requireString(args, "content"),
          tags: optionalStringArray(args, "tags"),
          importance: optionalEnum(args, "importance", MEMORY_IMPORTANCE),
          source: optionalString(args, "source")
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
          limit: optionalNumber(args, "limit")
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
          completed_at: optionalString(args, "completed_at")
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
          tags: optionalStringArray(args, "tags")
        });
      }
      if (action === "summary") {
        return engine.lifeTracker.summary({
          since: optionalString(args, "since"),
          until: optionalString(args, "until"),
          area: optionalEnum(args, "area", LIFE_LOG_AREAS)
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
          notes: optionalString(args, "notes")
        });
      }
      if (action === "weekly_review") {
        return engine.lifeTracker.weekly_review({
          weekEnding: optionalString(args, "week_ending")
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
          limit: optionalNumber(args, "limit")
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
          tags: optionalStringArray(args, "tags")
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
          registered_at: optionalString(args, "registered_at")
        });
      }
      if (action === "search") {
        return engine.filesIndex.search(optionalString(args, "query") ?? "", {
          tag: optionalString(args, "tag"),
          limit: optionalNumber(args, "limit")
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
          highlights: optionalStringArray(args, "highlights")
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
        const category = requireEnum(args, "category", TRUST_CATEGORIES);
        return engine.trust.check(category);
      }
      if (action === "list_policies") {
        return engine.trust.list_policies();
      }
      if (action === "tighten") {
        const category = requireEnum(args, "category", TRUST_CATEGORIES);
        const mode = requireEnum(args, "mode", TRUST_MODES);
        return engine.trust.tighten(category, mode);
      }
      return invalidAction(name, action);
    }
    case "perry_approvals": {
      const action = requireString(args, "action");
      if (action === "request") {
        return engine.approvals.request({
          category: requireEnum(args, "category", TRUST_CATEGORIES),
          action: requireString(args, "operation"),
          target: optionalString(args, "target"),
          preview: requireString(args, "preview"),
          impact: optionalString(args, "impact"),
          platform: optionalString(args, "platform")
        });
      }
      if (action === "record_outcome") {
        const outcome = requireEnum(args, "outcome", APPROVAL_OUTCOMES);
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
          created_at: optionalString(args, "created_at")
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
        if (scope !== void 0 && scope !== "perry-only") {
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
          sinceMs: optionalNumber(args, "since_ms")
        });
      }
      if (action === "search") {
        return engine.transcripts.search(optionalString(args, "query") ?? "", {
          platform: optionalEnum(args, "platform", PLATFORMS),
          limit: optionalNumber(args, "limit")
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
        body: requireString(args, "body")
      });
    }
    case "perry_schedule": {
      const action = requireString(args, "action");
      if (action === "get") return engine.schedule.get();
      if (action === "update") {
        if (Object.hasOwn(args, "approved_background_connectors") || Object.hasOwn(args, "sidecar_enabled")) {
          throw new Error(
            "approved_background_connectors and sidecar_enabled cannot be modified via MCP. Use `perry schedule update --interactive` in an interactive TTY."
          );
        }
        const enabledRaw = args.enabled_rituals;
        let enabled_rituals;
        if (enabledRaw !== void 0) {
          if (!Array.isArray(enabledRaw)) {
            throw new Error("Invalid array field: enabled_rituals");
          }
          enabled_rituals = enabledRaw.map((entry) => {
            if (typeof entry !== "string" || !RITUAL_TYPES.includes(entry)) {
              throw new Error(`Invalid ritual type: ${String(entry)}`);
            }
            return entry;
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
          enabled_rituals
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
          ran_at: optionalString(args, "ran_at")
        });
      }
      if (action === "list_runs") {
        return engine.schedule.list_runs({
          ritual_type: optionalEnum(args, "ritual_type", RITUAL_TYPES),
          local_date: optionalString(args, "local_date"),
          limit: optionalNumber(args, "limit")
        });
      }
      return invalidAction(name, action);
    }
    case "perry_watchers": {
      const action = requireString(args, "action");
      const autoActOpts = !opts?.readOnly && !opts?.watcherMode ? { allowAutoAct: true, approvedVia: "interactive_chat" } : { allowAutoAct: false };
      if (action === "list") {
        return engine.watchers.list({
          enabled_only: optionalBoolean(args, "enabled_only"),
          source_kind: optionalEnum(args, "source_kind", WATCHER_SOURCE_KINDS)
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
            seed_seen_keys: optionalStringArray(args, "seed_seen_keys")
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
            confirmed_auto_act: optionalBoolean(args, "confirmed_auto_act")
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
          watcher_id: optionalString(args, "watcher_id")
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
          force_touch_checked_at: optionalBoolean(args, "force_touch_checked_at")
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

// src/mcp/protocol.ts
var MCP_PROTOCOL_VERSION = "2024-11-05";
var SERVER_INFO = {
  name: "perry-agent",
  version: "0.2.0"
};
function isPlainObject5(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isValidId(value) {
  return value === null || typeof value === "string" || typeof value === "number" && Number.isFinite(value);
}
function jsonRpcResult(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}
function jsonRpcError(id, code, message) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code, message }
  });
}
var StdioMcpServer = class {
  engine;
  io;
  readOnly;
  watcherMode;
  started = false;
  chain = Promise.resolve();
  closePromise = null;
  constructor(engine, io, opts) {
    this.engine = engine;
    this.io = io ?? {
      input: process.stdin,
      output: process.stdout,
      error: process.stderr
    };
    this.readOnly = opts?.readOnly === true;
    this.watcherMode = opts?.watcherMode === true;
  }
  logError(message) {
    this.io.error.write(`[perry-mcp] ${message}
`);
  }
  start() {
    if (this.started) return;
    this.started = true;
    const rl = createInterface({
      input: this.io.input,
      crlfDelay: Infinity
    });
    rl.on("line", (line) => {
      this.chain = this.chain.then(async () => {
        const response = await this.handleMessage(line);
        if (response !== null) {
          this.io.output.write(`${response}
`);
        }
      }).catch((err) => {
        this.logError(err instanceof Error ? err.message : String(err));
      });
    });
    rl.on("error", (err) => {
      this.logError(err instanceof Error ? err.message : String(err));
    });
    this.closePromise = new Promise((resolve) => {
      rl.once("close", () => {
        void this.chain.finally(resolve);
      });
    });
  }
  async waitForClose() {
    if (this.closePromise) {
      await this.closePromise;
    }
  }
  async handleMessage(rawLine) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return null;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.logError("Failed to parse incoming JSON-RPC message");
      return jsonRpcError(null, -32700, "Parse error");
    }
    if (!isPlainObject5(parsed)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const hasId = Object.prototype.hasOwnProperty.call(parsed, "id") && parsed.id !== void 0;
    const id = hasId && isValidId(parsed.id) ? parsed.id : null;
    if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || parsed.method.length === 0 || hasId && !isValidId(parsed.id)) {
      return jsonRpcError(id, -32600, "Invalid Request");
    }
    if (!hasId) {
      return null;
    }
    const method = parsed.method;
    const params = parsed.params;
    if (params !== void 0 && !isPlainObject5(params)) {
      return jsonRpcError(id, -32602, "Invalid params: expected object");
    }
    switch (method) {
      case "initialize":
        return jsonRpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        });
      case "ping":
        return jsonRpcResult(id, {});
      case "tools/list": {
        const allowedTools = this.readOnly ? READ_ONLY_MCP_ACTIONS : this.watcherMode ? WATCHER_MODE_MCP_ACTIONS : null;
        const tools = allowedTools ? MCP_TOOL_DEFINITIONS.filter(
          (tool) => Object.hasOwn(allowedTools, tool.name)
        ) : MCP_TOOL_DEFINITIONS;
        return jsonRpcResult(id, { tools });
      }
      case "tools/call": {
        const toolName = params?.name;
        if (typeof toolName !== "string" || toolName.trim().length === 0) {
          return jsonRpcError(id, -32602, "Invalid params: tool name must be a non-empty string");
        }
        const toolArgs = params?.arguments === void 0 ? {} : params.arguments;
        try {
          const result = await dispatchMcpTool(
            this.engine,
            toolName,
            toolArgs,
            { readOnly: this.readOnly, watcherMode: this.watcherMode }
          );
          return jsonRpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            isError: false
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logError(`Tool error (${toolName}): ${message}`);
          return jsonRpcResult(id, {
            content: [{ type: "text", text: message }],
            isError: true
          });
        }
      }
      default:
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  }
};

// src/portability/archive.ts
import { createHash as createHash3, randomBytes as randomBytes7, scryptSync as scryptSync2 } from "node:crypto";
import {
  lstat as lstat10,
  mkdir as mkdir9,
  open as open8,
  readdir as readdir8,
  readFile as readFile3,
  realpath as realpath2,
  rename as rename6,
  unlink as unlink9
} from "node:fs/promises";
import path15 from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
var ARCHIVE_MAGIC = Buffer.from("PERRY1", "ascii");
var ARCHIVE_VERSION = 1;
var PREFIX_BYTES = 6 + 1 + 4;
var MAX_HEADER_BYTES = 16 * 1024;
var MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
var SCRYPT_MAXMEM2 = 256 * 1024 * 1024;
var MAX_SCRYPT_N = 262144;
var MAX_SCRYPT_R = 16;
var MAX_SCRYPT_P = 4;
var MAX_SCRYPT_WORK2 = 1048576 * 4;
var KEY_BYTES3 = 32;
var SALT_BYTES = 32;
var VALID_KINDS2 = new Set(RECORD_KINDS);
function isPlainObject6(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isEnoent4(err) {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
function assertNonEmptyPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Archive passphrase must be a non-empty string");
  }
}
function assertKeyBuffer(key) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES3) {
    throw new Error(`Invalid vault key length: expected ${KEY_BYTES3} bytes`);
  }
}
function assertSafeSegment2(value, label) {
  if (typeof value !== "string" || value.trim().length === 0 || value === "." || value.includes("..") || value.includes("/") || value.includes("\\") || value.includes("\0")) {
    throw new VaultIntegrityError(`Invalid ${label}: unsafe path segment`);
  }
  return value;
}
function assertInsideDir4(baseDir, targetPath) {
  const resolvedBase = path15.resolve(baseDir);
  const resolvedTarget = path15.resolve(targetPath);
  const prefix = resolvedBase.endsWith(path15.sep) ? resolvedBase : resolvedBase + path15.sep;
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(prefix)) {
    throw new VaultIntegrityError("Resolved path escapes vault directory");
  }
}
function assertScryptParams(params) {
  const { N, r, p } = params;
  if (!Number.isSafeInteger(N) || N < 2 || N > MAX_SCRYPT_N || (N & N - 1) !== 0) {
    throw new VaultIntegrityError("Invalid archive scrypt parameter N");
  }
  if (!Number.isSafeInteger(r) || r < 1 || r > MAX_SCRYPT_R) {
    throw new VaultIntegrityError("Invalid archive scrypt parameter r");
  }
  if (!Number.isSafeInteger(p) || p < 1 || p > MAX_SCRYPT_P) {
    throw new VaultIntegrityError("Invalid archive scrypt parameter p");
  }
  const estimatedMem = 128 * r * (N + p + 2);
  if (estimatedMem > SCRYPT_MAXMEM2) {
    throw new VaultIntegrityError(
      "Archive scrypt parameters exceed maximum allowed memory"
    );
  }
  if (N * r * p > MAX_SCRYPT_WORK2) {
    throw new VaultIntegrityError(
      "Archive scrypt parameters exceed maximum allowed cost"
    );
  }
}
function parseKdfHeader(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new VaultIntegrityError("Invalid archive KDF header JSON", {
      cause: err
    });
  }
  if (!isPlainObject6(parsed)) {
    throw new VaultIntegrityError("Invalid archive KDF header: expected object");
  }
  if (parsed.v !== ARCHIVE_VERSION || parsed.kdf !== "scrypt") {
    throw new VaultIntegrityError("Unsupported archive KDF header version or KDF");
  }
  const params = {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p
  };
  assertScryptParams(params);
  if (typeof parsed.salt !== "string" || parsed.salt.length === 0 || !/^[A-Za-z0-9_-]+$/.test(parsed.salt)) {
    throw new VaultIntegrityError("Invalid archive KDF salt");
  }
  const saltBytes = Buffer.from(parsed.salt, "base64url");
  if (saltBytes.length < 16 || saltBytes.toString("base64url") !== parsed.salt) {
    throw new VaultIntegrityError("Invalid archive KDF salt encoding");
  }
  return {
    v: ARCHIVE_VERSION,
    kdf: "scrypt",
    N: params.N,
    r: params.r,
    p: params.p,
    salt: parsed.salt,
    saltBytes
  };
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => v === void 0 ? "null" : canonicalJson(v)).join(",")}]`;
  }
  const obj = value;
  const keys = Object.keys(obj).sort();
  const entries = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === void 0) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${entries.join(",")}}`;
}
function sha256Hex(input) {
  return createHash3("sha256").update(input, "utf8").digest("hex");
}
function makeDeterministicFilename(timestampMs, hashHex) {
  const ts = String(Math.max(0, Math.trunc(timestampMs))).padStart(13, "0");
  return `${ts}-${hashHex.slice(0, 8)}.enc`;
}
function validateEnvelope(raw, expectedKind, expectedId) {
  if (!isPlainObject6(raw)) {
    throw new VaultIntegrityError(
      `Invalid archive revision envelope (${expectedKind}/${expectedId})`
    );
  }
  if (raw.id !== expectedId || raw.kind !== expectedKind) {
    throw new VaultIntegrityError(
      `Archive revision envelope id/kind mismatch (${expectedKind}/${expectedId})`
    );
  }
  if (typeof raw.timestamp_ms !== "number" || !Number.isFinite(raw.timestamp_ms)) {
    throw new VaultIntegrityError(
      `Invalid archive revision timestamp_ms (${expectedKind}/${expectedId})`
    );
  }
  if (raw.schema_ver !== SCHEMA_VER) {
    throw new VaultIntegrityError(
      `Unsupported archive revision schema_ver (${expectedKind}/${expectedId})`
    );
  }
  if (raw.tombstone !== void 0 && typeof raw.tombstone !== "boolean") {
    throw new VaultIntegrityError("Invalid archive revision tombstone flag");
  }
  if (raw.merge_fields !== void 0 && typeof raw.merge_fields !== "boolean") {
    throw new VaultIntegrityError("Invalid archive revision merge_fields flag");
  }
  if (raw.reset_after_ms !== void 0 && (typeof raw.reset_after_ms !== "number" || !Number.isFinite(raw.reset_after_ms))) {
    throw new VaultIntegrityError("Invalid archive revision reset_after_ms");
  }
  if (raw.field_timestamps !== void 0) {
    if (!isPlainObject6(raw.field_timestamps)) {
      throw new VaultIntegrityError("Invalid archive revision field_timestamps");
    }
    for (const v of Object.values(raw.field_timestamps)) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new VaultIntegrityError(
          "Invalid archive revision field_timestamps entry"
        );
      }
    }
  }
  if (!("data" in raw)) {
    throw new VaultIntegrityError("Archive revision missing data field");
  }
  return raw;
}
function validateTranscript(raw) {
  if (!isPlainObject6(raw)) {
    throw new VaultIntegrityError("Invalid archive transcript entry");
  }
  if (raw.schema_ver !== 1) {
    throw new VaultIntegrityError("Unsupported archive transcript schema_ver");
  }
  if (typeof raw.source_platform !== "string" || raw.source_platform.trim().length === 0 || typeof raw.session_id !== "string" || raw.session_id.trim().length === 0 || typeof raw.started_at !== "string" || !Array.isArray(raw.messages) || !raw.messages.every(
    (m) => isPlainObject6(m) && typeof m.role === "string" && typeof m.text === "string"
  ) || typeof raw.digest !== "string") {
    throw new VaultIntegrityError("Invalid archive transcript schema");
  }
  assertSafeSegment2(raw.source_platform, "transcript source_platform");
  return raw;
}
function parseBundle(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError("Corrupted archive bundle JSON", { cause: err });
  }
  if (!isPlainObject6(parsed)) {
    throw new VaultIntegrityError("Invalid archive bundle: expected object");
  }
  if (parsed.schema_ver !== 1) {
    throw new VaultIntegrityError(
      `Unsupported archive bundle schema_ver: ${String(parsed.schema_ver)}`
    );
  }
  if (typeof parsed.exported_at !== "string" || typeof parsed.source_vault_id !== "string" || !Array.isArray(parsed.records) || !Array.isArray(parsed.transcripts)) {
    throw new VaultIntegrityError("Invalid archive bundle structure");
  }
  const records = [];
  for (const entry of parsed.records) {
    if (!isPlainObject6(entry)) {
      throw new VaultIntegrityError("Invalid archive record entry");
    }
    if (typeof entry.kind !== "string" || !VALID_KINDS2.has(entry.kind)) {
      throw new VaultIntegrityError(`Invalid archive record kind: ${String(entry.kind)}`);
    }
    const kind = entry.kind;
    if (typeof entry.id !== "string") {
      throw new VaultIntegrityError("Invalid archive record id: expected string");
    }
    const id = assertSafeSegment2(entry.id, "archive record id");
    if (!Array.isArray(entry.revisions)) {
      throw new VaultIntegrityError(`Invalid archive revisions for ${kind}/${id}`);
    }
    const revisions = entry.revisions.map((rev) => validateEnvelope(rev, kind, id));
    records.push({ kind, id, revisions });
  }
  const transcripts = parsed.transcripts.map(validateTranscript);
  return {
    schema_ver: 1,
    exported_at: parsed.exported_at,
    source_vault_id: parsed.source_vault_id,
    records,
    transcripts
  };
}
function isErrno5(err, code) {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}
async function assertRealDir2(dirPath, baseReal) {
  const st = await lstat10(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VaultIntegrityError(`Refusing symlink or non-directory in vault: ${dirPath}`);
  }
  const realDir = await realpath2(dirPath);
  if (baseReal !== void 0) {
    assertInsideDir4(baseReal, realDir);
  }
  return realDir;
}
async function ensureSafeSubdir2(vaultDir, baseDir, segments) {
  const vaultReal = await assertRealDir2(vaultDir);
  try {
    await mkdir9(baseDir);
  } catch (err) {
    if (!isErrno5(err, "EEXIST")) throw err;
  }
  const baseReal = await assertRealDir2(baseDir, vaultReal);
  let current = baseDir;
  for (const segment of segments) {
    current = path15.join(current, segment);
    assertInsideDir4(baseDir, current);
    try {
      await mkdir9(current);
    } catch (err) {
      if (!isErrno5(err, "EEXIST")) throw err;
    }
    await assertRealDir2(current, baseReal);
  }
  return current;
}
async function writeFileAtomic4(targetPath, data) {
  const rand = randomBytes7(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh;
  try {
    fh = await open8(tmpPath, "wx", 384);
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = void 0;
    await rename6(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {
      });
    }
    await unlink9(tmpPath).catch(() => {
    });
    throw err;
  }
}
async function assertSourceVaultExists(vaultDir) {
  const resolved = path15.resolve(vaultDir);
  const manifestPath = path15.join(resolved, "manifest.json");
  const keycheckPath = path15.join(resolved, "keycheck.enc");
  try {
    const vaultReal = await assertRealDir2(resolved);
    for (const filePath of [manifestPath, keycheckPath]) {
      const st = await lstat10(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new VaultIntegrityError(
          `Refusing symlink or non-regular file in source vault: ${filePath}`
        );
      }
      const realFile = await realpath2(filePath);
      if (path15.dirname(realFile) !== vaultReal) {
        throw new VaultIntegrityError(
          `Source vault file escapes vault directory: ${filePath}`
        );
      }
      await readFile3(filePath);
    }
  } catch (err) {
    if (isEnoent4(err)) {
      throw new VaultIntegrityError(
        "Source vault is missing manifest.json or keycheck.enc",
        { cause: err }
      );
    }
    throw err;
  }
}
async function hasAnyEntries2(dirPath) {
  try {
    const entries = await readdir8(dirPath);
    return entries.length > 0;
  } catch (err) {
    if (isEnoent4(err)) return false;
    throw err;
  }
}
async function chooseAvailableFilename(dir, timestampMs, hashHex) {
  const primary = makeDeterministicFilename(timestampMs, hashHex);
  const existingNames = new Set(await readdir8(dir));
  if (!existingNames.has(primary)) return primary;
  const ts = String(Math.max(0, Math.trunc(timestampMs))).padStart(13, "0");
  for (let i = 0; i < hashHex.length - 8; i += 1) {
    const candidate = `${ts}-${hashHex.slice(0, 8 + i + 1)}.enc`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${ts}-${randomBytes7(8).toString("hex")}.enc`;
}
async function exportEncryptedArchive(vaultDir, vaultKey, exportPassphrase, outPath) {
  assertKeyBuffer(vaultKey);
  assertNonEmptyPassphrase(exportPassphrase);
  if (typeof outPath !== "string" || outPath.trim().length === 0) {
    throw new Error("outPath must be a non-empty string");
  }
  await assertSourceVaultExists(vaultDir);
  const store = new VaultStore(vaultDir, vaultKey);
  const manifest = await store.ensureInitialized();
  const records = [];
  for (const kind of RECORD_KINDS) {
    const items = await store.list(kind, { includeDeleted: true });
    for (const item of items) {
      const revisions = await store.getHistory(kind, item.id);
      if (revisions.length > 0) {
        records.push({ kind, id: item.id, revisions });
      }
    }
  }
  const transcripts = await store.listTranscripts();
  const bundle = {
    schema_ver: 1,
    exported_at: (/* @__PURE__ */ new Date()).toISOString(),
    source_vault_id: manifest.vault_id,
    records,
    transcripts
  };
  const compressed = gzipSync(Buffer.from(JSON.stringify(bundle), "utf8"));
  const salt = randomBytes7(SALT_BYTES);
  const header = {
    v: ARCHIVE_VERSION,
    kdf: "scrypt",
    N: DEFAULT_SCRYPT_PARAMS.N,
    r: DEFAULT_SCRYPT_PARAMS.r,
    p: DEFAULT_SCRYPT_PARAMS.p,
    salt: salt.toString("base64url")
  };
  const headerJson = JSON.stringify(header);
  const headerBuf = Buffer.from(headerJson, "utf8");
  const versionBuf = Buffer.from([ARCHIVE_VERSION]);
  const headerLenBuf = Buffer.allocUnsafe(4);
  headerLenBuf.writeUInt32BE(headerBuf.length, 0);
  const aad = `PERRY1|${ARCHIVE_VERSION}|${headerJson}`;
  const kek = scryptSync2(exportPassphrase, salt, KEY_BYTES3, {
    N: header.N,
    r: header.r,
    p: header.p,
    maxmem: SCRYPT_MAXMEM2
  });
  let archiveBytes;
  try {
    const envelope = encryptEnvelope(kek, compressed, aad);
    archiveBytes = Buffer.concat([
      ARCHIVE_MAGIC,
      versionBuf,
      headerLenBuf,
      headerBuf,
      envelope
    ]);
  } finally {
    kek.fill(0);
  }
  const resolvedOut = path15.resolve(outPath);
  await mkdir9(path15.dirname(resolvedOut), { recursive: true });
  await writeFileAtomic4(resolvedOut, archiveBytes);
  return {
    recordCount: records.length,
    transcriptCount: transcripts.length,
    bytes: archiveBytes.length
  };
}
async function importEncryptedArchive(archivePath, exportPassphrase, targetVaultDir, targetVaultKey, opts) {
  assertKeyBuffer(targetVaultKey);
  assertNonEmptyPassphrase(exportPassphrase);
  const mode = opts?.mode ?? "restore";
  if (mode !== "restore" && mode !== "merge") {
    throw new Error(`Invalid archive import mode: ${String(mode)}`);
  }
  const raw = await readFile3(archivePath);
  if (raw.length <= PREFIX_BYTES) {
    throw new VaultIntegrityError("Invalid archive: truncated file header");
  }
  if (!raw.subarray(0, 6).equals(ARCHIVE_MAGIC)) {
    throw new VaultIntegrityError("Invalid archive: bad magic bytes (expected PERRY1)");
  }
  const version = raw[6];
  if (version !== ARCHIVE_VERSION) {
    throw new VaultIntegrityError(`Unsupported archive version: ${version}`);
  }
  const headerLen = raw.readUInt32BE(7);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || PREFIX_BYTES + headerLen >= raw.length) {
    throw new VaultIntegrityError("Invalid archive: bad KDF header length");
  }
  const headerJson = raw.subarray(PREFIX_BYTES, PREFIX_BYTES + headerLen).toString("utf8");
  const header = parseKdfHeader(headerJson);
  const envelope = raw.subarray(PREFIX_BYTES + headerLen);
  const aad = `PERRY1|${ARCHIVE_VERSION}|${headerJson}`;
  let kek;
  try {
    kek = scryptSync2(exportPassphrase, header.saltBytes, KEY_BYTES3, {
      N: header.N,
      r: header.r,
      p: header.p,
      maxmem: SCRYPT_MAXMEM2
    });
  } catch (err) {
    throw new VaultIntegrityError("Archive key derivation failed", {
      cause: err
    });
  }
  let compressed;
  try {
    compressed = decryptEnvelope(kek, envelope, aad);
  } catch (err) {
    throw new VaultIntegrityError(
      "Archive decryption failed: wrong passphrase or tampered data",
      { cause: err }
    );
  } finally {
    kek.fill(0);
  }
  let decompressed;
  try {
    decompressed = gunzipSync(compressed, {
      maxOutputLength: MAX_DECOMPRESSED_BYTES
    });
  } catch (err) {
    throw new VaultIntegrityError("Archive decompression failed or exceeded limit", {
      cause: err
    });
  }
  const bundle = parseBundle(decompressed);
  const resolvedVaultDir = path15.resolve(targetVaultDir);
  const eventsDir = path15.join(resolvedVaultDir, "events");
  const transcriptsDir = path15.join(resolvedVaultDir, "transcripts");
  if (mode === "restore") {
    const [hasEvents, hasTranscripts] = await Promise.all([
      hasAnyEntries2(eventsDir),
      hasAnyEntries2(transcriptsDir)
    ]);
    if (hasEvents || hasTranscripts) {
      throw new Error(
        "Target vault is not empty; use an empty directory for restore or mode: 'merge'"
      );
    }
  }
  const targetStore = new VaultStore(resolvedVaultDir, targetVaultKey);
  await targetStore.ensureInitialized();
  let importedRecords = 0;
  for (const record of bundle.records) {
    const existingRevs = await targetStore.getHistory(record.kind, record.id);
    const existingHashes = new Set(
      existingRevs.map((rev) => sha256Hex(canonicalJson(rev)))
    );
    const recordDir = path15.join(eventsDir, record.kind, record.id);
    assertInsideDir4(eventsDir, recordDir);
    let wroteAny = false;
    for (const rev of record.revisions) {
      const hashHex = sha256Hex(canonicalJson(rev));
      if (existingHashes.has(hashHex)) continue;
      await ensureSafeSubdir2(resolvedVaultDir, eventsDir, [
        record.kind,
        record.id
      ]);
      const filename = await chooseAvailableFilename(
        recordDir,
        rev.timestamp_ms,
        hashHex
      );
      const targetPath = path15.join(recordDir, filename);
      const revAad = `${record.id}|${record.kind}|${filename}|${SCHEMA_VER}`;
      const ciphertext = encryptEnvelope(
        targetVaultKey,
        Buffer.from(JSON.stringify(rev), "utf8"),
        revAad
      );
      await writeFileAtomic4(targetPath, ciphertext);
      existingHashes.add(hashHex);
      wroteAny = true;
    }
    if (wroteAny) {
      importedRecords += 1;
    }
  }
  const existingTranscripts = await targetStore.listTranscripts();
  const existingTranscriptHashes = new Set(
    existingTranscripts.map((t) => sha256Hex(canonicalJson(t)))
  );
  let importedTranscripts = 0;
  for (const transcript of bundle.transcripts) {
    const hashHex = sha256Hex(canonicalJson(transcript));
    if (existingTranscriptHashes.has(hashHex)) continue;
    const platform = transcript.source_platform;
    const opaqueSessionId = sha256Hex(`${platform}:${transcript.session_id}`).slice(
      0,
      32
    );
    const sessionDir = await ensureSafeSubdir2(resolvedVaultDir, transcriptsDir, [
      platform,
      opaqueSessionId
    ]);
    const parsedTs = Date.parse(transcript.started_at);
    const tsMs = Number.isFinite(parsedTs) && parsedTs >= 0 ? parsedTs : 0;
    const filename = await chooseAvailableFilename(sessionDir, tsMs, hashHex);
    const targetPath = path15.join(sessionDir, filename);
    const chunkAad = `${platform}/${opaqueSessionId}|transcript|${filename}|${SCHEMA_VER}`;
    const ciphertext = encryptEnvelope(
      targetVaultKey,
      Buffer.from(JSON.stringify(transcript), "utf8"),
      chunkAad
    );
    await writeFileAtomic4(targetPath, ciphertext);
    existingTranscriptHashes.add(hashHex);
    importedTranscripts += 1;
  }
  return { importedRecords, importedTranscripts };
}

// src/portability/transcripts.ts
import { createHash as createHash4 } from "node:crypto";
import { constants as fsConstants7 } from "node:fs";
import { lstat as lstat11, open as open9, readdir as readdir9, realpath as realpath3, unlink as unlink10 } from "node:fs/promises";
import os9 from "node:os";
import path17 from "node:path";

// src/portability/parsers.ts
import path16 from "node:path";
var DATA_URL_BASE64_REGEX = /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=_-]+/g;
var LONG_BASE64_REGEX = /(?<![A-Za-z0-9_/-])[A-Za-z0-9+/]{160,}={0,2}(?![A-Za-z0-9_/-])/g;
var PERRY_TOOL_REGEX = /(?:^|[^a-z0-9_]|__)perry_[a-z0-9_]+/i;
var PERRY_SLASH_CMD_REGEX = /(?:^|\s)\/perry(?:\s|$|[:.,!?])/i;
var MAX_MESSAGE_TEXT_CHARS = 8e3;
var MAX_TOOL_NAMES_PER_MESSAGE = 50;
var MAX_DIGEST_USER_CHARS = 160;
var MAX_DIGEST_TOOLS_CHARS = 120;
var MAX_DIGEST_TOTAL_CHARS = 400;
var BINARY_BLOCK_TYPES = /* @__PURE__ */ new Set([
  "image",
  "image_url",
  "input_image",
  "audio",
  "input_audio",
  "file",
  "blob",
  "binary",
  "video"
]);
function isPlainObject7(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asNonEmptyString(value) {
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : void 0;
}
function normalizeTimestamp(value) {
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
    return void 0;
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    const ms = value < 1e11 ? value * 1e3 : value;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) {
      return d.toISOString();
    }
  }
  return void 0;
}
function sanitizeText(raw) {
  let cleaned = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replace(DATA_URL_BASE64_REGEX, "[binary-data omitted]").replace(LONG_BASE64_REGEX, "[binary-data omitted]").replace(/\n{3,}/g, "\n\n").trim();
  if (cleaned.length > MAX_MESSAGE_TEXT_CHARS) {
    cleaned = cleaned.slice(0, MAX_MESSAGE_TEXT_CHARS).trimEnd() + "\u2026[truncated]";
  }
  return cleaned;
}
function formatToolSummary(names) {
  const unique = [];
  const seen = /* @__PURE__ */ new Set();
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  if (unique.length === 0) return void 0;
  if (unique.length <= MAX_TOOL_NAMES_PER_MESSAGE) {
    return unique.join(", ");
  }
  return `${unique.slice(0, MAX_TOOL_NAMES_PER_MESSAGE).join(", ")} (+${unique.length - MAX_TOOL_NAMES_PER_MESSAGE} more)`;
}
function extractToolName(item) {
  const direct = asNonEmptyString(item.name);
  if (direct) return direct;
  if (isPlainObject7(item.function)) {
    return asNonEmptyString(item.function.name);
  }
  return void 0;
}
function parseJsonlObjects(jsonl) {
  if (typeof jsonl !== "string" || jsonl.length === 0) return [];
  const records = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (isPlainObject7(parsed)) {
      records.push(parsed);
    }
  }
  return records;
}
function trackTimestamp(state, iso) {
  if (!iso) return;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return;
  if (state.startedMs === void 0 || ms < state.startedMs) {
    state.startedMs = ms;
  }
  if (state.endedMs === void 0 || ms > state.endedMs) {
    state.endedMs = ms;
  }
}
function truncateSingleLine(text, maxChars) {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return single.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "\u2026";
}
function buildDigest(messages) {
  if (messages.length === 0) return "Empty session";
  const firstUser = messages.find((m) => m.role === "user" && m.text.length > 0);
  const allTools = [];
  const seenTools = /* @__PURE__ */ new Set();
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
  const parts = [];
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
function finalizeTranscript(platform, sessionId, workspace, tsState, messages) {
  const result = {
    schema_ver: 1,
    source_platform: platform,
    session_id: sessionId,
    started_at: new Date(tsState.startedMs ?? 0).toISOString(),
    messages,
    digest: buildDigest(messages)
  };
  const cleanWorkspace = asNonEmptyString(workspace);
  if (cleanWorkspace) {
    result.workspace = cleanWorkspace;
  }
  if (tsState.endedMs !== void 0) {
    result.ended_at = new Date(tsState.endedMs).toISOString();
  }
  return result;
}
function mapRole(raw) {
  if (typeof raw !== "string") return void 0;
  const lower = raw.toLowerCase();
  if (lower === "user" || lower === "user_input") return "user";
  if (lower === "assistant" || lower === "model" || lower === "planner_response") {
    return "assistant";
  }
  if (lower === "system" || lower === "developer") return "system";
  if (lower === "tool" || lower === "tool_result" || lower === "function") {
    return "tool";
  }
  return void 0;
}
function extractContentAndTools(content, texts, tools) {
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
    if (!isPlainObject7(block)) continue;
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
    if (isPlainObject7(block.functionCall)) {
      const name = asNonEmptyString(block.functionCall.name);
      if (name) tools.push(name);
      continue;
    }
    if (isPlainObject7(block.functionResponse)) {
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
function pushMessage(messages, role, timestamp, texts, tools) {
  const joinedText = sanitizeText(texts.join("\n"));
  const toolSummary = formatToolSummary(tools);
  if (!joinedText && !toolSummary) return;
  const msg = { role, text: joinedText };
  if (timestamp) msg.timestamp = timestamp;
  if (toolSummary) msg.tool_summary = toolSummary;
  messages.push(msg);
}
function parseAntigravityTranscript(jsonl, sessionId, workspace) {
  const records = parseJsonlObjects(jsonl);
  const tsState = {};
  const messages = [];
  let resolvedWorkspace = asNonEmptyString(workspace);
  for (const rec of records) {
    if (!resolvedWorkspace) {
      resolvedWorkspace = asNonEmptyString(rec.workspace) ?? asNonEmptyString(rec.cwd);
    }
    const timestamp = normalizeTimestamp(
      rec.timestamp ?? rec.created_at ?? rec.ts ?? rec.time
    );
    trackTimestamp(tsState, timestamp);
    const recType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    const msgObj = isPlainObject7(rec.message) ? rec.message : void 0;
    const role = mapRole(rec.role) ?? mapRole(msgObj?.role) ?? mapRole(rec.type) ?? (recType === "tool_call" ? "assistant" : void 0);
    if (!role) continue;
    const texts = [];
    const tools = [];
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
    for (const key of ["tool_calls", "toolCalls"]) {
      const calls = rec[key];
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (!isPlainObject7(call)) continue;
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
function parseClaudeTranscript(jsonl, sessionId, workspace) {
  const records = parseJsonlObjects(jsonl);
  const tsState = {};
  const messages = [];
  let resolvedWorkspace = asNonEmptyString(workspace);
  for (const rec of records) {
    if (!resolvedWorkspace) {
      resolvedWorkspace = asNonEmptyString(rec.cwd) ?? asNonEmptyString(rec.workspace);
    }
    const timestamp = normalizeTimestamp(rec.timestamp ?? rec.created_at);
    const recType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    if (recType === "file-history-snapshot" || recType === "queue-operation" || recType === "progress" || recType === "summary") {
      continue;
    }
    trackTimestamp(tsState, timestamp);
    const msgObj = isPlainObject7(rec.message) ? rec.message : void 0;
    const role = mapRole(msgObj?.role) ?? mapRole(rec.role) ?? mapRole(recType);
    if (!role) continue;
    const texts = [];
    const tools = [];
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
function parseCodexTranscript(jsonl, sessionId) {
  const records = parseJsonlObjects(jsonl);
  const tsState = {};
  const messages = [];
  const seenResponseTexts = /* @__PURE__ */ new Set();
  let resolvedWorkspace;
  for (const rec of records) {
    const timestamp = normalizeTimestamp(rec.timestamp ?? rec.created_at);
    trackTimestamp(tsState, timestamp);
    const recType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    const payload = isPlainObject7(rec.payload) ? rec.payload : void 0;
    if (recType === "session_meta" || recType === "turn_context") {
      if (!resolvedWorkspace && payload) {
        resolvedWorkspace = asNonEmptyString(payload.cwd) ?? asNonEmptyString(payload.workspace);
      }
      continue;
    }
    if (!resolvedWorkspace) {
      resolvedWorkspace = asNonEmptyString(rec.cwd) ?? asNonEmptyString(rec.workspace) ?? (payload ? asNonEmptyString(payload.cwd) ?? asNonEmptyString(payload.workspace) : void 0);
    }
    if (recType === "response_item" && payload) {
      const itemType = typeof payload.type === "string" ? payload.type.toLowerCase() : "";
      if (itemType === "message") {
        const role2 = mapRole(payload.role);
        if (!role2) continue;
        const texts = [];
        const tools = [];
        extractContentAndTools(payload.content, texts, tools);
        const beforeLen = messages.length;
        pushMessage(messages, role2, timestamp, texts, tools);
        if (messages.length > beforeLen) {
          seenResponseTexts.add(`${role2}\0${messages[messages.length - 1].text}`);
        }
        continue;
      }
      if (itemType === "function_call" || itemType === "custom_tool_call" || itemType === "local_shell_call") {
        const toolName = extractToolName(payload) ?? (itemType === "local_shell_call" ? "shell" : void 0);
        if (toolName) {
          pushMessage(messages, "assistant", timestamp, [], [toolName]);
        }
        continue;
      }
      continue;
    }
    if (recType === "event_msg" && payload) {
      const eventType = typeof payload.type === "string" ? payload.type.toLowerCase() : "";
      const role2 = eventType === "user_message" ? "user" : eventType === "agent_message" ? "assistant" : void 0;
      const text = asNonEmptyString(payload.message);
      if (role2 && text) {
        const cleaned = sanitizeText(text);
        if (cleaned && !seenResponseTexts.has(`${role2}\0${cleaned}`)) {
          pushMessage(messages, role2, timestamp, [cleaned], []);
        }
      }
      continue;
    }
    const role = mapRole(rec.role);
    if (role) {
      const texts = [];
      const tools = [];
      extractContentAndTools(rec.content, texts, tools);
      if (typeof rec.text === "string") {
        extractContentAndTools(rec.text, texts, tools);
      }
      if (Array.isArray(rec.tool_calls)) {
        for (const call of rec.tool_calls) {
          if (!isPlainObject7(call)) continue;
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
function isPerrySession(transcript, approvedPersonalDirs) {
  const workspace = asNonEmptyString(transcript.workspace);
  if (workspace) {
    const posixNormalized = path16.posix.normalize(workspace.replaceAll("\\", "/"));
    const resolvedNormalized = path16.isAbsolute(posixNormalized) ? path16.resolve(posixNormalized).replaceAll("\\", "/") : posixNormalized;
    const segments = resolvedNormalized.split("/").filter((s) => s.length > 0);
    if (segments.includes("my-perry")) {
      return true;
    }
    if (path16.isAbsolute(posixNormalized)) {
      const resolvedWs = path16.resolve(posixNormalized);
      for (const rawDir of approvedPersonalDirs) {
        const dir = asNonEmptyString(rawDir);
        if (!dir) continue;
        const normalizedDir = path16.posix.normalize(dir.replaceAll("\\", "/"));
        if (/^[A-Za-z]:\/?$/.test(normalizedDir) || normalizedDir === "/") continue;
        if (!path16.isAbsolute(normalizedDir)) continue;
        const resolvedDir = path16.resolve(normalizedDir);
        if (resolvedDir === path16.parse(resolvedDir).root) continue;
        const prefix = resolvedDir.endsWith(path16.sep) ? resolvedDir : resolvedDir + path16.sep;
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

// src/portability/transcripts.ts
var CODEX_MAX_DEPTH = 6;
var CODEX_ROLLOUT_REGEX = /^rollout-.*\.jsonl$/;
var MAX_TRANSCRIPT_FILE_BYTES = 32 * 1024 * 1024;
function isEnoent5(err) {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
function isInsideRoot(rootDir, filePath) {
  const resolvedRoot = path17.resolve(rootDir);
  const resolvedFile = path17.resolve(filePath);
  const prefix = resolvedRoot.endsWith(path17.sep) ? resolvedRoot : resolvedRoot + path17.sep;
  return resolvedFile.startsWith(prefix);
}
function canonicalJson2(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => v === void 0 ? "null" : canonicalJson2(v)).join(",")}]`;
  }
  const obj = value;
  const keys = Object.keys(obj).sort();
  const entries = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === void 0) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson2(val)}`);
  }
  return `{${entries.join(",")}}`;
}
function sha256Hex2(input) {
  return createHash4("sha256").update(input, "utf8").digest("hex");
}
function makeOpaqueSessionId(platform, sessionId) {
  return sha256Hex2(`${platform}:${sessionId}`).slice(0, 32);
}
async function resolveRealRoot(rootDir) {
  try {
    return await realpath3(rootDir);
  } catch (err) {
    if (isEnoent5(err)) return null;
    throw err;
  }
}
async function verifyParentInsideRealRoot(rootReal, filePath) {
  let parentReal;
  try {
    parentReal = await realpath3(path17.dirname(filePath));
  } catch (err) {
    if (isEnoent5(err)) return null;
    throw err;
  }
  if (parentReal !== rootReal && !isInsideRoot(rootReal, parentReal)) {
    return null;
  }
  return parentReal;
}
async function isRealDirectory(dirPath) {
  try {
    const st = await lstat11(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch (err) {
    if (isEnoent5(err)) return false;
    throw err;
  }
}
async function discoverAntigravity(rootDir) {
  let entries;
  try {
    entries = await readdir9(rootDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent5(err)) return [];
    throw err;
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const sysDir = path17.join(rootDir, entry.name, ".system_generated");
    if (!isInsideRoot(rootDir, sysDir) || !await isRealDirectory(sysDir)) continue;
    const logsDir = path17.join(sysDir, "logs");
    if (!isInsideRoot(rootDir, logsDir) || !await isRealDirectory(logsDir)) continue;
    const filePath = path17.join(logsDir, "transcript.jsonl");
    if (!isInsideRoot(rootDir, filePath)) continue;
    try {
      const st = await lstat11(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch (err) {
      if (isEnoent5(err)) continue;
      throw err;
    }
    found.push({
      platform: "antigravity",
      rootDir,
      filePath,
      relPath: path17.relative(rootDir, filePath),
      rawSessionId: entry.name
    });
  }
  return found;
}
async function discoverClaude(rootDir) {
  let projectEntries;
  try {
    projectEntries = await readdir9(rootDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent5(err)) return [];
    throw err;
  }
  const found = [];
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
    const projectDir = path17.join(rootDir, projectEntry.name);
    if (!isInsideRoot(rootDir, projectDir)) continue;
    let fileEntries;
    try {
      fileEntries = await readdir9(projectDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent5(err)) continue;
      throw err;
    }
    for (const fileEntry of fileEntries) {
      if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || !fileEntry.name.endsWith(".jsonl")) {
        continue;
      }
      const filePath = path17.join(projectDir, fileEntry.name);
      if (!isInsideRoot(rootDir, filePath)) continue;
      found.push({
        platform: "claude",
        rootDir,
        filePath,
        relPath: path17.relative(rootDir, filePath),
        rawSessionId: fileEntry.name.slice(0, -".jsonl".length)
      });
    }
  }
  return found;
}
async function discoverCodex(rootDir) {
  const found = [];
  async function walk(currentDir, depth) {
    if (depth > CODEX_MAX_DEPTH) return;
    let entries;
    try {
      entries = await readdir9(currentDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent5(err)) return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path17.join(currentDir, entry.name);
      if (!isInsideRoot(rootDir, fullPath)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && CODEX_ROLLOUT_REGEX.test(entry.name)) {
        found.push({
          platform: "codex",
          rootDir,
          filePath: fullPath,
          relPath: path17.relative(rootDir, fullPath),
          rawSessionId: entry.name.slice(0, -".jsonl".length)
        });
      }
    }
  }
  await walk(rootDir, 0);
  return found;
}
function parseByPlatform(item, jsonl) {
  switch (item.platform) {
    case "antigravity":
      return parseAntigravityTranscript(jsonl, item.rawSessionId);
    case "claude":
      return parseClaudeTranscript(jsonl, item.rawSessionId);
    case "codex":
      return parseCodexTranscript(jsonl, item.rawSessionId);
  }
}
async function syncHostTranscripts(store, opts) {
  if (opts?.purgeSource === true && opts?.confirmedPurge !== true) {
    throw new Error(
      "Refusing to purge source transcript files without explicit confirmation (confirmedPurge: true)"
    );
  }
  const scope = opts?.scope ?? "perry-only";
  if (scope !== "perry-only" && scope !== "all") {
    throw new Error(`Invalid transcript sync scope: ${String(scope)}`);
  }
  if (opts?.sinceMs !== void 0 && (typeof opts.sinceMs !== "number" || !Number.isFinite(opts.sinceMs))) {
    throw new Error("sinceMs must be a finite number");
  }
  const approvedPersonalDirs = opts?.approvedPersonalDirs ?? [];
  const shouldPurge = opts?.purgeSource === true && opts?.confirmedPurge === true;
  const home = os9.homedir();
  const roots = {
    antigravityDir: opts?.roots?.antigravityDir ?? path17.join(home, ".gemini", "antigravity", "brain"),
    claudeDir: opts?.roots?.claudeDir ?? path17.join(home, ".claude", "projects"),
    codexDir: opts?.roots?.codexDir ?? path17.join(home, ".codex", "sessions")
  };
  const discovered = [
    ...await discoverAntigravity(roots.antigravityDir),
    ...await discoverClaude(roots.claudeDir),
    ...await discoverCodex(roots.codexDir)
  ];
  if (discovered.length === 0) {
    return { synced: 0, skippedWorkSessions: 0, purged: 0 };
  }
  const realRoots = /* @__PURE__ */ new Map();
  for (const rootDir of new Set(discovered.map((d) => d.rootDir))) {
    realRoots.set(rootDir, await resolveRealRoot(rootDir));
  }
  let existingHashes = null;
  const loadExistingHashes = async () => {
    if (existingHashes !== null) return existingHashes;
    const existingTranscripts = await store.listTranscripts();
    existingHashes = new Set(
      existingTranscripts.map((t) => sha256Hex2(canonicalJson2(t)))
    );
    return existingHashes;
  };
  const openFlags = fsConstants7.O_RDONLY | (fsConstants7.O_NOFOLLOW ?? 0);
  let synced = 0;
  let skippedWorkSessions = 0;
  let purged = 0;
  for (const item of discovered) {
    const rootReal = realRoots.get(item.rootDir);
    if (!rootReal) continue;
    const parentReal = await verifyParentInsideRealRoot(rootReal, item.filePath);
    if (!parentReal) continue;
    let leafStat;
    try {
      leafStat = await lstat11(item.filePath);
    } catch (err) {
      if (isEnoent5(err)) continue;
      throw err;
    }
    if (!leafStat.isFile() || leafStat.isSymbolicLink()) continue;
    let realFilePath;
    try {
      realFilePath = await realpath3(item.filePath);
    } catch (err) {
      if (isEnoent5(err)) continue;
      throw err;
    }
    if (!isInsideRoot(rootReal, realFilePath) || path17.dirname(realFilePath) !== parentReal) {
      continue;
    }
    let fh;
    let rawContent;
    let openedDev;
    let openedIno;
    try {
      try {
        fh = await open9(item.filePath, openFlags);
      } catch (err) {
        if (isEnoent5(err)) continue;
        const code = err?.code;
        if (code === "ELOOP") continue;
        throw err;
      }
      const fstat = await fh.stat();
      if (!fstat.isFile() || fstat.dev !== leafStat.dev || fstat.ino !== leafStat.ino) {
        continue;
      }
      if (opts?.sinceMs !== void 0 && fstat.mtimeMs < opts.sinceMs) {
        continue;
      }
      if (fstat.size > MAX_TRANSCRIPT_FILE_BYTES) {
        continue;
      }
      openedDev = fstat.dev;
      openedIno = fstat.ino;
      rawContent = await fh.readFile("utf8");
    } finally {
      if (fh) {
        await fh.close().catch(() => {
        });
      }
    }
    const transcript = parseByPlatform(item, rawContent);
    const matchesPerry = isPerrySession(transcript, approvedPersonalDirs);
    transcript.is_perry_session = matchesPerry;
    if (scope === "perry-only" && !matchesPerry) {
      skippedWorkSessions += 1;
      continue;
    }
    const hashes = await loadExistingHashes();
    const transcriptHash = sha256Hex2(canonicalJson2(transcript));
    if (!hashes.has(transcriptHash)) {
      const opaqueSessionId = makeOpaqueSessionId(
        item.platform,
        transcript.session_id
      );
      await store.putTranscriptChunk(item.platform, opaqueSessionId, transcript);
      hashes.add(transcriptHash);
      synced += 1;
    }
    if (shouldPurge) {
      const purgeParentReal = await verifyParentInsideRealRoot(rootReal, item.filePath);
      if (!purgeParentReal) continue;
      try {
        const currentStat = await lstat11(item.filePath);
        if (!currentStat.isFile() || currentStat.isSymbolicLink() || currentStat.dev !== openedDev || currentStat.ino !== openedIno) {
          continue;
        }
        const currentReal = await realpath3(item.filePath);
        if (!isInsideRoot(rootReal, currentReal) || path17.dirname(currentReal) !== purgeParentReal) {
          continue;
        }
        await unlink10(item.filePath);
        purged += 1;
      } catch (err) {
        if (isEnoent5(err)) continue;
        throw err;
      }
    }
  }
  return { synced, skippedWorkSessions, purged };
}

// src/security/out-of-band.ts
import { randomBytes as randomBytes8, timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";
var DEFAULT_TIMEOUT_MS = 5 * 60 * 1e3;
var MAX_BODY_BYTES = 16 * 1024;
var SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
};
var PayloadTooLargeError = class extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
    this.name = "PayloadTooLargeError";
  }
};
function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function timingSafeMatch(expected, candidate) {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual2(a, b);
}
function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== "string") return false;
  const host = hostHeader.trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
function isAllowedOrigin(originHeader, port) {
  if (typeof originHeader !== "string") return false;
  const origin = originHeader.trim().toLowerCase();
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}
function sendResponse(res, status, contentType, body, onFinished, extraHeaders) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    "Content-Type": contentType
  });
  if (onFinished) {
    res.end(body, onFinished);
  } else {
    res.end(body);
  }
}
function renderFormHtml(opts, token, errorMessage) {
  const safeTitle = escapeHtml(opts.title);
  const safeLabel = escapeHtml(opts.label);
  const safeToken = escapeHtml(token);
  const errorBlock = errorMessage ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>` : "";
  const confirmBlock = opts.confirm ? `<label for="confirm">Confirm ${safeLabel}</label>
       <input id="confirm" name="confirm" type="password" autocomplete="off" required />` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 420px; margin: 48px auto; padding: 0 20px; color: #111; background: #f8f9fb; }
    .card { background: #fff; border: 1px solid #d9dfe7; border-radius: 10px; padding: 24px; }
    h1 { font-size: 1.2rem; margin: 0 0 14px; }
    label { display: block; font-size: 0.9rem; margin: 12px 0 6px; font-weight: 600; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #bcc6d4; border-radius: 6px; font-size: 1rem; }
    button { margin-top: 16px; width: 100%; padding: 10px 14px; border: 0; border-radius: 6px; background: #1a56db; color: #fff; font-size: 1rem; font-weight: 600; cursor: pointer; }
    .error { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 8px 10px; font-size: 0.9rem; }
    .note { color: #4b5563; font-size: 0.82rem; margin-top: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${safeTitle}</h1>
    ${errorBlock}
    <form method="POST" action="/submit" autocomplete="off">
      <input type="hidden" name="token" value="${safeToken}" />
      <label for="secret">${safeLabel}</label>
      <input id="secret" name="secret" type="password" autocomplete="off" autofocus required />
      ${confirmBlock}
      <button type="submit">Submit</button>
    </form>
    <p class="note">One-time local prompt. This server shuts down immediately after submission.</p>
  </main>
</body>
</html>`;
}
function readBoundedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        cleanup();
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(err);
    };
    const onClose = () => {
      if (settled || req.readableEnded) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(new Error("Request aborted before completion"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}
function parseSingleFormField(params, field) {
  const values = params.getAll(field);
  if (values.length === 0) return null;
  if (values.length > 1) return "duplicate";
  return values[0];
}
function promptViaWeb(opts, timeoutMs) {
  const expectedToken = randomBytes8(32).toString("hex");
  return new Promise((resolve, reject) => {
    let settled = false;
    let listeningPort = 0;
    let timer;
    const server = http.createServer((req, res) => {
      void handleRequest(req, res).catch((err) => {
        if (!res.headersSent && !res.destroyed) {
          sendResponse(
            res,
            500,
            "text/plain; charset=utf-8",
            "Internal Server Error",
            void 0,
            { Connection: "close" }
          );
        }
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    });
    const forceCloseServer = (fn) => {
      if (timer) {
        clearTimeout(timer);
        timer = void 0;
      }
      server.closeAllConnections?.();
      server.close(() => fn());
    };
    const gracefulCloseServer = (fn) => {
      if (timer) {
        clearTimeout(timer);
        timer = void 0;
      }
      server.closeIdleConnections?.();
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 200);
      forceTimer.unref?.();
      server.close(() => {
        clearTimeout(forceTimer);
        fn();
      });
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      forceCloseServer(() => reject(err));
    };
    async function handleRequest(req, res) {
      if (settled) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Prompt is closed");
        return;
      }
      if (!isAllowedHost(req.headers.host, listeningPort)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      let url;
      try {
        url = new URL(req.url ?? "/", `http://127.0.0.1:${listeningPort}`);
      } catch {
        sendResponse(res, 400, "text/plain; charset=utf-8", "Bad Request");
        return;
      }
      if (req.method === "GET") {
        if (url.pathname !== "/") {
          sendResponse(res, 404, "text/plain; charset=utf-8", "Not Found");
          return;
        }
        const tokens = url.searchParams.getAll("token");
        if (tokens.length !== 1 || !timingSafeMatch(expectedToken, tokens[0])) {
          sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
          return;
        }
        sendResponse(
          res,
          200,
          "text/html; charset=utf-8",
          renderFormHtml(opts, expectedToken)
        );
        return;
      }
      if (req.method !== "POST") {
        sendResponse(res, 405, "text/plain; charset=utf-8", "Method Not Allowed");
        return;
      }
      if (url.pathname !== "/" && url.pathname !== "/submit") {
        sendResponse(res, 404, "text/plain; charset=utf-8", "Not Found");
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, listeningPort)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const rawContentType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const isJson = rawContentType === "application/json";
      const isForm = rawContentType === "application/x-www-form-urlencoded";
      if (!isJson && !isForm) {
        sendResponse(res, 415, "text/plain; charset=utf-8", "Unsupported Media Type");
        return;
      }
      const queryTokens = url.searchParams.getAll("token");
      if (queryTokens.length > 1) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const queryToken = queryTokens.length === 1 ? queryTokens[0] : null;
      if (queryToken !== null && !timingSafeMatch(expectedToken, queryToken)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      let rawBody;
      try {
        rawBody = await readBoundedBody(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendResponse(
            res,
            413,
            "text/plain; charset=utf-8",
            "Payload Too Large",
            void 0,
            { Connection: "close" }
          );
          return;
        }
        if (!res.destroyed) {
          sendResponse(res, 400, "text/plain; charset=utf-8", "Bad Request");
        }
        return;
      }
      let bodyToken = null;
      let secret = null;
      let confirm = null;
      if (isJson) {
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Expected JSON object" }));
          return;
        }
        const obj = parsed;
        if (obj.token !== void 0) {
          if (typeof obj.token !== "string") {
            sendResponse(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Forbidden" }));
            return;
          }
          bodyToken = obj.token;
        }
        secret = typeof obj.secret === "string" ? obj.secret : null;
        confirm = typeof obj.confirm === "string" ? obj.confirm : null;
      } else {
        const params = new URLSearchParams(rawBody);
        const tokenField = parseSingleFormField(params, "token");
        if (tokenField === "duplicate") {
          sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
          return;
        }
        bodyToken = tokenField;
        const secretField = parseSingleFormField(params, "secret");
        const confirmField = parseSingleFormField(params, "confirm");
        if (secretField === "duplicate" || confirmField === "duplicate") {
          sendResponse(
            res,
            400,
            "text/html; charset=utf-8",
            renderFormHtml(opts, expectedToken, "Invalid form submission.")
          );
          return;
        }
        secret = secretField;
        confirm = confirmField;
      }
      if (queryToken === null && bodyToken === null) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      if (bodyToken !== null && !timingSafeMatch(expectedToken, bodyToken)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const rejectValidation = (message) => {
        if (isJson) {
          sendResponse(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify({ error: message })
          );
        } else {
          sendResponse(
            res,
            400,
            "text/html; charset=utf-8",
            renderFormHtml(opts, expectedToken, message)
          );
        }
      };
      if (secret === null || secret.trim().length === 0) {
        rejectValidation("Secret cannot be empty.");
        return;
      }
      if (opts.confirm && confirm !== secret) {
        rejectValidation("Confirmation does not match.");
        return;
      }
      if (settled) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Prompt is closed");
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = void 0;
      }
      const acceptedSecret = secret;
      let finished = false;
      const finalize = () => {
        if (finished) return;
        finished = true;
        gracefulCloseServer(() => resolve(acceptedSecret));
      };
      res.on("close", finalize);
      if (isJson) {
        sendResponse(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({ ok: true }),
          finalize,
          { Connection: "close" }
        );
      } else {
        sendResponse(
          res,
          200,
          "text/html; charset=utf-8",
          `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Received</title></head><body><p>Received. You may close this window.</p></body></html>`,
          finalize,
          { Connection: "close" }
        );
      }
    }
    server.on("error", (err) => {
      fail(err);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        fail(new Error("Failed to bind ephemeral loopback server"));
        return;
      }
      listeningPort = addr.port;
      timer = setTimeout(() => {
        fail(new Error("Out-of-band secret prompt timed out"));
      }, timeoutMs);
      const promptUrl = `http://127.0.0.1:${listeningPort}/?token=${expectedToken}`;
      if (opts.openBrowser) {
        try {
          opts.openBrowser(promptUrl);
        } catch {
          process.stderr.write(`Open this one-time local prompt URL: ${promptUrl}
`);
        }
      } else {
        process.stderr.write(`Open this one-time local prompt URL: ${promptUrl}
`);
      }
    });
  });
}
function readMaskedLine(promptText, timeoutMs, io) {
  return new Promise((resolve, reject) => {
    const stdin = io?.input ?? process.stdin;
    const stderr = io?.output ?? process.stderr;
    const wasRaw = Boolean(stdin.isRaw);
    const decoder = new StringDecoder("utf8");
    let value = "";
    let done = false;
    let escState = "none";
    const timer = setTimeout(() => {
      cleanup();
      stderr.write("\n");
      reject(new Error("Out-of-band secret prompt timed out"));
    }, timeoutMs);
    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onClose);
      stdin.off("error", onError);
      if (typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };
    const finish = (err) => {
      if (done) return;
      cleanup();
      stderr.write("\n");
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };
    const onEnd = () => {
      finish();
    };
    const onClose = () => {
      finish(new Error("Secret input stream closed"));
    };
    const onError = (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    };
    const onData = (chunk) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      for (const ch of text) {
        if (done) return;
        if (escState === "esc") {
          if (ch === "[") {
            escState = "csi";
          } else if (ch === "O") {
            escState = "ss3";
          } else {
            escState = "none";
          }
          continue;
        }
        if (escState === "csi") {
          const code = ch.charCodeAt(0);
          if (code >= 64 && code <= 126) {
            escState = "none";
          }
          continue;
        }
        if (escState === "ss3") {
          escState = "none";
          continue;
        }
        if (ch === "\x1B") {
          escState = "esc";
          continue;
        }
        if (ch === "") {
          finish(new Error("Secret prompt cancelled"));
          return;
        }
        if (ch === "\r" || ch === "\n" || ch === "") {
          finish();
          return;
        }
        if (ch === "\x7F" || ch === "\b") {
          const chars = Array.from(value);
          chars.pop();
          value = chars.join("");
          continue;
        }
        if (ch >= " ") {
          value += ch;
        }
      }
    };
    stderr.write(promptText);
    if (typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onClose);
    stdin.on("error", onError);
  });
}
async function promptViaTty(opts, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  process.stderr.write(`${opts.title}
`);
  const secret = await readMaskedLine(`${opts.label}: `, timeoutMs);
  if (secret.trim().length === 0) {
    throw new Error("Secret cannot be empty");
  }
  if (opts.confirm) {
    const remaining = Math.max(1, deadline - Date.now());
    const confirmation = await readMaskedLine(`Confirm ${opts.label}: `, remaining);
    if (confirmation !== secret) {
      throw new Error("Confirmation does not match");
    }
  }
  return secret;
}
async function promptSecretOutOfBand(opts) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive finite number");
  }
  if (process.stdin.isTTY && !opts.preferWeb) {
    return promptViaTty(opts, timeoutMs);
  }
  return promptViaWeb(opts, timeoutMs);
}

// src/cli/commands.ts
var FORBIDDEN_SECRET_FLAGS = /* @__PURE__ */ new Set([
  "--key",
  "--vault-key",
  "--master-key",
  "--passphrase",
  "--recovery-passphrase",
  "--export-passphrase",
  "--import-passphrase",
  "--password"
]);
var BOOLEAN_FLAGS = /* @__PURE__ */ new Set([
  "json",
  "help",
  "h",
  "dry-run",
  "interactive",
  "include-completed",
  "purge-source",
  "delete-vault",
  "init-vault",
  "no-push",
  "no-pull",
  "merge",
  "read-only",
  "watcher-mode",
  "enabled-only",
  "event-only",
  "include-event-covered",
  "skip-workflows",
  "run-agentapi"
]);
var execFileAsync4 = promisify4(execFile7);
var SAFE_GATE_MODEL_REGEX = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
var SELF_UPDATE_ALLOWED_FLAGS = /* @__PURE__ */ new Set([
  "source",
  "ref",
  "dry-run",
  "skip-workflows",
  "json",
  "workspace",
  "home",
  "help",
  "h"
]);
var VAULT_COMMANDS = /* @__PURE__ */ new Set([
  "mcp",
  "vault",
  "run_ritual",
  "briefing",
  "session_briefing",
  "profile",
  "onboarding",
  "memory",
  "tasks",
  "life_tracker",
  "research",
  "files_index",
  "comms_snapshot",
  "trust",
  "approvals",
  "handoff",
  "transcripts",
  "notify",
  "schedule",
  "watchers"
]);
var WATCHER_SOURCE_KINDS2 = [
  "calendar",
  "email",
  "web",
  "github",
  "tasks",
  "custom"
];
var WATCHER_PLATFORMS = ["antigravity", "claude", "codex"];
var WATCHER_ACTION_MODES2 = ["notify_only", "auto_act"];
var WATCHER_ACTIVE_HOURS_ALLOWED_KEYS = /* @__PURE__ */ new Set(["start", "end"]);
var WATCHER_AUTO_ACTION_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "category",
  "instruction",
  "target_scope",
  "allowed_tools",
  "max_actions_per_hour",
  "notify_on_action"
]);
var WATCHER_UPSERT_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "id",
  "title",
  "enabled",
  "source_kind",
  "condition",
  "trigger_mode",
  "interval_minutes",
  "active_hours",
  "urgency",
  "action_mode",
  "suggested_action",
  "auto_action",
  "confirmed_auto_act",
  "seed_seen_keys"
]);
var WATCHER_SET_MODE_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "id",
  "action_mode",
  "auto_action",
  "confirmed_auto_act"
]);
var WATCHER_RECORD_CHECK_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "id",
  "status",
  "new_seen_keys",
  "deferred_alerts",
  "notified_count",
  "executed_actions",
  "error",
  "checked_at",
  "force_touch_checked_at"
]);
var WATCHER_DEFERRED_ALERT_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "item_key",
  "title",
  "summary",
  "suggested_action",
  "urgency",
  "detected_at"
]);
var WATCHER_EXECUTED_ACTION_ALLOWED_KEYS = /* @__PURE__ */ new Set([
  "status",
  "target",
  "preview",
  "item_key",
  "executed_at",
  "note"
]);
var OPTIONAL_BOOLEAN_FLAGS = /* @__PURE__ */ new Set([
  "sidecar-enabled",
  "fallback-used"
]);
function redactSecrets2(message) {
  return redactUrlAndSecrets(message);
}
function parseArgs(argv) {
  const positionals = [];
  const flags = /* @__PURE__ */ new Map();
  const setFlag = (key, value) => {
    const existing = flags.get(key);
    if (existing === void 0) {
      flags.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(String(value));
    } else if (typeof existing === "string" && typeof value === "string") {
      flags.set(key, [existing, value]);
    } else {
      flags.set(key, value);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    const rawFlag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    if (FORBIDDEN_SECRET_FLAGS.has(rawFlag.toLowerCase())) {
      throw new Error(
        `Secrets and passphrases must not be passed as CLI arguments (${rawFlag}). Use env/keychain/unlock-agent or out-of-band prompts.`
      );
    }
    if (rawFlag === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!rawFlag.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = rawFlag.slice(2);
    if (eqIdx !== -1) {
      setFlag(key, token.slice(eqIdx + 1));
      continue;
    }
    if (BOOLEAN_FLAGS.has(key)) {
      setFlag(key, true);
      continue;
    }
    if (OPTIONAL_BOOLEAN_FLAGS.has(key)) {
      const next2 = argv[i + 1];
      if (next2 === "true" || next2 === "false") {
        setFlag(key, next2);
        i += 1;
      } else {
        setFlag(key, true);
      }
      continue;
    }
    const next = argv[i + 1];
    if (next !== void 0 && !next.startsWith("--")) {
      setFlag(key, next);
      i += 1;
    } else {
      setFlag(key, true);
    }
  }
  return { positionals, flags };
}
function getStringFlag(parsed, name) {
  const val = parsed.flags.get(name);
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[val.length - 1];
  return void 0;
}
function getStringArrayFlag(parsed, name) {
  const val = parsed.flags.get(name);
  if (val === void 0) return void 0;
  if (typeof val === "string") {
    return val.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(val)) {
    return val.flatMap((item) => item.split(",")).map((s) => s.trim()).filter(Boolean);
  }
  return void 0;
}
function getBoolFlag(parsed, name) {
  const val = parsed.flags.get(name);
  if (val === true || val === "true" || val === "1") return true;
  return false;
}
function getOptionalBoolFlag(parsed, name) {
  if (!parsed.flags.has(name)) return void 0;
  const val = parsed.flags.get(name);
  if (val === true || val === "true" || val === "1") return true;
  if (val === false || val === "false" || val === "0") return false;
  throw new Error(
    `Invalid boolean value for --${name}: "${String(val)}". Expected true or false.`
  );
}
function getNumberFlag(parsed, name) {
  const raw = getStringFlag(parsed, name);
  if (raw === void 0) return void 0;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return num;
}
function parseJsonFlag(parsed) {
  const raw = getStringFlag(parsed, "data") ?? getStringFlag(parsed, "input") ?? getStringFlag(parsed, "json-input");
  if (!raw) return {};
  let parsedJson;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON payload: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    throw new Error("Expected JSON object for --data/--input");
  }
  return parsedJson;
}
function assertCategory(raw) {
  if (!TRUST_CATEGORIES.includes(raw)) {
    throw new Error(`Invalid trust category "${raw}". Expected one of: ${TRUST_CATEGORIES.join(", ")}`);
  }
  return raw;
}
function assertTrustMode2(raw) {
  if (!TRUST_MODES.includes(raw)) {
    throw new Error(`Invalid trust mode "${raw}". Expected one of: ${TRUST_MODES.join(", ")}`);
  }
  return raw;
}
function assertWatcherSourceKind(raw) {
  if (!WATCHER_SOURCE_KINDS2.includes(raw)) {
    throw new Error(
      `Invalid watcher source kind "${raw}". Expected one of: ${WATCHER_SOURCE_KINDS2.join(", ")}`
    );
  }
  return raw;
}
function assertWatcherPlatform(raw) {
  if (!WATCHER_PLATFORMS.includes(raw)) {
    throw new Error(
      `Invalid platform "${raw}". Expected one of: ${WATCHER_PLATFORMS.join(", ")}`
    );
  }
  return raw;
}
function assertWatcherActionMode(raw) {
  if (!WATCHER_ACTION_MODES2.includes(raw)) {
    throw new Error(
      `Invalid watcher action mode "${raw}". Expected one of: ${WATCHER_ACTION_MODES2.join(", ")}`
    );
  }
  return raw;
}
function isPlainObject8(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertAllowedKeys2(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected property "${key}" in ${label}`);
    }
  }
}
function optionalJsonString(obj, field, label) {
  const value = obj[field];
  if (value === void 0) return void 0;
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}.${field}: expected string`);
  }
  return value;
}
function optionalJsonBoolean(obj, field, label) {
  const value = obj[field];
  if (value === void 0) return void 0;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid ${label}.${field}: expected boolean`);
  }
  return value;
}
function optionalJsonNumber(obj, field, label) {
  const value = obj[field];
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${label}.${field}: expected finite number`);
  }
  return value;
}
function optionalJsonStringArray(obj, field, label) {
  const value = obj[field];
  if (value === void 0) return void 0;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid ${label}.${field}: expected array of strings`);
  }
  return value;
}
function parseWatcherActiveHours(raw, label) {
  if (!isPlainObject8(raw)) {
    throw new Error(`Invalid ${label}: expected object`);
  }
  assertAllowedKeys2(raw, WATCHER_ACTIVE_HOURS_ALLOWED_KEYS, label);
  const start = optionalJsonString(raw, "start", label);
  const end = optionalJsonString(raw, "end", label);
  return { start, end };
}
function parseWatcherAutoAction(raw, label) {
  if (!isPlainObject8(raw)) {
    throw new Error(`Invalid ${label}: expected object`);
  }
  assertAllowedKeys2(raw, WATCHER_AUTO_ACTION_ALLOWED_KEYS, label);
  if (Object.hasOwn(raw, "category") && raw.category !== void 0) {
    if (raw.category === "payments") {
      throw new Error('auto_act is permanently forbidden for category "payments"');
    }
    if (typeof raw.category !== "string") {
      throw new Error(`Invalid ${label}.category: expected string`);
    }
  }
  const category = optionalJsonString(raw, "category", label);
  const instruction = optionalJsonString(raw, "instruction", label);
  const target_scope = optionalJsonString(raw, "target_scope", label);
  const allowed_tools = optionalJsonStringArray(raw, "allowed_tools", label);
  const max_actions_per_hour = optionalJsonNumber(raw, "max_actions_per_hour", label);
  const notify_on_action = optionalJsonBoolean(raw, "notify_on_action", label);
  return {
    ...category !== void 0 ? { category } : {},
    ...instruction !== void 0 ? { instruction } : {},
    ...target_scope !== void 0 ? { target_scope } : {},
    ...allowed_tools !== void 0 ? { allowed_tools } : {},
    ...max_actions_per_hour !== void 0 ? { max_actions_per_hour } : {},
    ...notify_on_action !== void 0 ? { notify_on_action } : {}
  };
}
function parseWatcherUpsertPayload(d) {
  const label = "watchers.upsert";
  assertAllowedKeys2(d, WATCHER_UPSERT_ALLOWED_KEYS, label);
  if (d.confirmed_auto_act !== void 0 && d.confirmed_auto_act !== false) {
    throw new Error(
      "confirmed_auto_act is not accepted by `perry watchers upsert`; use interactive MCP chat or `perry watchers set-mode <id> auto_act --interactive`."
    );
  }
  const id = optionalJsonString(d, "id", label);
  const title = optionalJsonString(d, "title", label);
  const enabled = optionalJsonBoolean(d, "enabled", label);
  const source_kind = optionalJsonString(d, "source_kind", label);
  const condition = optionalJsonString(d, "condition", label);
  const trigger_mode = optionalJsonString(d, "trigger_mode", label);
  const interval_minutes = optionalJsonNumber(d, "interval_minutes", label);
  const active_hours = d.active_hours !== void 0 ? parseWatcherActiveHours(d.active_hours, `${label}.active_hours`) : void 0;
  const urgency = optionalJsonString(d, "urgency", label);
  const action_mode = optionalJsonString(d, "action_mode", label);
  const suggested_action = optionalJsonString(d, "suggested_action", label);
  const auto_action = d.auto_action !== void 0 ? parseWatcherAutoAction(d.auto_action, `${label}.auto_action`) : void 0;
  const seed_seen_keys = optionalJsonStringArray(d, "seed_seen_keys", label);
  return {
    ...id !== void 0 ? { id } : {},
    title,
    ...enabled !== void 0 ? { enabled } : {},
    source_kind,
    condition,
    ...trigger_mode !== void 0 ? { trigger_mode } : {},
    ...interval_minutes !== void 0 ? { interval_minutes } : {},
    ...active_hours !== void 0 ? { active_hours } : {},
    ...urgency !== void 0 ? { urgency } : {},
    ...action_mode !== void 0 ? { action_mode } : {},
    ...suggested_action !== void 0 ? { suggested_action } : {},
    ...auto_action !== void 0 ? { auto_action } : {},
    confirmed_auto_act: false,
    ...seed_seen_keys !== void 0 ? { seed_seen_keys } : {}
  };
}
function parseWatcherRecordCheckPayload(d) {
  const label = "watchers.record_check";
  assertAllowedKeys2(d, WATCHER_RECORD_CHECK_ALLOWED_KEYS, label);
  const id = optionalJsonString(d, "id", label);
  const status = optionalJsonString(d, "status", label);
  const new_seen_keys = optionalJsonStringArray(d, "new_seen_keys", label);
  let deferred_alerts;
  if (d.deferred_alerts !== void 0) {
    if (!Array.isArray(d.deferred_alerts)) {
      throw new Error(`Invalid ${label}.deferred_alerts: expected array`);
    }
    deferred_alerts = d.deferred_alerts.map((item, idx) => {
      const itemLabel = `${label}.deferred_alerts[${idx}]`;
      if (!isPlainObject8(item)) {
        throw new Error(`Invalid ${itemLabel}: expected object`);
      }
      assertAllowedKeys2(item, WATCHER_DEFERRED_ALERT_ALLOWED_KEYS, itemLabel);
      const item_key = optionalJsonString(item, "item_key", itemLabel);
      const title = optionalJsonString(item, "title", itemLabel);
      const summary = optionalJsonString(item, "summary", itemLabel);
      const suggested_action = optionalJsonString(item, "suggested_action", itemLabel);
      const urgency = optionalJsonString(item, "urgency", itemLabel);
      const detected_at = optionalJsonString(item, "detected_at", itemLabel);
      return {
        item_key,
        title,
        summary,
        ...suggested_action !== void 0 ? { suggested_action } : {},
        ...urgency !== void 0 ? { urgency } : {},
        ...detected_at !== void 0 ? { detected_at } : {}
      };
    });
  }
  const notified_count = optionalJsonNumber(d, "notified_count", label);
  let executed_actions;
  if (d.executed_actions !== void 0) {
    if (!Array.isArray(d.executed_actions)) {
      throw new Error(`Invalid ${label}.executed_actions: expected array`);
    }
    executed_actions = d.executed_actions.map((item, idx) => {
      const itemLabel = `${label}.executed_actions[${idx}]`;
      if (!isPlainObject8(item)) {
        throw new Error(`Invalid ${itemLabel}: expected object`);
      }
      assertAllowedKeys2(item, WATCHER_EXECUTED_ACTION_ALLOWED_KEYS, itemLabel);
      const execStatus = optionalJsonString(item, "status", itemLabel);
      const target = optionalJsonString(item, "target", itemLabel);
      const preview = optionalJsonString(item, "preview", itemLabel);
      const item_key = optionalJsonString(item, "item_key", itemLabel);
      const executed_at = optionalJsonString(item, "executed_at", itemLabel);
      const note = optionalJsonString(item, "note", itemLabel);
      return {
        status: execStatus,
        target,
        preview,
        ...item_key !== void 0 ? { item_key } : {},
        ...executed_at !== void 0 ? { executed_at } : {},
        ...note !== void 0 ? { note } : {}
      };
    });
  }
  const error = optionalJsonString(d, "error", label);
  const checked_at = optionalJsonString(d, "checked_at", label);
  const force_touch_checked_at = optionalJsonBoolean(
    d,
    "force_touch_checked_at",
    label
  );
  return {
    id,
    status,
    ...new_seen_keys !== void 0 ? { new_seen_keys } : {},
    ...deferred_alerts !== void 0 ? { deferred_alerts } : {},
    ...notified_count !== void 0 ? { notified_count } : {},
    ...executed_actions !== void 0 ? { executed_actions } : {},
    ...error !== void 0 ? { error } : {},
    ...checked_at !== void 0 ? { checked_at } : {},
    ...force_touch_checked_at !== void 0 ? { force_touch_checked_at } : {}
  };
}
function normalizeAction(raw) {
  return (raw ?? "").trim().toLowerCase().replaceAll("-", "_");
}
async function readAllStdin(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function confirmOnTty(promptText, expectedPhrase, stdin, stderr) {
  const rl = createInterface2({ input: stdin, output: stderr });
  try {
    const answer = await rl.question(promptText);
    return answer.trim() === expectedPhrase;
  } finally {
    rl.close();
  }
}
function shouldAutoCommit(env) {
  return env.PERRY_AUTO_COMMIT !== "0" && env.PERRY_AUTO_COMMIT !== "false";
}
async function tryAutoCommit(workspaceDir, env, stderr, enabled = shouldAutoCommit(env)) {
  if (!enabled) return false;
  if (!await isGitWorkTree(workspaceDir)) return false;
  try {
    const result = await commitVaultChanges(workspaceDir);
    return result.committed;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const firstLine = redactSecrets2(raw).replace(/\s+/g, " ").trim();
    stderr.write(
      `Warning: perry auto-commit failed (vault write succeeded): ${firstLine}
`
    );
    return false;
  }
}
async function createWorkspaceEngine(opts) {
  const env = opts?.env ?? process.env;
  const workspaceDir = path18.resolve(
    opts?.workspaceDir ?? env.PERRY_AGENT_HOME ?? process.cwd()
  );
  const { key, source } = await resolveMasterKey({
    env,
    socketPath: opts?.socketPath,
    keychain: opts?.keychain
  });
  const store = new VaultStore(path18.join(workspaceDir, "vault"), key);
  key.fill(0);
  const trust = new TrustManager(store);
  const autoCommit = opts?.autoCommit ?? (shouldAutoCommit(env) ? "auto" : false);
  const engine = new PerryEngine(store, trust, {
    workspaceDir,
    autoCommit,
    repoDir: autoCommit !== false ? workspaceDir : void 0,
    onWarning: opts?.onWarning,
    // Defense-in-depth: agent-accessible engine sync MUST NEVER purge source transcripts.
    syncTranscripts: (syncOpts) => syncHostTranscripts(store, {
      roots: opts?.transcriptRoots,
      scope: syncOpts?.scope,
      approvedPersonalDirs: syncOpts?.approvedPersonalDirs,
      sinceMs: syncOpts?.sinceMs,
      purgeSource: false,
      confirmedPurge: false
    }),
    sendNotification: async (input) => {
      const now = input.now ?? /* @__PURE__ */ new Date();
      const nowMs = now.getTime();
      const [runs, watcherStates] = await Promise.all([
        store.list("ritual_run"),
        store.list("watcher_state")
      ]);
      const recentSentTimestampsMs = [
        ...extractRecentSentTimestampsMs(runs, nowMs),
        ...extractRecentWatcherNotificationTimestampsMs(watcherStates, nowMs)
      ];
      return sendOsNotification(input.title, input.body, {
        schedule: input.schedule,
        now,
        recentSentTimestampsMs
      });
    }
  });
  return { engine, store, trust, keySource: source, workspaceDir };
}
var HELP_TEXT = `Usage: perry <command> [subcommand] [options]

Domain commands (--json supported):
  briefing | session-briefing      Show compact session briefing
  profile [get|patch]              Read or merge-patch profile
  onboarding [status|record-turn|pause|complete]
  memory [search|upsert|forget]
  tasks [list|upsert|complete|snooze]
  life-tracker [summary|log|upsert-goal|weekly-review]
  research [list|upsert|archive]
  files-index [search|register|remove]
  comms-snapshot [get|save]
  trust [list-policies|check|tighten|set --interactive]
  approvals [list-pending|request|record-outcome|audit-log]
  handoff [latest|save]
  transcripts [sync|search|get-digest|archive]
  notify --title <t> --body <b>
  schedule [get|update|record-run|list-runs|apply]
  watchers [list|get|upsert|set-mode|pause|resume|delete|due|can-auto-act|record-check|ack-deferred|flush-deferred|render-setup|gate]

Runtime & admin commands:
  mcp [--read-only|--watcher-mode] Start stdio JSON-RPC 2.0 MCP server
  init                             Initialize workspace and platform adapters
  sync                             Commit & sync encrypted vault/ with git
  vault compact                    Compact vault event histories
  export <out.perry>               Export encrypted PERRY1 archive (OOB prompt)
  import <in.perry> [--merge]      Import encrypted PERRY1 archive (OOB prompt)
  unlock [--ttl-hours <n>]         Run RAM-only unlock agent socket
  doctor [--json]                  Check vault, key source, platforms, schedules
  run-ritual <ritual>              Execute a proactive ritual with dedup
  hook <pre-tool-use|post-tool-use> [--platform claude|antigravity]
  upgrade                          Refresh vendored bundle, rules, and skills
  self-update [--source <url|dir>] [--ref <ref>] [--dry-run] [--skip-workflows] [--json]  (alias: update)
  uninstall                        Remove platform adapters (keeps vault/)
`;
function formatHuman(command, result) {
  if (command === "briefing" && result && typeof result === "object") {
    const b = result;
    const header = `${b.assistant_name ?? "Perry"} briefing`;
    const bullets = Array.isArray(b.bullets) ? b.bullets : [];
    return bullets.length > 0 ? `${header}
${bullets.map((line) => `- ${line}`).join("\n")}
` : `${header}
- No urgent items.
`;
  }
  if (command === "doctor" && result && typeof result === "object") {
    const d = result;
    const detected = ["antigravity", "claude", "codex"].filter((p) => d.platforms[p]).join(", ");
    return [
      `Status: ${d.ok ? "OK" : "NOT READY"}`,
      `Workspace: ${d.workspaceDir}`,
      `Vault: initialized=${d.vault.initialized}, manifest=${d.vault.manifestValid}, keyMatch=${String(d.vault.keyMatch)}`,
      `Key source: ${d.key.status} (available=${d.key.available})`,
      `Platforms: ${detected || "none"}`,
      `Schedules: configured=${d.schedules.configured} (${d.schedules.artifacts.length} OS artifacts, ${d.schedules.sidecars.length} sidecars)`,
      ""
    ].join("\n");
  }
  if (command === "self_update" && result && typeof result === "object") {
    const r = result;
    const prefix = r.dryRun ? "[dry-run] " : "";
    const versionRange = `${r.fromVersion ?? "unknown"} -> ${r.toVersion}`;
    const lines = [
      r.changed ? `${prefix}${r.dryRun ? "Would update" : "Updated"} workspace (${versionRange}): ${r.updated.length} updated, ${r.removed.length} removed` : `${prefix}Already up to date (${versionRange})`
    ];
    if (r.skippedWorkflows.length > 0) {
      lines.push(`Skipped workflows: ${r.skippedWorkflows.join(", ")}`);
    }
    return `${redactSecrets2(lines.join("\n"))}
`;
  }
  return `${JSON.stringify(result, null, 2)}
`;
}
async function isVaultInitialized(workspaceDir) {
  const vaultDir = path18.join(workspaceDir, "vault");
  const [hasManifest, hasKeycheck] = await Promise.all([
    pathExists(path18.join(vaultDir, "manifest.json")),
    pathExists(path18.join(vaultDir, "keycheck.enc"))
  ]);
  return hasManifest && hasKeycheck;
}
function emitPreToolUseDecision(stdout, platform, decision) {
  if (platform === "claude") {
    stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision.decision,
          ...decision.reason ? { permissionDecisionReason: decision.reason } : {}
        }
      })}
`
    );
  } else {
    stdout.write(`${JSON.stringify(decision)}
`);
  }
}
function emitPostToolUseResult(stdout, platform, result) {
  stdout.write(platform === "antigravity" ? "{}\n" : `${JSON.stringify(result)}
`);
}
async function runCli(argv, runtime) {
  const env = runtime?.env ?? process.env;
  const stdin = runtime?.stdin ?? process.stdin;
  const stdout = runtime?.stdout ?? process.stdout;
  const stderr = runtime?.stderr ?? process.stderr;
  const isTTY = runtime?.isTTY ?? Boolean(process.stdin.isTTY);
  const stderrIsTTY = runtime?.stderrIsTTY ?? (runtime?.stderr ? false : Boolean(process.stderr.isTTY));
  const homeDir = runtime?.homeDir;
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`${redactSecrets2(err instanceof Error ? err.message : String(err))}
`);
    return 1;
  }
  const wantJson = getBoolFlag(parsed, "json");
  const cmd = parsed.positionals[0]?.toLowerCase() ?? "";
  const canonicalCmd = normalizeAction(cmd);
  const workspaceDir = path18.resolve(
    getStringFlag(parsed, "workspace") ?? getStringFlag(parsed, "home") ?? env.PERRY_AGENT_HOME ?? runtime?.cwd ?? process.cwd()
  );
  const emit = (label, result) => {
    if (wantJson) {
      const serialized = JSON.stringify(result, null, 2);
      stdout.write(
        `${label === "self_update" ? redactSecrets2(serialized) : serialized}
`
      );
    } else {
      stdout.write(formatHuman(label, result));
    }
  };
  if (!cmd || getBoolFlag(parsed, "help")) {
    stdout.write(HELP_TEXT);
    return 0;
  }
  try {
    if (canonicalCmd === "doctor") {
      const report = await runDoctor({
        homeDir,
        workspaceDir,
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain
      });
      emit("doctor", report);
      return 0;
    }
    if (canonicalCmd === "init") {
      const platformsRaw = getStringArrayFlag(parsed, "platforms");
      const validPlatforms = /* @__PURE__ */ new Set(["antigravity", "claude", "codex"]);
      if (platformsRaw) {
        for (const p of platformsRaw) {
          if (!validPlatforms.has(p)) {
            throw new Error(`Invalid platform "${p}". Expected: antigravity, claude, codex.`);
          }
        }
      }
      const platforms = platformsRaw;
      const shouldInitVault = getBoolFlag(parsed, "init-vault");
      const dryRun = getBoolFlag(parsed, "dry-run");
      const keychain = runtime?.keychain ?? createPlatformKeychain(process.platform, env);
      let keyBuf;
      let generatedKey;
      let keychainAvailable = false;
      let storedInKeychain = false;
      if (shouldInitVault && !dryRun) {
        try {
          const existing = await resolveMasterKey({
            env,
            socketPath: runtime?.socketPath,
            keychain: runtime?.keychain
          });
          keyBuf = existing.key;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.startsWith("No perry-agent master key found.")) {
            throw err;
          }
          generatedKey = generateMasterKey();
          keyBuf = parseMasterKey(generatedKey);
          keychainAvailable = await keychain.isAvailable();
          if (!keychainAvailable && (!isTTY || !stderrIsTTY || wantJson)) {
            keyBuf.fill(0);
            keyBuf = void 0;
            throw new Error(
              "Refusing to initialize vault with a newly generated key because OS keychain is unavailable and the key cannot be safely displayed in non-TTY stderr or --json mode. Configure PERRY_VAULT_KEY or OS keychain and retry."
            );
          }
        }
      }
      try {
        const res = await runInit({
          homeDir,
          workspaceDir,
          assetsDir: getStringFlag(parsed, "assets-dir"),
          perryBin: getStringFlag(parsed, "perry-bin"),
          platforms,
          dryRun,
          initVault: shouldInitVault && !generatedKey,
          key: generatedKey ? void 0 : keyBuf
        });
        if (generatedKey && keyBuf && !dryRun) {
          if (keychainAvailable) {
            try {
              await keychain.set(generatedKey);
              storedInKeychain = true;
            } catch {
              storedInKeychain = false;
            }
          }
          if (!storedInKeychain && (!isTTY || !stderrIsTTY || wantJson)) {
            throw new Error(
              "Refusing to initialize vault with a newly generated key because storing in OS keychain failed and the key cannot be safely displayed in non-TTY stderr or --json mode."
            );
          }
          try {
            await runInit({
              homeDir,
              workspaceDir,
              platforms: [],
              dryRun: false,
              initVault: true,
              key: keyBuf
            });
          } catch (err) {
            if (storedInKeychain) {
              await keychain.delete().catch(() => {
              });
            }
            throw err;
          }
          res.vaultInitialized = true;
          if (storedInKeychain) {
            stderr.write(
              "Generated a new master key and stored it in OS keychain.\n"
            );
          } else {
            stderr.write(
              `Generated a new master key. Save it securely in your password manager/keychain.
Store this key in OS keychain or PERRY_VAULT_KEY: ${generatedKey}
`
            );
          }
        }
        emit("init", res);
        return 0;
      } finally {
        keyBuf?.fill(0);
      }
    }
    if (canonicalCmd === "upgrade") {
      const res = await runUpgrade({
        homeDir,
        workspaceDir,
        assetsDir: getStringFlag(parsed, "assets-dir"),
        bundleSourcePath: getStringFlag(parsed, "bundle"),
        perryBin: getStringFlag(parsed, "perry-bin"),
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain,
        dryRun: getBoolFlag(parsed, "dry-run")
      });
      emit("upgrade", res);
      return 0;
    }
    if (canonicalCmd === "self_update" || canonicalCmd === "update") {
      const readOptionalNonEmptyFlag = (name) => {
        if (!parsed.flags.has(name)) return void 0;
        const raw = parsed.flags.get(name);
        if (typeof raw !== "string" || raw.trim().length === 0) {
          throw new Error(`Invalid --${name} value: expected a non-empty string.`);
        }
        return raw;
      };
      readOptionalNonEmptyFlag("workspace");
      readOptionalNonEmptyFlag("home");
      const source = readOptionalNonEmptyFlag("source") ?? DEFAULT_SELF_UPDATE_SOURCE;
      const ref = readOptionalNonEmptyFlag("ref") ?? DEFAULT_SELF_UPDATE_REF;
      for (const flag of parsed.flags.keys()) {
        if (!SELF_UPDATE_ALLOWED_FLAGS.has(flag)) {
          throw new Error(`Unknown flag "--${flag}" for self-update.`);
        }
      }
      if (parsed.positionals.length > 1) {
        throw new Error(
          `Unexpected positional argument "${parsed.positionals[1]}" for self-update.`
        );
      }
      const res = await runSelfUpdate({
        workspaceDir,
        source,
        ref,
        dryRun: getBoolFlag(parsed, "dry-run"),
        skipWorkflows: getBoolFlag(parsed, "skip-workflows")
      });
      emit("self_update", res);
      return 0;
    }
    if (canonicalCmd === "uninstall") {
      const deleteVault = getBoolFlag(parsed, "delete-vault");
      let confirmedDeleteVault = false;
      if (deleteVault) {
        if (!isTTY) {
          throw new Error(
            "Refusing --delete-vault in non-interactive mode. Run from an interactive TTY."
          );
        }
        confirmedDeleteVault = await confirmOnTty(
          `Type "DELETE VAULT" to permanently delete ${path18.join(workspaceDir, "vault")}: `,
          "DELETE VAULT",
          stdin,
          stderr
        );
        if (!confirmedDeleteVault) {
          throw new Error("Vault deletion aborted: confirmation phrase did not match.");
        }
      }
      const res = await runUninstall({
        homeDir,
        workspaceDir,
        deleteVault,
        confirmedDeleteVault,
        dryRun: getBoolFlag(parsed, "dry-run")
      });
      emit("uninstall", res);
      return 0;
    }
    if (canonicalCmd === "sync") {
      const res = await syncWorkspaceRepo(workspaceDir, {
        pull: !getBoolFlag(parsed, "no-pull"),
        push: !getBoolFlag(parsed, "no-push")
      });
      emit("sync", res);
      return 0;
    }
    if (canonicalCmd === "hook") {
      const sub = normalizeAction(parsed.positionals[1]);
      const platform = (getStringFlag(parsed, "platform") ?? "claude").toLowerCase();
      if (sub === "pre_tool_use" || sub === "pre") {
        let payload;
        try {
          const rawStdin = await readAllStdin(stdin);
          const parsedPayload = rawStdin.trim().length > 0 ? JSON.parse(rawStdin) : {};
          if (parsedPayload === null || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
            emitPreToolUseDecision(stdout, platform, {
              decision: "ask",
              reason: "Invalid hook payload JSON (expected object); requiring confirmation."
            });
            return 0;
          }
          payload = parsedPayload;
        } catch {
          emitPreToolUseDecision(stdout, platform, {
            decision: "ask",
            reason: "Malformed hook payload JSON; requiring confirmation."
          });
          return 0;
        }
        const vaultExists = await isVaultInitialized(workspaceDir);
        let decision;
        if (!vaultExists) {
          const defaultChecker = {
            check: async (cat) => ({
              mode: DEFAULT_TRUST_POLICIES[cat],
              allowed: DEFAULT_TRUST_POLICIES[cat] === "auto"
            })
          };
          decision = await evaluateGuardHook(payload, defaultChecker, {
            allowWatcherGrants: false
          });
        } else {
          try {
            const ctx2 = await createWorkspaceEngine({
              workspaceDir,
              env,
              socketPath: runtime?.socketPath,
              keychain: runtime?.keychain,
              transcriptRoots: runtime?.transcriptRoots
            });
            decision = await evaluateGuardHook(payload, ctx2.trust);
          } catch {
            const lockedChecker = {
              check: async (cat) => {
                const mode = DEFAULT_TRUST_POLICIES[cat] === "deny" ? "deny" : "ask";
                return { mode, allowed: false };
              }
            };
            decision = await evaluateGuardHook(payload, lockedChecker, {
              allowWatcherGrants: false
            });
          }
        }
        emitPreToolUseDecision(stdout, platform, decision);
        return 0;
      }
      if (sub === "post_tool_use" || sub === "post") {
        let payload;
        try {
          const rawStdin = await readAllStdin(stdin);
          const parsedPayload = rawStdin.trim().length > 0 ? JSON.parse(rawStdin) : {};
          if (parsedPayload === null || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
            emitPostToolUseResult(stdout, platform, { recorded: false });
            return 0;
          }
          payload = parsedPayload;
        } catch {
          emitPostToolUseResult(stdout, platform, { recorded: false });
          return 0;
        }
        if (!await isVaultInitialized(workspaceDir)) {
          emitPostToolUseResult(stdout, platform, { recorded: false });
          return 0;
        }
        try {
          const ctx2 = await createWorkspaceEngine({
            workspaceDir,
            env,
            socketPath: runtime?.socketPath,
            keychain: runtime?.keychain,
            transcriptRoots: runtime?.transcriptRoots,
            onWarning: (msg) => {
              stderr.write(`${msg}
`);
            }
          });
          const res = await handlePostToolUseHook(payload, ctx2.trust);
          if (res.recorded) {
            await tryAutoCommit(workspaceDir, env, stderr, shouldAutoCommit(env));
          }
          emitPostToolUseResult(stdout, platform, res);
        } catch (err) {
          if (platform !== "antigravity") throw err;
          stderr.write(`${redactSecrets2(err instanceof Error ? err.message : String(err))}
`);
          emitPostToolUseResult(stdout, platform, { recorded: false });
        }
        return 0;
      }
      throw new Error(`Unknown hook subcommand "${parsed.positionals[1] ?? ""}". Expected pre-tool-use or post-tool-use.`);
    }
    if (canonicalCmd === "unlock") {
      const ttlHours = getNumberFlag(parsed, "ttl-hours") ?? 8;
      let masterKey;
      try {
        const resolved = await resolveMasterKey({
          env,
          socketPath: runtime?.socketPath,
          keychain: runtime?.keychain
        });
        masterKey = `perry_v1_${resolved.key.toString("base64url")}`;
        resolved.key.fill(0);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.startsWith("No perry-agent master key found.")) {
          throw err;
        }
        masterKey = await promptSecretOutOfBand({
          title: "Unlock Perry Vault",
          label: "Master key (perry_v1_...)"
        });
      }
      const keycheckPath = path18.join(workspaceDir, "vault", "keycheck.enc");
      const keyBuf = parseMasterKey(masterKey);
      try {
        let blob = null;
        try {
          blob = await readFile4(keycheckPath);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        if (blob && !verifyKeyCheck(keyBuf, blob)) {
          throw new Error("Master key does not match vault/keycheck.enc.");
        }
      } finally {
        keyBuf.fill(0);
      }
      let resolveDone;
      const donePromise = new Promise((resolve) => {
        resolveDone = resolve;
      });
      const handle = await startUnlockAgent(masterKey, {
        socketPath: runtime?.socketPath,
        ttlMs: ttlHours * 60 * 60 * 1e3,
        onClose: () => resolveDone()
      });
      stderr.write(`Perry unlock agent listening on ${handle.socketPath}
`);
      const onSignal = () => {
        void handle.close().finally(resolveDone);
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        await donePromise;
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      return 0;
    }
    if (canonicalCmd === "export") {
      const outPath = parsed.positionals[1] ?? getStringFlag(parsed, "out");
      if (!outPath) throw new Error("Usage: perry export <out.perry>");
      const { key } = await resolveMasterKey({
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain
      });
      try {
        const passphrase = await promptSecretOutOfBand({
          title: "Export Perry Vault",
          label: "Archive passphrase",
          confirm: true
        });
        const res = await exportEncryptedArchive(
          path18.join(workspaceDir, "vault"),
          key,
          passphrase,
          outPath
        );
        emit("export", res);
        return 0;
      } finally {
        key.fill(0);
      }
    }
    if (canonicalCmd === "import") {
      const inPath = parsed.positionals[1] ?? getStringFlag(parsed, "in");
      if (!inPath) throw new Error("Usage: perry import <in.perry> [--merge|--mode restore|merge]");
      const mergeFlag = getBoolFlag(parsed, "merge");
      const modeFlag = getStringFlag(parsed, "mode");
      if (modeFlag !== void 0 && modeFlag !== "restore" && modeFlag !== "merge") {
        throw new Error(`Invalid import mode "${modeFlag}". Expected restore or merge.`);
      }
      if (mergeFlag && modeFlag === "restore") {
        throw new Error("Conflicting flags: cannot combine --merge with --mode restore.");
      }
      const modeRaw = mergeFlag ? "merge" : modeFlag ?? "restore";
      const { key } = await resolveMasterKey({
        env,
        socketPath: runtime?.socketPath,
        keychain: runtime?.keychain
      });
      try {
        const passphrase = await promptSecretOutOfBand({
          title: "Import Perry Vault",
          label: "Archive passphrase"
        });
        const res = await importEncryptedArchive(
          inPath,
          passphrase,
          path18.join(workspaceDir, "vault"),
          key,
          { mode: modeRaw }
        );
        emit("import", res);
        return 0;
      } finally {
        key.fill(0);
      }
    }
    if (!VAULT_COMMANDS.has(canonicalCmd)) {
      throw new Error(`Unknown command "${cmd}". Run \`perry --help\` for usage.`);
    }
    const ctx = await createWorkspaceEngine({
      workspaceDir,
      env,
      socketPath: runtime?.socketPath,
      keychain: runtime?.keychain,
      transcriptRoots: runtime?.transcriptRoots,
      onWarning: (msg) => {
        stderr.write(`${msg}
`);
      }
    });
    const { engine, store, trust } = ctx;
    if (canonicalCmd === "mcp") {
      const server = new StdioMcpServer(
        engine,
        {
          input: stdin,
          output: stdout,
          error: stderr
        },
        {
          readOnly: getBoolFlag(parsed, "read-only"),
          watcherMode: getBoolFlag(parsed, "watcher-mode")
        }
      );
      server.start();
      await server.waitForClose();
      return 0;
    }
    if (canonicalCmd === "vault") {
      const sub = normalizeAction(parsed.positionals[1]);
      if (sub === "compact") {
        const minRevs = getNumberFlag(parsed, "min-revisions") ?? 20;
        const res = await store.compact(minRevs);
        emit("vault", res);
        return 0;
      }
      throw new Error(`Unknown vault subcommand "${parsed.positionals[1] ?? ""}". Expected compact.`);
    }
    if (canonicalCmd === "run_ritual") {
      const ritual = parsed.positionals[1] ?? getStringFlag(parsed, "ritual");
      if (!ritual) throw new Error("Usage: perry run-ritual <morning|evening|weekly|reminders>");
      const engineRaw = getStringFlag(parsed, "engine") ?? "deterministic";
      if (engineRaw !== "claude" && engineRaw !== "codex" && engineRaw !== "deterministic") {
        throw new Error(`Invalid engine "${engineRaw}". Expected claude, codex, or deterministic.`);
      }
      const res = await runRitual(store, trust, ritual, {
        activeEngine: engineRaw,
        invokeHeadless: engineRaw !== "deterministic" ? createCliHeadlessInvoker({ workspaceDir }) : void 0
      });
      if (res.status === "sent" || res.status === "fallback_sent") {
        await tryAutoCommit(workspaceDir, env, stderr, shouldAutoCommit(env));
      }
      emit("run-ritual", res);
      return 0;
    }
    if (canonicalCmd === "briefing" || canonicalCmd === "session_briefing") {
      emit("briefing", await engine.sessionBriefing());
      return 0;
    }
    if (canonicalCmd === "profile") {
      const sub = normalizeAction(parsed.positionals[1] || "get");
      if (sub === "get") {
        emit("profile", await engine.profile.get());
        return 0;
      }
      if (sub === "patch") {
        const jsonData = parseJsonFlag(parsed);
        const patch = { ...jsonData };
        for (const [flag, field] of [
          ["assistant-name", "assistant_name"],
          ["user-name", "user_name"],
          ["language", "language"],
          ["timezone", "timezone"],
          ["tone", "tone"],
          ["daily-rhythm", "daily_rhythm"],
          ["notes", "notes"]
        ]) {
          const val = getStringFlag(parsed, flag);
          if (val !== void 0) patch[field] = val;
        }
        const roles = getStringArrayFlag(parsed, "roles");
        if (roles !== void 0) patch.roles = roles;
        emit("profile", await engine.profile.patch(patch));
        return 0;
      }
      throw new Error(`Unknown profile action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "onboarding") {
      const sub = normalizeAction(parsed.positionals[1] || "status");
      if (sub === "status") {
        emit("onboarding", await engine.onboarding.status());
        return 0;
      }
      if (sub === "record_turn") {
        const d = parseJsonFlag(parsed);
        emit(
          "onboarding",
          await engine.onboarding.record_turn({
            module: String(getStringFlag(parsed, "module") ?? d.module ?? ""),
            question: String(getStringFlag(parsed, "question") ?? d.question ?? ""),
            answer: String(getStringFlag(parsed, "answer") ?? d.answer ?? ""),
            open_branches: getStringArrayFlag(parsed, "open-branches") ?? d.open_branches,
            recorded_at: getStringFlag(parsed, "recorded-at") ?? d.recorded_at
          })
        );
        return 0;
      }
      if (sub === "pause") {
        const d = parseJsonFlag(parsed);
        emit(
          "onboarding",
          await engine.onboarding.pause({
            current_module: getStringFlag(parsed, "current-module") ?? d.current_module,
            open_branches: getStringArrayFlag(parsed, "open-branches") ?? d.open_branches,
            summary: getStringFlag(parsed, "summary") ?? d.summary
          })
        );
        return 0;
      }
      if (sub === "complete") {
        const d = parseJsonFlag(parsed);
        emit(
          "onboarding",
          await engine.onboarding.complete({
            summary: getStringFlag(parsed, "summary") ?? d.summary
          })
        );
        return 0;
      }
      throw new Error(`Unknown onboarding action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "memory") {
      const sub = normalizeAction(parsed.positionals[1] || "search");
      if (sub === "search") {
        const query = getStringFlag(parsed, "query") ?? parsed.positionals[2] ?? "";
        emit(
          "memory",
          await engine.memory.search(query, {
            limit: getNumberFlag(parsed, "limit"),
            sinceMs: getNumberFlag(parsed, "since-ms"),
            tag: getStringFlag(parsed, "tag")
          })
        );
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        emit(
          "memory",
          await engine.memory.upsert({
            id: getStringFlag(parsed, "id") ?? d.id,
            topic: String(getStringFlag(parsed, "topic") ?? d.topic ?? ""),
            content: String(getStringFlag(parsed, "content") ?? d.content ?? ""),
            tags: getStringArrayFlag(parsed, "tags") ?? d.tags,
            importance: getStringFlag(parsed, "importance") ?? d.importance,
            source: getStringFlag(parsed, "source") ?? d.source
          })
        );
        return 0;
      }
      if (sub === "forget") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("memory", await engine.memory.forget(id));
        return 0;
      }
      throw new Error(`Unknown memory action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "tasks") {
      const sub = normalizeAction(parsed.positionals[1] || "list");
      if (sub === "list") {
        emit(
          "tasks",
          await engine.tasks.list({
            status: getStringFlag(parsed, "status"),
            priority: getStringFlag(parsed, "priority"),
            project: getStringFlag(parsed, "project"),
            query: getStringFlag(parsed, "query"),
            includeCompleted: getBoolFlag(parsed, "include-completed"),
            limit: getNumberFlag(parsed, "limit")
          })
        );
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        emit(
          "tasks",
          await engine.tasks.upsert({
            id: getStringFlag(parsed, "id") ?? d.id,
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            status: getStringFlag(parsed, "status") ?? d.status,
            due_at: getStringFlag(parsed, "due-at") ?? d.due_at,
            snoozed_until: getStringFlag(parsed, "snoozed-until") ?? d.snoozed_until,
            priority: getStringFlag(parsed, "priority") ?? d.priority,
            project: getStringFlag(parsed, "project") ?? d.project,
            waiting_on: getStringFlag(parsed, "waiting-on") ?? d.waiting_on,
            notes: getStringFlag(parsed, "notes") ?? d.notes,
            completed_at: getStringFlag(parsed, "completed-at") ?? d.completed_at
          })
        );
        return 0;
      }
      if (sub === "complete") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit(
          "tasks",
          await engine.tasks.complete(id, getStringFlag(parsed, "completed-at"))
        );
        return 0;
      }
      if (sub === "snooze") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        const until = getStringFlag(parsed, "until") ?? getStringFlag(parsed, "snoozed-until") ?? parsed.positionals[3] ?? "";
        emit("tasks", await engine.tasks.snooze(id, until));
        return 0;
      }
      throw new Error(`Unknown tasks action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "life_tracker") {
      const sub = normalizeAction(parsed.positionals[1] || "summary");
      if (sub === "summary") {
        emit(
          "life-tracker",
          await engine.lifeTracker.summary({
            since: getStringFlag(parsed, "since"),
            until: getStringFlag(parsed, "until"),
            area: getStringFlag(parsed, "area")
          })
        );
        return 0;
      }
      if (sub === "log") {
        const d = parseJsonFlag(parsed);
        emit(
          "life-tracker",
          await engine.lifeTracker.log({
            id: getStringFlag(parsed, "id") ?? d.id,
            area: getStringFlag(parsed, "area") ?? d.area,
            date: getStringFlag(parsed, "date") ?? d.date,
            summary: String(getStringFlag(parsed, "summary") ?? d.summary ?? ""),
            value: getNumberFlag(parsed, "value") ?? d.value,
            unit: getStringFlag(parsed, "unit") ?? d.unit,
            goal_id: getStringFlag(parsed, "goal-id") ?? d.goal_id,
            habit_id: getStringFlag(parsed, "habit-id") ?? d.habit_id,
            tags: getStringArrayFlag(parsed, "tags") ?? d.tags
          })
        );
        return 0;
      }
      if (sub === "upsert_goal") {
        const d = parseJsonFlag(parsed);
        emit(
          "life-tracker",
          await engine.lifeTracker.upsert_goal({
            id: getStringFlag(parsed, "id") ?? d.id,
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            area: getStringFlag(parsed, "area") ?? d.area,
            status: getStringFlag(parsed, "status") ?? d.status,
            target_date: getStringFlag(parsed, "target-date") ?? d.target_date,
            progress: getNumberFlag(parsed, "progress") ?? d.progress,
            notes: getStringFlag(parsed, "notes") ?? d.notes
          })
        );
        return 0;
      }
      if (sub === "weekly_review") {
        emit(
          "life-tracker",
          await engine.lifeTracker.weekly_review({
            weekEnding: getStringFlag(parsed, "week-ending")
          })
        );
        return 0;
      }
      throw new Error(`Unknown life-tracker action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "research") {
      const sub = normalizeAction(parsed.positionals[1] || "list");
      if (sub === "list") {
        emit(
          "research",
          await engine.research.list({
            status: getStringFlag(parsed, "status"),
            query: getStringFlag(parsed, "query"),
            limit: getNumberFlag(parsed, "limit")
          })
        );
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        emit(
          "research",
          await engine.research.upsert({
            id: getStringFlag(parsed, "id") ?? d.id,
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            status: getStringFlag(parsed, "status") ?? d.status,
            query: getStringFlag(parsed, "query") ?? d.query,
            findings: getStringFlag(parsed, "findings") ?? d.findings,
            urls: getStringArrayFlag(parsed, "urls") ?? d.urls,
            tags: getStringArrayFlag(parsed, "tags") ?? d.tags
          })
        );
        return 0;
      }
      if (sub === "archive") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("research", await engine.research.archive(id));
        return 0;
      }
      throw new Error(`Unknown research action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "files_index") {
      const sub = normalizeAction(parsed.positionals[1] || "search");
      if (sub === "search") {
        const query = getStringFlag(parsed, "query") ?? parsed.positionals[2] ?? "";
        emit(
          "files-index",
          await engine.filesIndex.search(query, {
            tag: getStringFlag(parsed, "tag"),
            limit: getNumberFlag(parsed, "limit")
          })
        );
        return 0;
      }
      if (sub === "register") {
        const d = parseJsonFlag(parsed);
        emit(
          "files-index",
          await engine.filesIndex.register({
            id: getStringFlag(parsed, "id") ?? d.id,
            path: String(getStringFlag(parsed, "path") ?? d.path ?? ""),
            title: String(getStringFlag(parsed, "title") ?? d.title ?? ""),
            tags: getStringArrayFlag(parsed, "tags") ?? d.tags,
            digest: getStringFlag(parsed, "digest") ?? d.digest,
            mime_type: getStringFlag(parsed, "mime-type") ?? d.mime_type,
            size_bytes: getNumberFlag(parsed, "size-bytes") ?? d.size_bytes,
            registered_at: getStringFlag(parsed, "registered-at") ?? d.registered_at
          })
        );
        return 0;
      }
      if (sub === "remove") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("files-index", await engine.filesIndex.remove(id));
        return 0;
      }
      throw new Error(`Unknown files-index action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "comms_snapshot") {
      const sub = normalizeAction(parsed.positionals[1] || "get");
      if (sub === "get") {
        emit("comms-snapshot", await engine.commsSnapshot.get());
        return 0;
      }
      if (sub === "save") {
        const d = parseJsonFlag(parsed);
        emit(
          "comms-snapshot",
          await engine.commsSnapshot.save({
            captured_at: getStringFlag(parsed, "captured-at") ?? d.captured_at,
            fresh_until: getStringFlag(parsed, "fresh-until") ?? d.fresh_until,
            source: getStringFlag(parsed, "source") ?? d.source,
            inbox_summary: getStringFlag(parsed, "inbox-summary") ?? d.inbox_summary,
            highlights: getStringArrayFlag(parsed, "highlights") ?? d.highlights,
            meetings: d.meetings
          })
        );
        return 0;
      }
      throw new Error(`Unknown comms-snapshot action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "trust") {
      const sub = normalizeAction(parsed.positionals[1] || "list_policies");
      if (sub === "list_policies") {
        emit("trust", await engine.trust.list_policies());
        return 0;
      }
      if (sub === "check") {
        const cat = assertCategory(
          getStringFlag(parsed, "category") ?? parsed.positionals[2] ?? ""
        );
        emit("trust", await engine.trust.check(cat));
        return 0;
      }
      if (sub === "tighten") {
        const cat = assertCategory(
          getStringFlag(parsed, "category") ?? parsed.positionals[2] ?? ""
        );
        const mode = assertTrustMode2(
          getStringFlag(parsed, "mode") ?? parsed.positionals[3] ?? ""
        );
        const updated = await engine.trust.tighten(cat, mode);
        emit("trust", { category: cat, mode: updated });
        return 0;
      }
      if (sub === "set") {
        if (!getBoolFlag(parsed, "interactive")) {
          throw new Error(
            "Refusing `trust set` without --interactive. Agents may only call `trust tighten`."
          );
        }
        if (!isTTY && !runtime?.outOfBandConfirmed) {
          throw new Error(
            "Refusing `trust set --interactive` in non-interactive mode (requires TTY or out-of-band confirmation)."
          );
        }
        const cat = assertCategory(
          getStringFlag(parsed, "category") ?? parsed.positionals[2] ?? ""
        );
        const mode = assertTrustMode2(
          getStringFlag(parsed, "mode") ?? parsed.positionals[3] ?? ""
        );
        if (!runtime?.outOfBandConfirmed) {
          const confirmed = await promptSecretOutOfBand({
            title: `Confirm trust policy change`,
            label: `Type YES to set ${cat} = ${mode}`
          });
          if (confirmed.trim().toUpperCase() !== "YES") {
            throw new Error("Trust policy change aborted: confirmation was not YES.");
          }
        }
        const updated = await trust.setPolicyOutOfBand(cat, mode);
        emit("trust", { category: cat, mode: updated });
        return 0;
      }
      throw new Error(
        `Unknown or forbidden trust action "${parsed.positionals[1]}". Allowed: list-policies, check, tighten, set --interactive.`
      );
    }
    if (canonicalCmd === "approvals") {
      const sub = normalizeAction(parsed.positionals[1] || "list_pending");
      if (sub === "list_pending") {
        emit("approvals", await engine.approvals.list_pending());
        return 0;
      }
      if (sub === "audit_log") {
        emit("approvals", await engine.approvals.audit_log(getNumberFlag(parsed, "limit")));
        return 0;
      }
      if (sub === "request") {
        const d = parseJsonFlag(parsed);
        const cat = assertCategory(
          String(getStringFlag(parsed, "category") ?? d.category ?? "")
        );
        emit(
          "approvals",
          await engine.approvals.request({
            category: cat,
            action: String(
              getStringFlag(parsed, "operation") ?? getStringFlag(parsed, "action") ?? d.action ?? d.operation ?? ""
            ),
            target: getStringFlag(parsed, "target") ?? d.target,
            preview: String(getStringFlag(parsed, "preview") ?? d.preview ?? ""),
            impact: getStringFlag(parsed, "impact") ?? d.impact,
            platform: getStringFlag(parsed, "platform") ?? d.platform
          })
        );
        return 0;
      }
      if (sub === "record_outcome") {
        const d = parseJsonFlag(parsed);
        const approvalId = String(
          getStringFlag(parsed, "approval-id") ?? getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? d.approval_id ?? ""
        );
        const outcome = String(
          getStringFlag(parsed, "outcome") ?? parsed.positionals[3] ?? d.outcome ?? ""
        );
        const note = getStringFlag(parsed, "note") ?? d.note;
        emit(
          "approvals",
          await engine.approvals.record_outcome(approvalId, outcome, note)
        );
        return 0;
      }
      throw new Error(`Unknown approvals action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "handoff") {
      const sub = normalizeAction(parsed.positionals[1] || "latest");
      if (sub === "latest") {
        emit("handoff", await engine.handoff.latest());
        return 0;
      }
      if (sub === "save") {
        const d = parseJsonFlag(parsed);
        emit(
          "handoff",
          await engine.handoff.save({
            summary: String(getStringFlag(parsed, "summary") ?? d.summary ?? ""),
            platform: String(getStringFlag(parsed, "platform") ?? d.platform ?? ""),
            workspace: getStringFlag(parsed, "workspace") ?? d.workspace,
            next_steps: getStringArrayFlag(parsed, "next-steps") ?? d.next_steps,
            open_questions: getStringArrayFlag(parsed, "open-questions") ?? d.open_questions,
            created_at: getStringFlag(parsed, "created-at") ?? d.created_at
          })
        );
        return 0;
      }
      throw new Error(`Unknown handoff action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "transcripts") {
      const sub = normalizeAction(parsed.positionals[1] || "search");
      if (sub === "sync") {
        if (getBoolFlag(parsed, "purge-source")) {
          throw new Error(
            "Refusing --purge-source on `transcripts sync`. Use `perry transcripts archive --purge-source` in an interactive TTY."
          );
        }
        emit(
          "transcripts",
          await engine.transcripts.sync({
            scope: getStringFlag(parsed, "scope"),
            approvedPersonalDirs: getStringArrayFlag(parsed, "approved-personal-dirs"),
            sinceMs: getNumberFlag(parsed, "since-ms")
          })
        );
        return 0;
      }
      if (sub === "archive") {
        const wantPurge = getBoolFlag(parsed, "purge-source");
        let confirmedPurge = false;
        if (wantPurge) {
          if (!isTTY) {
            throw new Error(
              "Refusing --purge-source in non-interactive mode. Run `perry transcripts archive --purge-source` from an interactive TTY."
            );
          }
          confirmedPurge = await confirmOnTty(
            'Type "DELETE" to permanently delete synced source transcript files: ',
            "DELETE",
            stdin,
            stderr
          );
          if (!confirmedPurge) {
            throw new Error("Transcript purge aborted: confirmation phrase did not match.");
          }
        }
        const res = await syncHostTranscripts(store, {
          roots: runtime?.transcriptRoots,
          scope: getStringFlag(parsed, "scope"),
          approvedPersonalDirs: getStringArrayFlag(parsed, "approved-personal-dirs"),
          sinceMs: getNumberFlag(parsed, "since-ms"),
          purgeSource: wantPurge,
          confirmedPurge
        });
        emit("transcripts", res);
        return 0;
      }
      if (sub === "search") {
        const query = getStringFlag(parsed, "query") ?? parsed.positionals[2] ?? "";
        emit(
          "transcripts",
          await engine.transcripts.search(query, {
            platform: getStringFlag(parsed, "platform"),
            limit: getNumberFlag(parsed, "limit")
          })
        );
        return 0;
      }
      if (sub === "get_digest") {
        const sessionId = getStringFlag(parsed, "session-id") ?? parsed.positionals[2] ?? "";
        const platform = getStringFlag(parsed, "platform");
        emit("transcripts", await engine.transcripts.get_digest(sessionId, platform));
        return 0;
      }
      throw new Error(`Unknown transcripts action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "notify") {
      const title = getStringFlag(parsed, "title") ?? parsed.positionals[1] ?? "";
      const body = getStringFlag(parsed, "body") ?? parsed.positionals[2] ?? "";
      if (!title || !body) {
        throw new Error("Usage: perry notify --title <title> --body <body>");
      }
      emit("notify", await engine.notify({ title, body }));
      return 0;
    }
    if (canonicalCmd === "schedule") {
      const sub = normalizeAction(parsed.positionals[1] || "get");
      if (sub === "get") {
        emit("schedule", await engine.schedule.get());
        return 0;
      }
      if (sub === "update") {
        const d = parseJsonFlag(parsed);
        const enabledRaw = getStringArrayFlag(parsed, "enabled-rituals");
        const connectorsRaw = getStringArrayFlag(parsed, "approved-background-connectors");
        const patch = { ...d };
        for (const [flag, field] of [
          ["timezone", "timezone"],
          ["morning-time", "morning_time"],
          ["evening-time", "evening_time"],
          ["weekly-time", "weekly_time"],
          ["quiet-hours-start", "quiet_hours_start"],
          ["quiet-hours-end", "quiet_hours_end"]
        ]) {
          const val = getStringFlag(parsed, flag);
          if (val !== void 0) patch[field] = val;
        }
        const weeklyDay = getNumberFlag(parsed, "weekly-day");
        if (weeklyDay !== void 0) patch.weekly_day = weeklyDay;
        const maxPerHour = getNumberFlag(parsed, "max-notifications-per-hour");
        if (maxPerHour !== void 0) patch.max_notifications_per_hour = maxPerHour;
        if (enabledRaw !== void 0) patch.enabled_rituals = enabledRaw;
        if (connectorsRaw !== void 0) patch.approved_background_connectors = connectorsRaw;
        const sidecarEnabled = getOptionalBoolFlag(parsed, "sidecar-enabled");
        if (sidecarEnabled !== void 0) {
          patch.sidecar_enabled = sidecarEnabled;
        }
        if (Object.hasOwn(patch, "approved_background_connectors") || Object.hasOwn(patch, "sidecar_enabled")) {
          if (!getBoolFlag(parsed, "interactive")) {
            throw new Error(
              "Refusing to modify approved_background_connectors or sidecar_enabled without --interactive."
            );
          }
          if (!isTTY && !runtime?.outOfBandConfirmed) {
            throw new Error(
              "Refusing `schedule update --interactive` in non-interactive mode (requires TTY or out-of-band confirmation)."
            );
          }
          if (!runtime?.outOfBandConfirmed) {
            const confirmed = await promptSecretOutOfBand({
              title: "Confirm background schedule change",
              label: "Type YES to update approved_background_connectors/sidecar_enabled"
            });
            if (confirmed.trim().toUpperCase() !== "YES") {
              throw new Error("Schedule update aborted: confirmation was not YES.");
            }
          }
        }
        emit("schedule", await engine.schedule.update(patch));
        return 0;
      }
      if (sub === "record_run") {
        const d = parseJsonFlag(parsed);
        const fallbackUsed = getOptionalBoolFlag(parsed, "fallback-used");
        emit(
          "schedule",
          await engine.schedule.record_run({
            ritual_type: getStringFlag(parsed, "ritual-type") ?? d.ritual_type,
            local_date: String(getStringFlag(parsed, "local-date") ?? d.local_date ?? ""),
            status: getStringFlag(parsed, "status") ?? d.status,
            summary: getStringFlag(parsed, "summary") ?? d.summary,
            delivered_via: getStringFlag(parsed, "delivered-via") ?? d.delivered_via,
            fallback_used: fallbackUsed !== void 0 ? fallbackUsed : d.fallback_used,
            ran_at: getStringFlag(parsed, "ran-at") ?? d.ran_at
          })
        );
        return 0;
      }
      if (sub === "list_runs") {
        emit(
          "schedule",
          await engine.schedule.list_runs({
            ritual_type: getStringFlag(parsed, "ritual-type"),
            local_date: getStringFlag(parsed, "local-date"),
            limit: getNumberFlag(parsed, "limit")
          })
        );
        return 0;
      }
      if (sub === "apply") {
        const platform = getStringFlag(parsed, "platform") ?? process.platform;
        const res = await applyLocalSchedules(store, {
          platform,
          dryRun: getBoolFlag(parsed, "dry-run"),
          configRoot: getStringFlag(parsed, "config-root"),
          perryBin: getStringFlag(parsed, "perry-bin"),
          workspaceDir
        });
        emit("schedule", res);
        return 0;
      }
      throw new Error(`Unknown schedule action "${parsed.positionals[1]}"`);
    }
    if (canonicalCmd === "watchers") {
      const sub = normalizeAction(parsed.positionals[1] || "list");
      if (sub === "list") {
        const sourceKind = parsed.flags.has("source") ? assertWatcherSourceKind(getStringFlag(parsed, "source") ?? "") : void 0;
        emit(
          "watchers",
          await engine.watchers.list({
            enabled_only: getBoolFlag(parsed, "enabled-only"),
            ...sourceKind !== void 0 ? { source_kind: sourceKind } : {}
          })
        );
        return 0;
      }
      if (sub === "get") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.get(id));
        return 0;
      }
      if (sub === "upsert") {
        const d = parseJsonFlag(parsed);
        const input = parseWatcherUpsertPayload(d);
        emit(
          "watchers",
          await engine.watchers.upsert(input, { allowAutoAct: false })
        );
        return 0;
      }
      if (sub === "set_mode") {
        const d = parseJsonFlag(parsed);
        assertAllowedKeys2(d, WATCHER_SET_MODE_ALLOWED_KEYS, "watchers.set_mode");
        const dataId = optionalJsonString(d, "id", "watchers.set_mode");
        const dataMode = optionalJsonString(d, "action_mode", "watchers.set_mode");
        optionalJsonBoolean(d, "confirmed_auto_act", "watchers.set_mode");
        const autoAction = d.auto_action !== void 0 ? parseWatcherAutoAction(d.auto_action, "watchers.set_mode.auto_action") : void 0;
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? dataId ?? "";
        const mode = assertWatcherActionMode(
          parsed.positionals[3] ?? dataMode ?? ""
        );
        if (mode === "auto_act") {
          if (autoAction && autoAction.category === "payments") {
            throw new Error(
              'auto_act is permanently forbidden for category "payments"'
            );
          }
          if (!getBoolFlag(parsed, "interactive")) {
            throw new Error(
              "Refusing `watchers set-mode <id> auto_act` without --interactive. Enabling auto_act via non-interactive CLI is forbidden."
            );
          }
          if (!isTTY && !runtime?.outOfBandConfirmed) {
            throw new Error(
              "Refusing `watchers set-mode <id> auto_act --interactive` in non-interactive mode (requires TTY or out-of-band confirmation)."
            );
          }
          const existing = await engine.watchers.get(id);
          const validatedAutoAction = sanitizeAutoActionFields(
            autoAction,
            existing.watcher.auto_action
          );
          if (!runtime?.outOfBandConfirmed) {
            const promptSecret = runtime?.promptSecret ?? promptSecretOutOfBand;
            const toolsSummary = validatedAutoAction.allowed_tools && validatedAutoAction.allowed_tools.length > 0 ? validatedAutoAction.allowed_tools.join(", ") : `(ALL tools in category ${JSON.stringify(validatedAutoAction.category)})`;
            const scopeLabel = [
              `Type YES to enable auto_act for watcher "${existing.watcher.title}" (${id})`,
              `category=${validatedAutoAction.category}`,
              `target_scope=${JSON.stringify(validatedAutoAction.target_scope)}`,
              `instruction=${JSON.stringify(validatedAutoAction.instruction)}`,
              `allowed_tools=[${toolsSummary}]`,
              `max_actions_per_hour=${validatedAutoAction.max_actions_per_hour}`
            ].join(" | ");
            const confirmed = await promptSecret({
              title: "Confirm watcher auto_act activation",
              label: scopeLabel
            });
            if (confirmed.trim().toUpperCase() !== "YES") {
              throw new Error(
                "Watcher auto_act change aborted: confirmation was not YES."
              );
            }
          }
        }
        emit(
          "watchers",
          await engine.watchers.set_mode(
            {
              id,
              action_mode: mode,
              ...autoAction !== void 0 ? { auto_action: autoAction } : {},
              confirmed_auto_act: mode === "auto_act"
            },
            {
              allowAutoAct: mode === "auto_act",
              ...mode === "auto_act" ? { approvedVia: "cli_tty" } : {}
            }
          )
        );
        return 0;
      }
      if (sub === "pause") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.pause(id));
        return 0;
      }
      if (sub === "resume") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.resume(id));
        return 0;
      }
      if (sub === "delete") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.delete(id));
        return 0;
      }
      if (sub === "due") {
        const platform = parsed.flags.has("platform") ? assertWatcherPlatform(getStringFlag(parsed, "platform") ?? "") : void 0;
        const sourceKind = parsed.flags.has("source") ? assertWatcherSourceKind(getStringFlag(parsed, "source") ?? "") : void 0;
        const watcherId = parsed.flags.has("id") ? getStringFlag(parsed, "id") ?? "" : void 0;
        emit(
          "watchers",
          await engine.watchers.due({
            ...platform !== void 0 ? { platform } : {},
            ...sourceKind !== void 0 ? { source_kind: sourceKind } : {},
            ...getBoolFlag(parsed, "event-only") ? { event_only: true } : {},
            ...getBoolFlag(parsed, "include-event-covered") ? { include_event_covered: true } : {},
            ...watcherId !== void 0 ? { watcher_id: watcherId } : {}
          })
        );
        return 0;
      }
      if (sub === "can_auto_act") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        emit("watchers", await engine.watchers.can_auto_act(id));
        return 0;
      }
      if (sub === "record_check") {
        const d = parseJsonFlag(parsed);
        const input = parseWatcherRecordCheckPayload(d);
        emit("watchers", await engine.watchers.record_check(input));
        return 0;
      }
      if (sub === "ack_deferred") {
        const id = getStringFlag(parsed, "id") ?? parsed.positionals[2] ?? "";
        const hashes = parsed.flags.has("hashes") ? getStringArrayFlag(parsed, "hashes") : void 0;
        if (parsed.flags.has("hashes") && (!hashes || hashes.length === 0)) {
          throw new Error(
            "Invalid --hashes value: expected one or more comma-separated SHA-256 hashes."
          );
        }
        emit("watchers", await engine.watchers.ack_deferred(id, hashes));
        return 0;
      }
      if (sub === "flush_deferred") {
        const res = await flushDeferredWatcherAlerts(store, trust);
        if (res.written) {
          await tryAutoCommit(workspaceDir, env, stderr, shouldAutoCommit(env));
        }
        emit("watchers", res);
        return 0;
      }
      if (sub === "gate") {
        const platform = parsed.flags.has("platform") ? assertWatcherPlatform(getStringFlag(parsed, "platform") ?? "") : "antigravity";
        let watcherId;
        if (parsed.flags.has("id")) {
          const rawId = getStringFlag(parsed, "id");
          if (typeof rawId !== "string" || rawId.trim().length === 0) {
            throw new Error(
              "Invalid --id value: expected a valid watcher UUID."
            );
          }
          watcherId = rawId.trim();
        }
        let model = "flash_lite";
        if (parsed.flags.has("model")) {
          const rawModel = getStringFlag(parsed, "model");
          if (typeof rawModel !== "string" || !SAFE_GATE_MODEL_REGEX.test(rawModel)) {
            throw new Error(
              `Invalid --model "${String(rawModel ?? "")}": expected 1-64 chars [A-Za-z0-9._-] without leading '-'.`
            );
          }
          model = rawModel;
        }
        let agentapiBin = "agentapi";
        if (parsed.flags.has("agentapi-bin")) {
          const rawBin = getStringFlag(parsed, "agentapi-bin");
          const trimmedBin = typeof rawBin === "string" ? rawBin.trim() : "";
          if (typeof rawBin !== "string" || trimmedBin.length === 0 || /[\x00-\x1f\x7f]/.test(rawBin) || trimmedBin.startsWith("-")) {
            throw new Error(
              "Invalid --agentapi-bin: must be non-empty without control characters or leading '-'."
            );
          }
          agentapiBin = trimmedBin;
        }
        const runAgentApi = getBoolFlag(parsed, "run-agentapi");
        const dueResult = await engine.watchers.due({
          platform,
          ...watcherId !== void 0 ? { watcher_id: watcherId } : {}
        });
        const dueIds = dueResult.due.map((w) => w.id);
        const deferredCount = dueResult.deferred_ready.length;
        if (dueIds.length === 0 && deferredCount === 0) {
          if (wantJson) {
            stdout.write(
              `${JSON.stringify({
                should_wake: false,
                due_ids: [],
                deferred_count: 0
              })}
`
            );
          }
          return 0;
        }
        const sanitizeGateTitle = (raw) => raw.replace(/[\x00-\x1f\x7f\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trimEnd();
        const promptParts = [];
        if (dueResult.due.length > 0) {
          const items = JSON.stringify(
            dueResult.due.map((w) => ({
              id: w.id,
              title: sanitizeGateTitle(w.watcher.title)
            }))
          );
          promptParts.push(
            `Check only these due Perry watchers (JSON data): ${items}.`
          );
        }
        if (deferredCount > 0) {
          promptParts.push(
            `There ${deferredCount === 1 ? "is 1 deferred watcher alert" : `are ${deferredCount} deferred watcher alerts`} ready to surface.`
          );
        }
        if (dueResult.in_quiet_hours) {
          promptParts.push(
            'Quiet hours are active right now: do NOT send user-facing notifications; record status: "deferred_quiet" with any alerts in deferred_alerts.'
          );
        }
        promptParts.push(
          'If nothing new happened, record status: "ok_silent" (Silence-on-Git), stay silent, never post bare "ok", and send zero messages.',
          "For any auto_act watcher, call perry_watchers (can_auto_act) before taking any action and log executed_actions[] via perry_watchers (record_check)."
        );
        const prompt = promptParts.join(" ");
        if (!runAgentApi) {
          if (wantJson) {
            stdout.write(
              `${JSON.stringify({
                should_wake: true,
                due_ids: dueIds,
                deferred_count: deferredCount,
                prompt
              })}
`
            );
          } else {
            stdout.write(`${prompt}
`);
          }
          return 0;
        }
        try {
          await execFileAsync4(
            agentapiBin,
            ["new-conversation", `--model=${model}`, "--", prompt],
            { timeout: 3e4, windowsHide: true }
          );
        } catch (err) {
          const execErr = err;
          const errStderr = typeof execErr.stderr === "string" ? execErr.stderr.trim() : Buffer.isBuffer(execErr.stderr) ? execErr.stderr.toString("utf8").trim() : "";
          stderr.write(
            `${redactSecrets2(errStderr || execErr.message || String(err))}
`
          );
          return typeof execErr.code === "number" && execErr.code > 0 ? execErr.code : 1;
        }
        return 0;
      }
      if (sub === "render_setup") {
        const platform = assertWatcherPlatform(
          getStringFlag(parsed, "platform") ?? ""
        );
        let watcherId;
        if (parsed.flags.has("id")) {
          const rawId = getStringFlag(parsed, "id");
          if (typeof rawId !== "string" || rawId.trim().length === 0) {
            throw new Error(
              "Invalid --id value: expected a valid watcher UUID."
            );
          }
          watcherId = rawId.trim();
        } else {
          watcherId = parsed.positionals[2];
        }
        emit(
          "watchers",
          await engine.watchers.render_setup(platform, watcherId, {
            workspaceDir
          })
        );
        return 0;
      }
      throw new Error(`Unknown watchers action "${parsed.positionals[1]}"`);
    }
    throw new Error(`Unknown command "${cmd}". Run \`perry --help\` for usage.`);
  } catch (err) {
    stderr.write(`${redactSecrets2(err instanceof Error ? err.message : String(err))}
`);
    return 1;
  }
}

// src/cli/index.ts
var exitCode = await runCli(process.argv.slice(2));
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
