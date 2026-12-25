import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import {
  RECORD_KINDS,
  type RecordKind,
  type TranscriptV1,
  type VaultEventEnvelope,
  type VaultManifest,
} from "../types.js";
import {
  createKeyCheck,
  decryptEnvelope,
  encryptEnvelope,
  verifyKeyCheck,
} from "./crypto.js";

export const SCHEMA_VER = 1;

const KEY_BYTES = 32;
const VALID_KINDS = new Set<string>(RECORD_KINDS);
const STAT_CONCURRENCY = 16;
const MAX_CONCURRENT_RETRIES = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const WATCHER_HASH_LIMIT = 500;
const WATCHER_DEFERRED_ALERT_LIMIT = 50;

class ConcurrentModificationError extends Error {
  constructor() {
    super("Vault files changed concurrently during read");
    this.name = "ConcurrentModificationError";
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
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

export class VaultKeyMismatchError extends Error {
  constructor(message = "Vault key does not match vault/keycheck.enc") {
    super(message);
    this.name = "VaultKeyMismatchError";
  }
}

export class VaultIntegrityError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VaultIntegrityError";
  }
}

interface RevisionEntry<T> {
  filename: string;
  envelope: VaultEventEnvelope<T>;
}

interface RecordFingerprint {
  fingerprint: string;
  files: string[];
}

