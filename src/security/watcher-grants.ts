import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  hasPaymentToolPattern,
  isPerryToolName,
} from "../proactive/allowlist.js";
import { TRUST_CATEGORIES, type TrustCategory } from "../types.js";

export const WATCHER_GRANT_TTL_MS = 120_000;

export interface WatcherGrantRecord {
  grant_id: string;
  watcher_id: string;
  category: Exclude<TrustCategory, "payments">;
  allowed_tools?: string[];
  issued_at_ms: number;
  expires_at_ms: number;
}

const VALID_CATEGORIES = new Set<string>(TRUST_CATEGORIES);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const GRANT_FILE_RE =
  /^grant-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

function isSafeSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    SAFE_SEGMENT_RE.test(value)
  );
}

function isSafeExactToolName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed === value &&
    !trimmed.includes("*") &&
    !trimmed.includes("?") &&
    SAFE_TOOL_NAME_RE.test(trimmed) &&
    !isPerryToolName(trimmed) &&
    !hasPaymentToolPattern(trimmed)
  );
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

export function resolveWatcherGrantsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  if (process.platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "perry-agent", "grants");
  }
  const uid =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (
    env.XDG_RUNTIME_DIR &&
    env.XDG_RUNTIME_DIR.length > 0 &&
    path.isAbsolute(env.XDG_RUNTIME_DIR)
  ) {
    return path.join(env.XDG_RUNTIME_DIR, "perry-agent", "grants");
  }
  return path.join(os.tmpdir(), `perry-agent-${uid}`, "grants");
}

async function assertSafeOwnedDir(dirPath: string): Promise<void> {
  const dirStat = await lstat(dirPath);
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
    if ((dirStat.mode & 0o077) !== 0) {
      throw new Error(
        `Watcher grants directory must not be accessible to group/others: ${dirPath}`
      );
    }
  }
}

