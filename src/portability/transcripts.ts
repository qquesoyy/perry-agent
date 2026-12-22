import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat, unlink } from "node:fs/promises";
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

function makeOpaqueSessionId(platform: TranscriptPlatform, relPath: string): string {
  return createHash("sha256")
    .update(`${platform}:${relPath}`)
    .digest("hex")
    .slice(0, 32);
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

  let synced = 0;
  let skippedWorkSessions = 0;
  let purged = 0;

  for (const item of discovered) {
    if (opts?.sinceMs !== undefined) {
      let st;
      try {
        st = await stat(item.filePath);
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }
      if (st.mtimeMs < opts.sinceMs) continue;
    }

    let rawContent: string;
    try {
      rawContent = await readFile(item.filePath, "utf8");
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }

    const transcript = parseByPlatform(item, rawContent);
    const matchesPerry = isPerrySession(transcript, approvedPersonalDirs);
    transcript.is_perry_session = matchesPerry;

    if (scope === "perry-only" && !matchesPerry) {
      skippedWorkSessions += 1;
      continue;
    }

    const opaqueSessionId = makeOpaqueSessionId(item.platform, item.relPath);
    await store.putTranscriptChunk(item.platform, opaqueSessionId, transcript);
    synced += 1;

    if (shouldPurge && isInsideRoot(item.rootDir, item.filePath)) {
      const st = await lstat(item.filePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        await unlink(item.filePath);
        purged += 1;
      }
    }
  }

  return { synced, skippedWorkSessions, purged };
}