interface KindCacheEntry {
  fingerprint: string;
  recordFingerprints: Map<string, string>;
  records: Map<string, VaultEventEnvelope<unknown>>;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function isFieldMergeKind(kind: RecordKind): boolean {
  return kind === "profile" || kind === "onboarding";
}

function assertRecordKind(kind: string): asserts kind is RecordKind {
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Invalid record kind: ${kind}`);
  }
}

function assertSafeSegment(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value === "." ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error(`Invalid ${label}: unsafe path segment`);
  }
  return value;
}

function assertInsideDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error("Resolved path escapes vault directory");
  }
}

function makeRevisionFilename(timestampMs: number): string {
  const ts = String(Math.max(0, Math.trunc(timestampMs))).padStart(13, "0");
  const rand = randomBytes(4).toString("hex");
  return `${ts}-${rand}.enc`;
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

async function assertRealDir(
  dirPath: string,
  baseReal?: string
): Promise<string> {
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VaultIntegrityError(`Refusing symlink or non-directory in vault: ${dirPath}`);
  }
  const realDir = await realpath(dirPath);
  if (baseReal !== undefined) {
    assertInsideDir(baseReal, realDir);
  }
  return realDir;
}

async function ensureSafeSubdir(
  vaultDir: string,
  baseDir: string,
  segments: string[]
): Promise<string> {
  const vaultReal = await assertRealDir(vaultDir);
  try {
    await mkdir(baseDir);
  } catch (err) {
    if (!isErrno(err, "EEXIST")) throw err;
  }
  const baseReal = await assertRealDir(baseDir, vaultReal);
  let current = baseDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    assertInsideDir(baseDir, current);
    try {
      await mkdir(current);
    } catch (err) {
      if (!isErrno(err, "EEXIST")) throw err;
    }
    await assertRealDir(current, baseReal);
  }
  return current;
}

async function readFileNoSymlink(
  filePath: string,
  expectedParentReal: string
): Promise<Buffer> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VaultIntegrityError(`Refusing symlink or non-regular file in vault: ${filePath}`);
  }
  const realFile = await realpath(filePath);
  if (path.dirname(realFile) !== expectedParentReal) {
    throw new VaultIntegrityError(`Resolved vault file escapes parent directory: ${filePath}`);
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: FileHandle | undefined;
  try {
    try {
      fh = await open(filePath, openFlags);
    } catch (err) {
      if (isErrno(err, "ELOOP")) {
        throw new VaultIntegrityError(`Refusing symlink in vault: ${filePath}`, {
          cause: err,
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
      await fh.close().catch(() => {});
    }
  }
}

async function readFileOrNull(
  filePath: string,
  expectedParentReal: string
): Promise<Buffer | null> {
  try {
    return await readFileNoSymlink(filePath, expectedParentReal);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

async function hasAnyEntries(dirPath: string): Promise<boolean> {
  try {
    const entries = await readdir(dirPath);
    return entries.length > 0;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

async function writeFileAtomic(targetPath: string, data: Buffer): Promise<void> {
  const rand = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh: FileHandle | undefined;
  try {
    fh = await open(tmpPath, "wx", 0o600);
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function parseManifest(raw: Buffer): VaultManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError("Corrupted vault/manifest.json: invalid JSON", {
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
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
  return parsed as unknown as VaultManifest;
}

function parseEventEnvelope<T>(
  raw: Buffer,
  expectedKind: RecordKind,
  expectedId: string,
  filename: string
): VaultEventEnvelope<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError(
      `Corrupted event payload JSON (${expectedKind}/${expectedId}/${filename})`,
      { cause: err }
    );
  }
  if (!isPlainObject(parsed)) {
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
  if (
    typeof parsed.timestamp_ms !== "number" ||
    !Number.isFinite(parsed.timestamp_ms)
  ) {
    throw new VaultIntegrityError(
      `Event envelope timestamp_ms invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.schema_ver !== SCHEMA_VER) {
    throw new VaultIntegrityError(
      `Event envelope schema_ver unsupported (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.tombstone !== undefined && typeof parsed.tombstone !== "boolean") {
    throw new VaultIntegrityError(
      `Event envelope tombstone invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (
    parsed.merge_fields !== undefined &&
    typeof parsed.merge_fields !== "boolean"
  ) {
    throw new VaultIntegrityError(
      `Event envelope merge_fields invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (
    parsed.reset_after_ms !== undefined &&
    (typeof parsed.reset_after_ms !== "number" ||
      !Number.isFinite(parsed.reset_after_ms))
  ) {
    throw new VaultIntegrityError(
      `Event envelope reset_after_ms invalid (${expectedKind}/${expectedId}/${filename})`
    );
  }
  if (parsed.field_timestamps !== undefined) {
    if (!isPlainObject(parsed.field_timestamps)) {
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
  return parsed as unknown as VaultEventEnvelope<T>;
}

function parseTranscript(
  raw: Buffer,
  platform: string,
  sessionId: string,
  filename: string
): TranscriptV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError(
      `Corrupted transcript payload JSON (${platform}/${sessionId}/${filename})`,
      { cause: err }
    );
  }
  if (!isPlainObject(parsed)) {
    throw new VaultIntegrityError(
      `Invalid transcript payload (${platform}/${sessionId}/${filename}): expected object`
    );
  }
  if (parsed.schema_ver !== 1) {
    throw new VaultIntegrityError(
      `Unsupported transcript schema_ver (${platform}/${sessionId}/${filename})`
    );
  }
  if (
    typeof parsed.source_platform !== "string" ||
    parsed.source_platform.trim().length === 0 ||
    typeof parsed.session_id !== "string" ||
    parsed.session_id.trim().length === 0 ||
    typeof parsed.started_at !== "string" ||
    !Array.isArray(parsed.messages) ||
    typeof parsed.digest !== "string"
  ) {
    throw new VaultIntegrityError(
      `Invalid transcript schema (${platform}/${sessionId}/${filename})`
    );
  }
  return parsed as unknown as TranscriptV1;
}

function compareRevision<T>(a: RevisionEntry<T>, b: RevisionEntry<T>): number {
  if (a.envelope.timestamp_ms !== b.envelope.timestamp_ms) {
    return a.envelope.timestamp_ms - b.envelope.timestamp_ms;
  }
  return compareLex(a.filename, b.filename);
}

function compareDetectedAt(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (aFinite !== bFinite) return aFinite ? 1 : -1;
  if (aFinite && aMs !== bMs) return aMs - bMs;
  return compareLex(a, b);
}

function pruneEventTimestamps(values: Set<number>): number[] {
  if (values.size === 0) return [];
  let horizon = -Infinity;
  for (const ts of values) {
    if (ts > horizon) horizon = ts;
  }
  const kept: number[] = [];
  for (const ts of values) {
    if (horizon - ts <= DAY_MS) {
      kept.push(ts);
    }
  }
  kept.sort((a, b) => a - b);
  return kept.length > WATCHER_HASH_LIMIT
    ? kept.slice(-WATCHER_HASH_LIMIT)
    : kept;
}

function reduceWatcherStateRevisions<T>(
  active: RevisionEntry<T>[],
  effectiveResetAfterMs: number | undefined
): VaultEventEnvelope<T> {
  const latest = active[active.length - 1];
  const latestData = latest.envelope.data as Record<string, unknown>;
  let maxTs = latest.envelope.timestamp_ms;
  for (const rev of active) {
    if (rev.envelope.timestamp_ms > maxTs) {
      maxTs = rev.envelope.timestamp_ms;
    }
  }

  const seenSet = new Set<string>();
  const ackedSet = new Set<string>();
  const actionTsSet = new Set<number>();
  const notificationTsSet = new Set<number>();
  const alertMap = new Map<string, Record<string, unknown>>();

  for (const rev of active) {
    if (!isPlainObject(rev.envelope.data)) continue;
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
        if (
          typeof ts === "number" &&
          Number.isFinite(ts) &&
          ts >= 0 &&
          ts <= maxTs
        ) {
          actionTsSet.add(ts);
        }
      }
    }
    if (Array.isArray(data.recent_notification_timestamps_ms)) {
      for (const ts of data.recent_notification_timestamps_ms) {
        if (
          typeof ts === "number" &&
          Number.isFinite(ts) &&
          ts >= 0 &&
          ts <= maxTs
        ) {
          notificationTsSet.add(ts);
        }
      }
    }
    if (Array.isArray(data.deferred_alerts)) {
      for (const alert of data.deferred_alerts) {
        if (
          !isPlainObject(alert) ||
          typeof alert.item_hash !== "string" ||
          typeof alert.detected_at !== "string"
        ) {
          continue;
        }
        const existing = alertMap.get(alert.item_hash);
        if (
          !existing ||
          compareDetectedAt(alert.detected_at, existing.detected_at as string) >= 0
        ) {
          alertMap.set(alert.item_hash, alert);
        }
      }
    }
  }

  const seenHashes = [...seenSet].slice(-WATCHER_HASH_LIMIT);
  const ackedDeferredHashes = [...ackedSet].slice(-WATCHER_HASH_LIMIT);
  const recentActionTimestampsMs = pruneEventTimestamps(actionTsSet);
  const recentNotificationTimestampsMs = pruneEventTimestamps(notificationTsSet);
  const deferredAlerts = [...alertMap.values()]
    .filter((alert) => !ackedSet.has(alert.item_hash as string))
    .sort((a, b) => {
      const cmp = compareDetectedAt(a.detected_at as string, b.detected_at as string);
      if (cmp !== 0) return cmp;
      return compareLex(a.item_hash as string, b.item_hash as string);
    })
    .slice(-WATCHER_DEFERRED_ALERT_LIMIT);

  const mergedData: Record<string, unknown> = {
    watcher_id: latestData.watcher_id,
    ...(latestData.last_checked_at !== undefined
      ? { last_checked_at: latestData.last_checked_at }
      : {}),
    last_status: latestData.last_status,
    seen_hashes: seenHashes,
    acked_deferred_hashes: ackedDeferredHashes,
    deferred_alerts: deferredAlerts,
    recent_action_timestamps_ms: recentActionTimestampsMs,
    recent_notification_timestamps_ms: recentNotificationTimestampsMs,
    ...(latestData.last_error !== undefined
      ? { last_error: latestData.last_error }
      : {}),
  };

  const merged: VaultEventEnvelope<T> = {
    id: latest.envelope.id,
    kind: "watcher_state",
    timestamp_ms: maxTs,
    schema_ver: SCHEMA_VER,
    data: mergedData as T,
  };
  if (effectiveResetAfterMs !== undefined) {
    merged.reset_after_ms = effectiveResetAfterMs;
  }
  return merged;
}

function reduceRevisions<T>(
  kind: RecordKind,
  revisions: RevisionEntry<T>[]
): VaultEventEnvelope<T> {
  const sorted = [...revisions].sort(compareRevision);
  let lastTombstoneIdx = -1;
  let maxResetAfterMs: number | undefined;

  for (let i = 0; i < sorted.length; i += 1) {
    const env = sorted[i].envelope;
    if (env.reset_after_ms !== undefined) {
      maxResetAfterMs =
        maxResetAfterMs === undefined
          ? env.reset_after_ms
          : Math.max(maxResetAfterMs, env.reset_after_ms);
    }
    if (env.tombstone === true) {
      lastTombstoneIdx = i;
      maxResetAfterMs =
        maxResetAfterMs === undefined
          ? env.timestamp_ms
          : Math.max(maxResetAfterMs, env.timestamp_ms);
    }
  }

  if (lastTombstoneIdx === sorted.length - 1) {
    const tombstone = sorted[lastTombstoneIdx].envelope;
    if (
      maxResetAfterMs !== undefined &&
      maxResetAfterMs > tombstone.timestamp_ms
    ) {
      return { ...tombstone, reset_after_ms: maxResetAfterMs };
    }
    return tombstone;
  }

  let candidates =
    lastTombstoneIdx >= 0 ? sorted.slice(lastTombstoneIdx + 1) : sorted;

  if (maxResetAfterMs !== undefined) {
    const epoch = maxResetAfterMs;
    candidates = candidates.filter(
      (rev) =>
        rev.envelope.timestamp_ms > epoch ||
        (rev.envelope.reset_after_ms === epoch &&
          rev.envelope.timestamp_ms === epoch)
    );
    if (candidates.length === 0) {
      const fallback =
        lastTombstoneIdx >= 0
          ? sorted[lastTombstoneIdx].envelope
          : sorted[sorted.length - 1].envelope;
      return fallback;
    }
  }

  let lastFullReplaceIdx = -1;
  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i].envelope.merge_fields === false) {
      lastFullReplaceIdx = i;
    }
  }

  const active =
    lastFullReplaceIdx >= 0
      ? candidates.slice(lastFullReplaceIdx)
      : candidates;

  let effectiveResetAfterMs = maxResetAfterMs;
  if (lastFullReplaceIdx >= 0) {
    const replaceTs = active[0].envelope.timestamp_ms;
    effectiveResetAfterMs =
      effectiveResetAfterMs === undefined
        ? replaceTs
        : Math.max(effectiveResetAfterMs, replaceTs);
  }

  const latest = active[active.length - 1];
  if (kind === "watcher_state" && isPlainObject(latest.envelope.data)) {
    return reduceWatcherStateRevisions(active, effectiveResetAfterMs);
  }
  const shouldMerge =
    latest.envelope.merge_fields === true ||
    (isFieldMergeKind(kind) && latest.envelope.merge_fields !== false);

  if (!shouldMerge || !isPlainObject(latest.envelope.data)) {
    if (effectiveResetAfterMs !== undefined) {
      return { ...latest.envelope, reset_after_ms: effectiveResetAfterMs };
    }
    return latest.envelope;
  }

  const mergedData: Record<string, unknown> = {};
  const mergedMeta = new Map<string, { ts: number; filename: string }>();
  let maxTs = latest.envelope.timestamp_ms;

  for (const rev of active) {
    if (!isPlainObject(rev.envelope.data)) continue;
    if (rev.envelope.timestamp_ms > maxTs) {
      maxTs = rev.envelope.timestamp_ms;
    }
    for (const [field, value] of Object.entries(rev.envelope.data)) {
      if (value === undefined || isUnsafeKey(field)) continue;
      const fieldTs =
        rev.envelope.field_timestamps &&
        Object.hasOwn(rev.envelope.field_timestamps, field)
          ? rev.envelope.field_timestamps[field]
          : rev.envelope.timestamp_ms;
      const prev = mergedMeta.get(field);
      if (
        !prev ||
        fieldTs > prev.ts ||
        (fieldTs === prev.ts && compareLex(rev.filename, prev.filename) > 0)
      ) {
        mergedData[field] = value;
        mergedMeta.set(field, { ts: fieldTs, filename: rev.filename });
      }
    }
  }

  const fieldTimestamps: Record<string, number> = {};
  for (const [field, meta] of mergedMeta.entries()) {
    fieldTimestamps[field] = meta.ts;
  }

  const merged: VaultEventEnvelope<T> = {
    id: latest.envelope.id,
    kind,
    timestamp_ms: maxTs,
    schema_ver: SCHEMA_VER,
    merge_fields: true,
    field_timestamps: fieldTimestamps,
    data: mergedData as T,
  };
  if (effectiveResetAfterMs !== undefined) {
    merged.reset_after_ms = effectiveResetAfterMs;
  }
  return merged;
}

export class VaultStore {
  private readonly vaultDir: string;
  private readonly eventsDir: string;
  private readonly transcriptsDir: string;
  private readonly key: Buffer;
  private manifest: VaultManifest | null = null;
  private initPromise: Promise<VaultManifest> | null = null;
  private lastTimestampMs = 0;
  private readonly cache = new Map<RecordKind, KindCacheEntry>();

  constructor(vaultDir: string, key: Buffer) {
    if (typeof vaultDir !== "string" || vaultDir.trim().length === 0) {
      throw new Error("vaultDir must be a non-empty string");
    }
    if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
      throw new Error(`Invalid master key length: expected ${KEY_BYTES} bytes`);
    }
    this.vaultDir = path.resolve(vaultDir);
    this.eventsDir = path.join(this.vaultDir, "events");
    this.transcriptsDir = path.join(this.vaultDir, "transcripts");
    this.key = Buffer.from(key);
  }

  async ensureInitialized(): Promise<VaultManifest> {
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

  async put<T>(
    kind: RecordKind,
    id: string,
    data: T,
    opts?: { mergeFields?: boolean; tombstone?: boolean }
  ): Promise<VaultEventEnvelope<T>> {
    assertRecordKind(kind);
    assertSafeSegment(id, "id");
    await this.ensureInitialized();

    const timestampMs = this.nextTimestampMs();
    const envelope: VaultEventEnvelope<T> = {
      id,
      kind,
      timestamp_ms: timestampMs,
      schema_ver: SCHEMA_VER,
      data,
    };

    if (opts?.tombstone) {
      envelope.tombstone = true;
    } else {
      const shouldMergeFields = opts?.mergeFields ?? isFieldMergeKind(kind);
      if (shouldMergeFields && isPlainObject(data)) {
        const fieldTimestamps: Record<string, number> = {};
        for (const [field, value] of Object.entries(data)) {
          if (value !== undefined && !isUnsafeKey(field)) {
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
      id,
    ]);

    const filename = makeRevisionFilename(timestampMs);
    const targetPath = path.join(recordDir, filename);
    const aad = `${id}|${kind}|${filename}|${SCHEMA_VER}`;
    const plaintext = Buffer.from(JSON.stringify(envelope), "utf8");
    const ciphertext = encryptEnvelope(this.key, plaintext, aad);
    await writeFileAtomic(targetPath, ciphertext);

    this.cache.delete(kind);
    return structuredClone(envelope);
  }

  async get<T>(
    kind: RecordKind,
    id: string
  ): Promise<VaultEventEnvelope<T> | null> {
    assertRecordKind(kind);
    assertSafeSegment(id, "id");
    await this.ensureInitialized();

    const recordDir = path.join(this.eventsDir, kind, id);
    assertInsideDir(this.eventsDir, recordDir);
    const cached = this.cache.get(kind);
    if (cached) {
      const currentFp = await this.fingerprintRecordWithRetry(recordDir, id);
      const cachedFp = cached.recordFingerprints.get(id);
      if (currentFp === null && cachedFp === undefined) {
        return null;
      }
      if (currentFp !== null && cachedFp === currentFp.fingerprint) {
        const found = cached.records.get(id);
        if (!found || found.tombstone === true) {
          return null;
        }
        return structuredClone(found) as VaultEventEnvelope<T>;
      }
      this.cache.delete(kind);
    }

    const found = await this.loadRecord<T>(kind, id, recordDir);
    if (!found || found.tombstone === true) {
      return null;
    }
    return structuredClone(found);
  }

  async list<T>(
    kind: RecordKind,
    opts?: { includeDeleted?: boolean }
  ): Promise<VaultEventEnvelope<T>[]> {
    assertRecordKind(kind);
    await this.ensureInitialized();

    const records = await this.loadKind(kind);
    const includeDeleted = opts?.includeDeleted === true;
    const results: VaultEventEnvelope<T>[] = [];
    for (const record of records.values()) {
      if (!includeDeleted && record.tombstone === true) continue;
      results.push(structuredClone(record) as VaultEventEnvelope<T>);
    }
    results.sort((a, b) => {
      if (a.timestamp_ms !== b.timestamp_ms) {
        return b.timestamp_ms - a.timestamp_ms;
      }
      return compareLex(a.id, b.id);
    });
    return results;
  }

  async getHistory<T>(
    kind: RecordKind,
    id: string
  ): Promise<VaultEventEnvelope<T>[]> {
    assertRecordKind(kind);
    assertSafeSegment(id, "id");
    await this.ensureInitialized();

    const recordDir = path.join(this.eventsDir, kind, id);
    assertInsideDir(this.eventsDir, recordDir);
    const revisions = await this.withConcurrentRetry(() =>
      this.readRecordRevisions<T>(kind, id, recordDir)
    );
    revisions.sort((a, b) => compareLex(a.filename, b.filename));
    return revisions.map((rev) => structuredClone(rev.envelope));
  }

  async putTranscriptChunk(
    platform: string,
    sessionId: string,
    chunk: TranscriptV1
  ): Promise<string> {
    assertSafeSegment(platform, "platform");
    assertSafeSegment(sessionId, "sessionId");
    await this.ensureInitialized();

    const sessionDir = await ensureSafeSubdir(this.vaultDir, this.transcriptsDir, [
      platform,
      sessionId,
    ]);

    const filename = makeRevisionFilename(this.nextTimestampMs());
    const targetPath = path.join(sessionDir, filename);
    const aad = `${platform}/${sessionId}|transcript|${filename}|${SCHEMA_VER}`;
    const plaintext = Buffer.from(JSON.stringify(chunk), "utf8");
    const ciphertext = encryptEnvelope(this.key, plaintext, aad);
    await writeFileAtomic(targetPath, ciphertext);
    return targetPath;
  }

  async listTranscripts(): Promise<TranscriptV1[]> {
    await this.ensureInitialized();

    let transcriptsReal: string;
    let platformEntries;
    try {
      transcriptsReal = await assertRealDir(
        this.transcriptsDir,
        await assertRealDir(this.vaultDir)
      );
      platformEntries = await readdir(this.transcriptsDir, {
        withFileTypes: true,
      });
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }

    const platforms = platformEntries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(compareLex);

    const results: TranscriptV1[] = [];
    for (const platform of platforms) {
      assertSafeSegment(platform, "platform");
      const platformDir = path.join(this.transcriptsDir, platform);
      assertInsideDir(this.transcriptsDir, platformDir);
      const platformReal = await assertRealDir(platformDir, transcriptsReal);
      const sessionEntries = await readdir(platformDir, { withFileTypes: true });
      const sessionIds = sessionEntries
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => entry.name)
        .sort(compareLex);

      for (const sessionId of sessionIds) {
        assertSafeSegment(sessionId, "sessionId");
        const sessionDir = path.join(platformDir, sessionId);
        assertInsideDir(this.transcriptsDir, sessionDir);
        const sessionReal = await assertRealDir(sessionDir, platformReal);
        const fileEntries = await readdir(sessionDir, { withFileTypes: true });
        const files = fileEntries
          .filter(
            (entry) =>
              (entry.isFile() || entry.isSymbolicLink()) &&
              entry.name.endsWith(".enc")
          )
          .map((entry) => entry.name)
          .sort(compareLex);

        for (const filename of files) {
          const fullPath = path.join(sessionDir, filename);
          const raw = await readFileNoSymlink(fullPath, sessionReal);
          const aad = `${platform}/${sessionId}|transcript|${filename}|${SCHEMA_VER}`;
          let plaintext: Buffer;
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

  async compact(
    minRevisions = 20
  ): Promise<{ compactedRecords: number; removedFiles: number }> {
    if (!Number.isSafeInteger(minRevisions) || minRevisions < 2) {
      throw new Error("minRevisions must be an integer >= 2");
    }
    await this.ensureInitialized();

    let compactedRecords = 0;
    let removedFiles = 0;

    for (const kind of RECORD_KINDS) {
      const kindDir = path.join(this.eventsDir, kind);
      let kindReal: string;
      let idEntries;
      try {
        const eventsReal = await assertRealDir(
          this.eventsDir,
          await assertRealDir(this.vaultDir)
        );
        kindReal = await assertRealDir(kindDir, eventsReal);
        idEntries = await readdir(kindDir, { withFileTypes: true });
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }

      let kindModified = false;
      const ids = idEntries
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => entry.name)
        .sort(compareLex);

      for (const id of ids) {
        assertSafeSegment(id, "id");
        const recordDir = path.join(kindDir, id);
        assertInsideDir(this.eventsDir, recordDir);
        await assertRealDir(recordDir, kindReal);
        const revisions = await this.withConcurrentRetry(() =>
          this.readRecordRevisions<unknown>(kind, id, recordDir)
        );
        if (revisions.length < minRevisions) continue;

        const existingNames = new Set(revisions.map((rev) => rev.filename));
        const snapshot = reduceRevisions(kind, revisions);

        let snapshotFilename: string;
        do {
          snapshotFilename = makeRevisionFilename(snapshot.timestamp_ms);
        } while (existingNames.has(snapshotFilename));

        const snapshotPath = path.join(recordDir, snapshotFilename);
        const aad = `${id}|${kind}|${snapshotFilename}|${SCHEMA_VER}`;
        const ciphertext = encryptEnvelope(
          this.key,
          Buffer.from(JSON.stringify(snapshot), "utf8"),
          aad
        );
        await writeFileAtomic(snapshotPath, ciphertext);

        for (const rev of revisions) {
          await unlink(path.join(recordDir, rev.filename));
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

  private async initialize(): Promise<VaultManifest> {
    const manifestPath = path.join(this.vaultDir, "manifest.json");
    const keycheckPath = path.join(this.vaultDir, "keycheck.enc");

    let vaultReal: string | null = null;
    try {
      vaultReal = await assertRealDir(this.vaultDir);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }

    const [manifestBytes, keycheckBytes] =
      vaultReal === null
        ? [null, null]
        : await Promise.all([
            readFileOrNull(manifestPath, vaultReal),
            readFileOrNull(keycheckPath, vaultReal),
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
      const manifest = parseManifest(manifestBytes);
      this.manifest = manifest;
      return manifest;
    }

    const [hasEvents, hasTranscripts] = await Promise.all([
      hasAnyEntries(this.eventsDir),
      hasAnyEntries(this.transcriptsDir),
    ]);
    if (hasEvents || hasTranscripts) {
      throw new VaultIntegrityError(
        "Vault metadata is missing for a non-empty vault directory"
      );
    }

    await mkdir(this.vaultDir, { recursive: true });
    const initializedVaultReal = await assertRealDir(this.vaultDir);
    try {
      await mkdir(this.eventsDir);
    } catch (err) {
      if (!isErrno(err, "EEXIST")) throw err;
    }
    try {
      await mkdir(this.transcriptsDir);
    } catch (err) {
      if (!isErrno(err, "EEXIST")) throw err;
    }
    await assertRealDir(this.eventsDir, initializedVaultReal);
    await assertRealDir(this.transcriptsDir, initializedVaultReal);

    const manifest: VaultManifest = {
      schema_ver: SCHEMA_VER,
      vault_id: randomUUID(),
      created_at: new Date().toISOString(),
      cipher: "aes-256-gcm",
    };

    await writeFileAtomic(keycheckPath, createKeyCheck(this.key));
    await writeFileAtomic(
      manifestPath,
      Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8")
    );
    this.manifest = manifest;
    return manifest;
  }

  private nextTimestampMs(): number {
    const now = Date.now();
    const ts = now > this.lastTimestampMs ? now : this.lastTimestampMs + 1;
    this.lastTimestampMs = ts;
    return ts;
  }

  private async withConcurrentRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        if (
          err instanceof ConcurrentModificationError &&
          attempt < MAX_CONCURRENT_RETRIES
        ) {
          continue;
        }
        throw err;
      }
    }
  }

  private async fingerprintRecord(
    recordDir: string,
    id: string
  ): Promise<RecordFingerprint | null> {
    let dirStat;
    let fileEntries;
    try {
      const eventsReal = await assertRealDir(
        this.eventsDir,
        await assertRealDir(this.vaultDir)
      );
      await assertRealDir(recordDir, eventsReal);
      [dirStat, fileEntries] = await Promise.all([
        lstat(recordDir, { bigint: true }),
        readdir(recordDir, { withFileTypes: true }),
      ]);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }

    const files = fileEntries
      .filter(
        (entry) =>
          (entry.isFile() || entry.isSymbolicLink()) &&
          entry.name.endsWith(".enc")
      )
      .map((entry) => entry.name)
      .sort(compareLex);

    const fileParts = await mapWithConcurrency(
      files,
      STAT_CONCURRENCY,
      async (file) => {
        try {
          const st = await lstat(path.join(recordDir, file), { bigint: true });
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new VaultIntegrityError(
              `Refusing symlink or non-regular file in vault: ${path.join(recordDir, file)}`
            );
          }
          return `${file}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        } catch (err) {
          if (isEnoent(err)) {
            throw new ConcurrentModificationError();
          }
          throw err;
        }
      }
    );

    return {
      fingerprint: `r:${id}:${dirStat.ino}:${dirStat.mtimeNs}:${dirStat.ctimeNs}:${files.length}[${fileParts.join(",")}]`,
      files,
    };
  }

