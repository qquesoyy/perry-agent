import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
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

async function readFileOrNull(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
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
    fh = await open(tmpPath, "w", 0o600);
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
        rev.envelope.field_timestamps?.[field] ?? rev.envelope.timestamp_ms;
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

    const recordDir = path.join(this.eventsDir, kind, id);
    assertInsideDir(this.eventsDir, recordDir);
    await mkdir(recordDir, { recursive: true });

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

    const sessionDir = path.join(this.transcriptsDir, platform, sessionId);
    assertInsideDir(this.transcriptsDir, sessionDir);
    await mkdir(sessionDir, { recursive: true });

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

    let platformEntries;
    try {
      platformEntries = await readdir(this.transcriptsDir, {
        withFileTypes: true,
      });
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }

    const platforms = platformEntries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareLex);

    const results: TranscriptV1[] = [];
    for (const platform of platforms) {
      assertSafeSegment(platform, "platform");
      const platformDir = path.join(this.transcriptsDir, platform);
      assertInsideDir(this.transcriptsDir, platformDir);
      const sessionEntries = await readdir(platformDir, { withFileTypes: true });
      const sessionIds = sessionEntries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareLex);

      for (const sessionId of sessionIds) {
        assertSafeSegment(sessionId, "sessionId");
        const sessionDir = path.join(platformDir, sessionId);
        assertInsideDir(this.transcriptsDir, sessionDir);
        const fileEntries = await readdir(sessionDir, { withFileTypes: true });
        const files = fileEntries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".enc"))
          .map((entry) => entry.name)
          .sort(compareLex);

        for (const filename of files) {
          const fullPath = path.join(sessionDir, filename);
          const raw = await readFile(fullPath);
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
      let idEntries;
      try {
        idEntries = await readdir(kindDir, { withFileTypes: true });
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }

      let kindModified = false;
      const ids = idEntries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareLex);

      for (const id of ids) {
        assertSafeSegment(id, "id");
        const recordDir = path.join(kindDir, id);
        assertInsideDir(this.eventsDir, recordDir);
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

    const [manifestBytes, keycheckBytes] = await Promise.all([
      readFileOrNull(manifestPath),
      readFileOrNull(keycheckPath),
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

    await mkdir(this.eventsDir, { recursive: true });
    await mkdir(this.transcriptsDir, { recursive: true });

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
      [dirStat, fileEntries] = await Promise.all([
        stat(recordDir, { bigint: true }),
        readdir(recordDir, { withFileTypes: true }),
      ]);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }

    const files = fileEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".enc"))
      .map((entry) => entry.name)
      .sort(compareLex);

    const fileParts = await mapWithConcurrency(
      files,
      STAT_CONCURRENCY,
      async (file) => {
        try {
          const st = await stat(path.join(recordDir, file), { bigint: true });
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
      [kindStat, idEntries] = await Promise.all([
        stat(kindDir, { bigint: true }),
        readdir(kindDir, { withFileTypes: true }),
      ]);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }

    const ids = idEntries
      .filter((entry) => entry.isDirectory())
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
      entries = await readdir(recordDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".enc"))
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
    const revisions: RevisionEntry<T>[] = [];
    for (const filename of files) {
      const fullPath = path.join(recordDir, filename);
      let raw: Buffer;
      try {
        raw = await readFile(fullPath);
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
