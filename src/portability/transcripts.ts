import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TranscriptPlatform, TranscriptV1 } from "../types.js";
import type { VaultStore } from "../vault/store.js";
import {
  isPerrySession,
  parseAntigravityTranscript,
  parseClaudeTranscript,
  parseCodexTranscript,
} from "./parsers.js";

export interface HostTranscriptRoots {
  antigravityDir?: string;
  claudeDir?: string;
  codexDir?: string;
}

export interface SyncHostTranscriptsOptions {
  roots?: HostTranscriptRoots;
  scope?: "perry-only" | "all";
  approvedPersonalDirs?: string[];
  sinceMs?: number;
  purgeSource?: boolean;
  confirmedPurge?: boolean;
}

export interface SyncHostTranscriptsResult {
  synced: number;
  skippedWorkSessions: number;
  purged: number;
}

interface DiscoveredTranscript {
  platform: TranscriptPlatform;
  rootDir: string;
  filePath: string;
  relPath: string;
  rawSessionId: string;
}

const CODEX_MAX_DEPTH = 6;
const CODEX_ROLLOUT_REGEX = /^rollout-.*\.jsonl$/;
export const MAX_TRANSCRIPT_FILE_BYTES = 32 * 1024 * 1024;

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function isInsideRoot(rootDir: string, filePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  const prefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;
  return resolvedFile.startsWith(prefix);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${entries.join(",")}}`;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function makeOpaqueSessionId(platform: TranscriptPlatform, sessionId: string): string {
  return sha256Hex(`${platform}:${sessionId}`).slice(0, 32);
}

async function resolveRealRoot(rootDir: string): Promise<string | null> {
  try {
    return await realpath(rootDir);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

async function verifyParentInsideRealRoot(
  rootReal: string,
  filePath: string
): Promise<string | null> {
  let parentReal: string;
  try {
    parentReal = await realpath(path.dirname(filePath));
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  if (parentReal !== rootReal && !isInsideRoot(rootReal, parentReal)) {
    return null;
  }
  return parentReal;
}

async function isRealDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

async function discoverAntigravity(rootDir: string): Promise<DiscoveredTranscript[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const found: DiscoveredTranscript[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const sysDir = path.join(rootDir, entry.name, ".system_generated");
    if (!isInsideRoot(rootDir, sysDir) || !(await isRealDirectory(sysDir))) continue;
    const logsDir = path.join(sysDir, "logs");
    if (!isInsideRoot(rootDir, logsDir) || !(await isRealDirectory(logsDir))) continue;
    const filePath = path.join(logsDir, "transcript.jsonl");
    if (!isInsideRoot(rootDir, filePath)) continue;
    try {
      const st = await lstat(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
    found.push({
      platform: "antigravity",
      rootDir,
      filePath,
      relPath: path.relative(rootDir, filePath),
      rawSessionId: entry.name,
    });
  }
  return found;
}

async function discoverClaude(rootDir: string): Promise<DiscoveredTranscript[]> {
  let projectEntries;
  try {
    projectEntries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const found: DiscoveredTranscript[] = [];
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
    const projectDir = path.join(rootDir, projectEntry.name);
    if (!isInsideRoot(rootDir, projectDir)) continue;
    let fileEntries;
    try {
      fileEntries = await readdir(projectDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
    for (const fileEntry of fileEntries) {
      if (
        !fileEntry.isFile() ||
        fileEntry.isSymbolicLink() ||
        !fileEntry.name.endsWith(".jsonl")
      ) {
        continue;
      }
      const filePath = path.join(projectDir, fileEntry.name);
      if (!isInsideRoot(rootDir, filePath)) continue;
      found.push({
        platform: "claude",
        rootDir,
        filePath,
        relPath: path.relative(rootDir, filePath),
        rawSessionId: fileEntry.name.slice(0, -".jsonl".length),
      });
    }
  }
  return found;
}

async function discoverCodex(rootDir: string): Promise<DiscoveredTranscript[]> {
  const found: DiscoveredTranscript[] = [];

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > CODEX_MAX_DEPTH) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (!isInsideRoot(rootDir, fullPath)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && CODEX_ROLLOUT_REGEX.test(entry.name)) {
        found.push({
          platform: "codex",
          rootDir,
          filePath: fullPath,
          relPath: path.relative(rootDir, fullPath),
          rawSessionId: entry.name.slice(0, -".jsonl".length),
        });
      }
    }
  }

  await walk(rootDir, 0);
  return found;
}

function parseByPlatform(
  item: DiscoveredTranscript,
  jsonl: string
): TranscriptV1 {
  switch (item.platform) {
    case "antigravity":
      return parseAntigravityTranscript(jsonl, item.rawSessionId);
    case "claude":
      return parseClaudeTranscript(jsonl, item.rawSessionId);
    case "codex":
      return parseCodexTranscript(jsonl, item.rawSessionId);
  }
}

export async function syncHostTranscripts(
  store: VaultStore,
  opts?: SyncHostTranscriptsOptions
): Promise<SyncHostTranscriptsResult> {
  if (opts?.purgeSource === true && opts?.confirmedPurge !== true) {
    throw new Error(
      "Refusing to purge source transcript files without explicit confirmation (confirmedPurge: true)"
    );
  }

  const scope = opts?.scope ?? "perry-only";
  if (scope !== "perry-only" && scope !== "all") {
    throw new Error(`Invalid transcript sync scope: ${String(scope)}`);
  }

  if (
    opts?.sinceMs !== undefined &&
    (typeof opts.sinceMs !== "number" || !Number.isFinite(opts.sinceMs))
  ) {
    throw new Error("sinceMs must be a finite number");
  }

  const approvedPersonalDirs = opts?.approvedPersonalDirs ?? [];
  const shouldPurge = opts?.purgeSource === true && opts?.confirmedPurge === true;
  const home = os.homedir();
  const roots = {
    antigravityDir:
      opts?.roots?.antigravityDir ??
      path.join(home, ".gemini", "antigravity", "brain"),
    claudeDir:
      opts?.roots?.claudeDir ?? path.join(home, ".claude", "projects"),
    codexDir: opts?.roots?.codexDir ?? path.join(home, ".codex", "sessions"),
  };

  const discovered = [
    ...(await discoverAntigravity(roots.antigravityDir)),
    ...(await discoverClaude(roots.claudeDir)),
    ...(await discoverCodex(roots.codexDir)),
  ];

  if (discovered.length === 0) {
    return { synced: 0, skippedWorkSessions: 0, purged: 0 };
  }

  const realRoots = new Map<string, string | null>();
  for (const rootDir of new Set(discovered.map((d) => d.rootDir))) {
    realRoots.set(rootDir, await resolveRealRoot(rootDir));
  }

  let existingHashes: Set<string> | null = null;
  const loadExistingHashes = async (): Promise<Set<string>> => {
    if (existingHashes !== null) return existingHashes;
    const existingTranscripts = await store.listTranscripts();
    existingHashes = new Set(
      existingTranscripts.map((t) => sha256Hex(canonicalJson(t)))
    );
    return existingHashes;
  };

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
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
      leafStat = await lstat(item.filePath);
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
    if (!leafStat.isFile() || leafStat.isSymbolicLink()) continue;

    let realFilePath: string;
    try {
      realFilePath = await realpath(item.filePath);
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
    if (!isInsideRoot(rootReal, realFilePath) || path.dirname(realFilePath) !== parentReal) {
      continue;
    }

    let fh: FileHandle | undefined;
    let rawContent: string;
    let openedDev: number;
    let openedIno: number;
    try {
      try {
        fh = await open(item.filePath, openFlags);
      } catch (err) {
        if (isEnoent(err)) continue;
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "ELOOP") continue;
        throw err;
      }
      const fstat = await fh.stat();
      if (!fstat.isFile() || fstat.dev !== leafStat.dev || fstat.ino !== leafStat.ino) {
        continue;
      }
      if (opts?.sinceMs !== undefined && fstat.mtimeMs < opts.sinceMs) {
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
        await fh.close().catch(() => {});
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
    const transcriptHash = sha256Hex(canonicalJson(transcript));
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
        const currentStat = await lstat(item.filePath);
        if (
          !currentStat.isFile() ||
          currentStat.isSymbolicLink() ||
          currentStat.dev !== openedDev ||
          currentStat.ino !== openedIno
        ) {
          continue;
        }
        const currentReal = await realpath(item.filePath);
        if (
          !isInsideRoot(rootReal, currentReal) ||
          path.dirname(currentReal) !== purgeParentReal
        ) {
          continue;
        }
        await unlink(item.filePath);
        purged += 1;
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }
    }
  }

  return { synced, skippedWorkSessions, purged };
}