  private async fingerprintRecordWithRetry(
    recordDir: string,
    id: string
  ): Promise<RecordFingerprint | null> {
    return this.withConcurrentRetry(() => this.fingerprintRecord(recordDir, id));
  }

  private async fingerprintKind(kindDir: string): Promise<{
    fingerprint: string;
    recordFingerprints: Map<string, string>;
    recordFiles: Map<string, string[]>;
  } | null> {
    let kindStat;
    let idEntries;
    try {
      const eventsReal = await assertRealDir(
        this.eventsDir,
        await assertRealDir(this.vaultDir)
      );
      await assertRealDir(kindDir, eventsReal);
      [kindStat, idEntries] = await Promise.all([
        lstat(kindDir, { bigint: true }),
        readdir(kindDir, { withFileTypes: true }),
      ]);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }

    const ids = idEntries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(compareLex);

    for (const id of ids) {
      assertSafeSegment(id, "id");
      assertInsideDir(this.eventsDir, path.join(kindDir, id));
    }

    const entries = await mapWithConcurrency(
      ids,
      STAT_CONCURRENCY,
      async (id) => {
        const recordDir = path.join(kindDir, id);
        const fp = await this.fingerprintRecordWithRetry(recordDir, id);
        return { id, fp };
      }
    );

    const recordFiles = new Map<string, string[]>();
    const recordFingerprints = new Map<string, string>();
    const parts: string[] = [
      `k:${kindStat.ino}:${kindStat.mtimeNs}:${kindStat.ctimeNs}:${entries.length}`,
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
      recordFiles,
    };
  }