async function ensureSafeGrantsDir(overrideDir?: string): Promise<string> {
  const dir = overrideDir ?? resolveWatcherGrantsDir();
  if (!overrideDir) {
    const parent = path.dirname(dir);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await assertSafeOwnedDir(parent);
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertSafeOwnedDir(dir);
  return dir;
}

async function readGrantFile(filePath: string): Promise<WatcherGrantRecord | null> {
  let st;
  try {
    st = await lstat(filePath);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: FileHandle | undefined;
  let raw: string;
  try {
    try {
      fh = await open(filePath, openFlags);
    } catch (err) {
      if (isEnoent(err) || isErrno(err, "ELOOP")) return null;
      throw err;
    }
    const fstat = await fh.stat();
    if (!fstat.isFile() || fstat.dev !== st.dev || fstat.ino !== st.ino) {
      return null;
    }
    raw = (await fh.readFile()).toString("utf8");
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (!isSafeSegment(rec.grant_id) || !isSafeSegment(rec.watcher_id)) {
    return null;
  }
  if (
    typeof rec.category !== "string" ||
    !VALID_CATEGORIES.has(rec.category) ||
    rec.category === "payments"
  ) {
    return null;
  }
  if (
    typeof rec.issued_at_ms !== "number" ||
    !Number.isFinite(rec.issued_at_ms) ||
    typeof rec.expires_at_ms !== "number" ||
    !Number.isFinite(rec.expires_at_ms) ||
    rec.expires_at_ms <= rec.issued_at_ms ||
    rec.expires_at_ms - rec.issued_at_ms > WATCHER_GRANT_TTL_MS
  ) {
    return null;
  }
  let allowedTools: string[] | undefined;
  if (rec.allowed_tools !== undefined) {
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
    category: rec.category as Exclude<TrustCategory, "payments">,
    ...(allowedTools ? { allowed_tools: allowedTools } : {}),
    issued_at_ms: rec.issued_at_ms,
    expires_at_ms: rec.expires_at_ms,
  };
}

export async function issueWatcherGrant(input: {
  watcherId: string;
  category: Exclude<TrustCategory, "payments">;
  allowedTools?: string[];
  nowMs?: number;
  ttlMs?: number;
  grantsDir?: string;
}): Promise<WatcherGrantRecord> {
  if (!isSafeSegment(input.watcherId)) {
    throw new Error("Invalid watcherId for watcher grant");
  }
  if (
    typeof input.category !== "string" ||
    !VALID_CATEGORIES.has(input.category)
  ) {
    throw new Error(`Invalid trust category for watcher grant: ${String(input.category)}`);
  }
  if ((input.category as string) === "payments") {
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

  let normalizedTools: string[] | undefined;
  if (input.allowedTools !== undefined) {
    if (!Array.isArray(input.allowedTools)) {
      throw new Error("Invalid allowedTools: expected array");
    }
    if (input.allowedTools.length === 0) {
      throw new Error(
        "allowed_tools cannot be empty; provide a narrow non-empty list of exact tool names or omit allowed_tools"
      );
    }
    const seen = new Set<string>();
    const list: string[] = [];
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
  const record: WatcherGrantRecord = {
    grant_id: grantId,
    watcher_id: input.watcherId,
    category: input.category,
    ...(normalizedTools ? { allowed_tools: normalizedTools } : {}),
    issued_at_ms: nowMs,
    expires_at_ms: nowMs + ttlMs,
  };

  const targetPath = path.join(dir, `grant-${grantId}.json`);
  let fh: FileHandle | undefined;
  try {
    fh = await open(targetPath, "wx", 0o600);
    await fh.writeFile(JSON.stringify(record), "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await unlink(targetPath).catch(() => {});
    throw err;
  }

  return record;
}

function isGrantActiveAt(record: WatcherGrantRecord, nowMs: number): boolean {
  return (
    record.issued_at_ms <= nowMs &&
    record.expires_at_ms > nowMs &&
    record.expires_at_ms - nowMs <= WATCHER_GRANT_TTL_MS
  );
}

export async function countActiveWatcherGrants(
  watcherId: string,
  nowMs?: number,
  grantsDir?: string
): Promise<number> {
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
      await assertSafeOwnedDir(path.dirname(dir));
    }
    await assertSafeOwnedDir(dir);
  } catch {
    return 0;
  }

  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }

  let count = 0;
  for (const name of names) {
    if (!GRANT_FILE_RE.test(name)) continue;
    const filePath = path.join(dir, name);
    const record = await readGrantFile(filePath);
    if (!record) continue;
    if (record.expires_at_ms <= ts) {
      await unlink(filePath).catch(() => {});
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

export async function consumeMatchingWatcherGrant(
  category: TrustCategory,
  toolName: string,
  opts?: { nowMs?: number; grantsDir?: string }
): Promise<WatcherGrantRecord | null> {
  if (
    typeof category !== "string" ||
    !VALID_CATEGORIES.has(category) ||
    category === "payments"
  ) {
    return null;
  }
  if (typeof toolName !== "string") {
    return null;
  }
  const normalizedTool = toolName.trim();
  if (
    normalizedTool.length === 0 ||
    normalizedTool.includes("*") ||
    normalizedTool.includes("?") ||
    isPerryToolName(normalizedTool) ||
    hasPaymentToolPattern(normalizedTool)
  ) {
    return null;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    return null;
  }

  const dir = opts?.grantsDir ?? resolveWatcherGrantsDir();
  try {
    if (!opts?.grantsDir) {
      await assertSafeOwnedDir(path.dirname(dir));
    }
    await assertSafeOwnedDir(dir);
  } catch {
    return null;
  }

  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (isEnoent(err)) return null;
    return null;
  }

  const candidates: Array<{ name: string; filePath: string; record: WatcherGrantRecord }> = [];
  for (const name of names) {
    if (!GRANT_FILE_RE.test(name)) continue;
    const filePath = path.join(dir, name);
    const record = await readGrantFile(filePath);
    if (!record) continue;
    if (record.expires_at_ms <= nowMs) {
      await unlink(filePath).catch(() => {});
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
    if (
      rec.allowed_tools &&
      rec.allowed_tools.length > 0 &&
      !rec.allowed_tools.includes(normalizedTool)
    ) {
      continue;
    }

    const claimedPath = path.join(
      dir,
      `${candidate.name}.claimed.${process.pid}.${randomBytes(4).toString("hex")}`
    );
    try {
      await rename(candidate.filePath, claimedPath);
    } catch (err) {
      const errCode = (err as { code?: unknown }).code;
      if (
        errCode === "ENOENT" ||
        (process.platform === "win32" &&
          (errCode === "EPERM" || errCode === "EBUSY" || errCode === "EACCES"))
      ) {
        continue;
      }
      throw err;
    }

    try {
      const claimed = await readGrantFile(claimedPath);
      if (
        claimed &&
        isGrantActiveAt(claimed, nowMs) &&
        claimed.category === category &&
        (!claimed.allowed_tools ||
          claimed.allowed_tools.length === 0 ||
          claimed.allowed_tools.includes(normalizedTool))
      ) {
        return claimed;
      }
    } finally {
      await unlink(claimedPath).catch(() => {});
    }
  }

  return null;
}