  private async loadRecord<T>(
    kind: RecordKind,
    id: string,
    recordDir: string
  ): Promise<VaultEventEnvelope<T> | null> {
    return this.withConcurrentRetry(async () => {
      const revisions = await this.readRecordRevisions<T>(kind, id, recordDir);
      if (revisions.length === 0) {
        return null;
      }
      return reduceRevisions(kind, revisions);
    });
  }

  private async loadKind(
    kind: RecordKind
  ): Promise<Map<string, VaultEventEnvelope<unknown>>> {
    const kindDir = path.join(this.eventsDir, kind);
    return this.withConcurrentRetry(async () => {
      const snapshot = await this.fingerprintKind(kindDir);
      if (!snapshot) {
        this.cache.delete(kind);
        return new Map();
      }

      const cached = this.cache.get(kind);
      if (cached && cached.fingerprint === snapshot.fingerprint) {
        return cached.records;
      }

      const records = new Map<string, VaultEventEnvelope<unknown>>();
      for (const [id, files] of snapshot.recordFiles.entries()) {
        if (files.length === 0) continue;
        const recordDir = path.join(kindDir, id);
        const revisions = await this.readSpecificRevisions<unknown>(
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
        records,
      });
      return records;
    });
  }

  private async readRecordRevisions<T>(
    kind: RecordKind,
    id: string,
    recordDir: string
  ): Promise<RevisionEntry<T>[]> {
    let entries;
    try {
      const eventsReal = await assertRealDir(
        this.eventsDir,
        await assertRealDir(this.vaultDir)
      );
      await assertRealDir(recordDir, eventsReal);
      entries = await readdir(recordDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const files = entries
      .filter(
        (entry) =>
          (entry.isFile() || entry.isSymbolicLink()) &&
          entry.name.endsWith(".enc")
      )
      .map((entry) => entry.name)
      .sort(compareLex);
    return this.readSpecificRevisions<T>(kind, id, recordDir, files);
  }

  private async readSpecificRevisions<T>(
    kind: RecordKind,
    id: string,
    recordDir: string,
    files: string[]
  ): Promise<RevisionEntry<T>[]> {
    const eventsReal = await assertRealDir(
      this.eventsDir,
      await assertRealDir(this.vaultDir)
    );
    const recordReal = await assertRealDir(recordDir, eventsReal);
    const revisions: RevisionEntry<T>[] = [];
    for (const filename of files) {
      const fullPath = path.join(recordDir, filename);
      let raw: Buffer;
      try {
        raw = await readFileNoSymlink(fullPath, recordReal);
      } catch (err) {
        if (isEnoent(err)) {
          throw new ConcurrentModificationError();
        }
        throw err;
      }
      const aad = `${id}|${kind}|${filename}|${SCHEMA_VER}`;
      let plaintext: Buffer;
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
        envelope: parseEventEnvelope<T>(plaintext, kind, id, filename),
      });
    }
    return revisions;
  }
}
