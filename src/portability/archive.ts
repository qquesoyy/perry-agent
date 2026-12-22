import { createHash, randomBytes, scryptSync } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  RECORD_KINDS,
  type RecordKind,
  type TranscriptV1,
  type VaultEventEnvelope,
} from "../types.js";
import {
  DEFAULT_SCRYPT_PARAMS,
  decryptEnvelope,
  encryptEnvelope,
  type ScryptParams,
} from "../vault/crypto.js";
import { SCHEMA_VER, VaultIntegrityError, VaultStore } from "../vault/store.js";

const ARCHIVE_MAGIC = Buffer.from("PERRY1", "ascii");
const ARCHIVE_VERSION = 1;
const PREFIX_BYTES = 6 + 1 + 4; // magic (6) + version (1) + headerLen uint32BE (4)
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const MAX_SCRYPT_N = 262144;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;
const MAX_SCRYPT_WORK = 1048576 * 4;
const KEY_BYTES = 32;
const SALT_BYTES = 32;

const VALID_KINDS = new Set<string>(RECORD_KINDS);

interface ArchiveKdfHeader {
  v: 1;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
}

interface ArchiveRecordHistory {
  kind: RecordKind;
  id: string;
  revisions: VaultEventEnvelope<unknown>[];
}

interface PerryArchiveBundleV1 {
  schema_ver: 1;
  exported_at: string;
  source_vault_id: string;
  records: ArchiveRecordHistory[];
  transcripts: TranscriptV1[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function assertNonEmptyPassphrase(passphrase: string): void {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Archive passphrase must be a non-empty string");
  }
}

function assertKeyBuffer(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`Invalid vault key length: expected ${KEY_BYTES} bytes`);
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
    throw new VaultIntegrityError(`Invalid ${label}: unsafe path segment`);
  }
  return value;
}

function assertInsideDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedBase.endsWith(path.sep)
    ? resolvedBase
    : resolvedBase + path.sep;
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(prefix)) {
    throw new VaultIntegrityError("Resolved path escapes vault directory");
  }
}

function assertScryptParams(params: ScryptParams): void {
  const { N, r, p } = params;
  if (
    !Number.isSafeInteger(N) ||
    N < 2 ||
    N > MAX_SCRYPT_N ||
    (N & (N - 1)) !== 0
  ) {
    throw new VaultIntegrityError("Invalid archive scrypt parameter N");
  }
  if (!Number.isSafeInteger(r) || r < 1 || r > MAX_SCRYPT_R) {
    throw new VaultIntegrityError("Invalid archive scrypt parameter r");
  }
  if (!Number.isSafeInteger(p) || p < 1 || p > MAX_SCRYPT_P) {
    throw new VaultIntegrityError("Invalid archive scrypt parameter p");
  }
  const estimatedMem = 128 * r * (N + p + 2);
  if (estimatedMem > SCRYPT_MAXMEM) {
    throw new VaultIntegrityError(
      "Archive scrypt parameters exceed maximum allowed memory"
    );
  }
  if (N * r * p > MAX_SCRYPT_WORK) {
    throw new VaultIntegrityError(
      "Archive scrypt parameters exceed maximum allowed cost"
    );
  }
}

function parseKdfHeader(rawJson: string): ArchiveKdfHeader & { saltBytes: Buffer } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new VaultIntegrityError("Invalid archive KDF header JSON", {
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new VaultIntegrityError("Invalid archive KDF header: expected object");
  }
  if (parsed.v !== ARCHIVE_VERSION || parsed.kdf !== "scrypt") {
    throw new VaultIntegrityError("Unsupported archive KDF header version or KDF");
  }
  const params: ScryptParams = {
    N: parsed.N as number,
    r: parsed.r as number,
    p: parsed.p as number,
  };
  assertScryptParams(params);
  if (
    typeof parsed.salt !== "string" ||
    parsed.salt.length === 0 ||
    !/^[A-Za-z0-9_-]+$/.test(parsed.salt)
  ) {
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
    saltBytes,
  };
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

function makeDeterministicFilename(timestampMs: number, hashHex: string): string {
  const ts = String(Math.max(0, Math.trunc(timestampMs))).padStart(13, "0");
  return `${ts}-${hashHex.slice(0, 8)}.enc`;
}

function validateEnvelope(
  raw: unknown,
  expectedKind: RecordKind,
  expectedId: string
): VaultEventEnvelope<unknown> {
  if (!isPlainObject(raw)) {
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
  if (raw.tombstone !== undefined && typeof raw.tombstone !== "boolean") {
    throw new VaultIntegrityError("Invalid archive revision tombstone flag");
  }
  if (raw.merge_fields !== undefined && typeof raw.merge_fields !== "boolean") {
    throw new VaultIntegrityError("Invalid archive revision merge_fields flag");
  }
  if (
    raw.reset_after_ms !== undefined &&
    (typeof raw.reset_after_ms !== "number" || !Number.isFinite(raw.reset_after_ms))
  ) {
    throw new VaultIntegrityError("Invalid archive revision reset_after_ms");
  }
  if (raw.field_timestamps !== undefined) {
    if (!isPlainObject(raw.field_timestamps)) {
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
  return raw as unknown as VaultEventEnvelope<unknown>;
}

function validateTranscript(raw: unknown): TranscriptV1 {
  if (!isPlainObject(raw)) {
    throw new VaultIntegrityError("Invalid archive transcript entry");
  }
  if (raw.schema_ver !== 1) {
    throw new VaultIntegrityError("Unsupported archive transcript schema_ver");
  }
  if (
    typeof raw.source_platform !== "string" ||
    raw.source_platform.trim().length === 0 ||
    typeof raw.session_id !== "string" ||
    raw.session_id.trim().length === 0 ||
    typeof raw.started_at !== "string" ||
    !Array.isArray(raw.messages) ||
    !raw.messages.every(
      (m) =>
        isPlainObject(m) &&
        typeof m.role === "string" &&
        typeof m.text === "string"
    ) ||
    typeof raw.digest !== "string"
  ) {
    throw new VaultIntegrityError("Invalid archive transcript schema");
  }
  assertSafeSegment(raw.source_platform, "transcript source_platform");
  return raw as unknown as TranscriptV1;
}

function parseBundle(raw: Buffer): PerryArchiveBundleV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new VaultIntegrityError("Corrupted archive bundle JSON", { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw new VaultIntegrityError("Invalid archive bundle: expected object");
  }
  if (parsed.schema_ver !== 1) {
    throw new VaultIntegrityError(
      `Unsupported archive bundle schema_ver: ${String(parsed.schema_ver)}`
    );
  }
  if (
    typeof parsed.exported_at !== "string" ||
    typeof parsed.source_vault_id !== "string" ||
    !Array.isArray(parsed.records) ||
    !Array.isArray(parsed.transcripts)
  ) {
    throw new VaultIntegrityError("Invalid archive bundle structure");
  }

  const records: ArchiveRecordHistory[] = [];
  for (const entry of parsed.records) {
    if (!isPlainObject(entry)) {
      throw new VaultIntegrityError("Invalid archive record entry");
    }
    if (typeof entry.kind !== "string" || !VALID_KINDS.has(entry.kind)) {
      throw new VaultIntegrityError(`Invalid archive record kind: ${String(entry.kind)}`);
    }
    const kind = entry.kind as RecordKind;
    if (typeof entry.id !== "string") {
      throw new VaultIntegrityError("Invalid archive record id: expected string");
    }
    const id = assertSafeSegment(entry.id, "archive record id");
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
    transcripts,
  };
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

async function assertRealDir(dirPath: string, baseReal?: string): Promise<string> {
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

async function assertSourceVaultExists(vaultDir: string): Promise<void> {
  const resolved = path.resolve(vaultDir);
  const manifestPath = path.join(resolved, "manifest.json");
  const keycheckPath = path.join(resolved, "keycheck.enc");
  try {
    const vaultReal = await assertRealDir(resolved);
    for (const filePath of [manifestPath, keycheckPath]) {
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new VaultIntegrityError(
          `Refusing symlink or non-regular file in source vault: ${filePath}`
        );
      }
      const realFile = await realpath(filePath);
      if (path.dirname(realFile) !== vaultReal) {
        throw new VaultIntegrityError(
          `Source vault file escapes vault directory: ${filePath}`
        );
      }
      await readFile(filePath);
    }
  } catch (err) {
    if (isEnoent(err)) {
      throw new VaultIntegrityError(
        "Source vault is missing manifest.json or keycheck.enc",
        { cause: err }
      );
    }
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

async function chooseAvailableFilename(
  dir: string,
  timestampMs: number,
  hashHex: string
): Promise<string> {
  const primary = makeDeterministicFilename(timestampMs, hashHex);
  const existingNames = new Set(await readdir(dir));
  if (!existingNames.has(primary)) return primary;
  const ts = String(Math.max(0, Math.trunc(timestampMs))).padStart(13, "0");
  for (let i = 0; i < hashHex.length - 8; i += 1) {
    const candidate = `${ts}-${hashHex.slice(0, 8 + i + 1)}.enc`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${ts}-${randomBytes(8).toString("hex")}.enc`;
}

export async function exportEncryptedArchive(
  vaultDir: string,
  vaultKey: Buffer,
  exportPassphrase: string,
  outPath: string
): Promise<{ recordCount: number; transcriptCount: number; bytes: number }> {
  assertKeyBuffer(vaultKey);
  assertNonEmptyPassphrase(exportPassphrase);
  if (typeof outPath !== "string" || outPath.trim().length === 0) {
    throw new Error("outPath must be a non-empty string");
  }

  await assertSourceVaultExists(vaultDir);
  const store = new VaultStore(vaultDir, vaultKey);
  const manifest = await store.ensureInitialized();

  const records: ArchiveRecordHistory[] = [];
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
  const bundle: PerryArchiveBundleV1 = {
    schema_ver: 1,
    exported_at: new Date().toISOString(),
    source_vault_id: manifest.vault_id,
    records,
    transcripts,
  };

  const compressed = gzipSync(Buffer.from(JSON.stringify(bundle), "utf8"));
  const salt = randomBytes(SALT_BYTES);
  const header: ArchiveKdfHeader = {
    v: ARCHIVE_VERSION,
    kdf: "scrypt",
    N: DEFAULT_SCRYPT_PARAMS.N,
    r: DEFAULT_SCRYPT_PARAMS.r,
    p: DEFAULT_SCRYPT_PARAMS.p,
    salt: salt.toString("base64url"),
  };
  const headerJson = JSON.stringify(header);
  const headerBuf = Buffer.from(headerJson, "utf8");
  const versionBuf = Buffer.from([ARCHIVE_VERSION]);
  const headerLenBuf = Buffer.allocUnsafe(4);
  headerLenBuf.writeUInt32BE(headerBuf.length, 0);
  const aad = `PERRY1|${ARCHIVE_VERSION}|${headerJson}`;

  const kek = scryptSync(exportPassphrase, salt, KEY_BYTES, {
    N: header.N,
    r: header.r,
    p: header.p,
    maxmem: SCRYPT_MAXMEM,
  });
  let archiveBytes: Buffer;
  try {
    const envelope = encryptEnvelope(kek, compressed, aad);
    archiveBytes = Buffer.concat([
      ARCHIVE_MAGIC,
      versionBuf,
      headerLenBuf,
      headerBuf,
      envelope,
    ]);
  } finally {
    kek.fill(0);
  }

  const resolvedOut = path.resolve(outPath);
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await writeFileAtomic(resolvedOut, archiveBytes);

  return {
    recordCount: records.length,
    transcriptCount: transcripts.length,
    bytes: archiveBytes.length,
  };
}

export async function importEncryptedArchive(
  archivePath: string,
  exportPassphrase: string,
  targetVaultDir: string,
  targetVaultKey: Buffer,
  opts?: { mode?: "restore" | "merge" }
): Promise<{ importedRecords: number; importedTranscripts: number }> {
  assertKeyBuffer(targetVaultKey);
  assertNonEmptyPassphrase(exportPassphrase);
  const mode = opts?.mode ?? "restore";
  if (mode !== "restore" && mode !== "merge") {
    throw new Error(`Invalid archive import mode: ${String(mode)}`);
  }

  const raw = await readFile(archivePath);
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
  if (
    headerLen === 0 ||
    headerLen > MAX_HEADER_BYTES ||
    PREFIX_BYTES + headerLen >= raw.length
  ) {
    throw new VaultIntegrityError("Invalid archive: bad KDF header length");
  }

  const headerJson = raw
    .subarray(PREFIX_BYTES, PREFIX_BYTES + headerLen)
    .toString("utf8");
  const header = parseKdfHeader(headerJson);
  const envelope = raw.subarray(PREFIX_BYTES + headerLen);
  const aad = `PERRY1|${ARCHIVE_VERSION}|${headerJson}`;

  let kek: Buffer;
  try {
    kek = scryptSync(exportPassphrase, header.saltBytes, KEY_BYTES, {
      N: header.N,
      r: header.r,
      p: header.p,
      maxmem: SCRYPT_MAXMEM,
    });
  } catch (err) {
    throw new VaultIntegrityError("Archive key derivation failed", {
      cause: err,
    });
  }
  let compressed: Buffer;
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

  let decompressed: Buffer;
  try {
    decompressed = gunzipSync(compressed, {
      maxOutputLength: MAX_DECOMPRESSED_BYTES,
    });
  } catch (err) {
    throw new VaultIntegrityError("Archive decompression failed or exceeded limit", {
      cause: err,
    });
  }

  const bundle = parseBundle(decompressed);
  const resolvedVaultDir = path.resolve(targetVaultDir);
  const eventsDir = path.join(resolvedVaultDir, "events");
  const transcriptsDir = path.join(resolvedVaultDir, "transcripts");

  if (mode === "restore") {
    const [hasEvents, hasTranscripts] = await Promise.all([
      hasAnyEntries(eventsDir),
      hasAnyEntries(transcriptsDir),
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

    const recordDir = path.join(eventsDir, record.kind, record.id);
    assertInsideDir(eventsDir, recordDir);
    let wroteAny = false;

    for (const rev of record.revisions) {
      const hashHex = sha256Hex(canonicalJson(rev));
      if (existingHashes.has(hashHex)) continue;
      await ensureSafeSubdir(resolvedVaultDir, eventsDir, [
        record.kind,
        record.id,
      ]);
      const filename = await chooseAvailableFilename(
        recordDir,
        rev.timestamp_ms,
        hashHex
      );
      const targetPath = path.join(recordDir, filename);
      const revAad = `${record.id}|${record.kind}|${filename}|${SCHEMA_VER}`;
      const ciphertext = encryptEnvelope(
        targetVaultKey,
        Buffer.from(JSON.stringify(rev), "utf8"),
        revAad
      );
      await writeFileAtomic(targetPath, ciphertext);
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
    const sessionDir = await ensureSafeSubdir(resolvedVaultDir, transcriptsDir, [
      platform,
      opaqueSessionId,
    ]);

    const parsedTs = Date.parse(transcript.started_at);
    const tsMs = Number.isFinite(parsedTs) && parsedTs >= 0 ? parsedTs : 0;
    const filename = await chooseAvailableFilename(sessionDir, tsMs, hashHex);
    const targetPath = path.join(sessionDir, filename);
    const chunkAad = `${platform}/${opaqueSessionId}|transcript|${filename}|${SCHEMA_VER}`;
    const ciphertext = encryptEnvelope(
      targetVaultKey,
      Buffer.from(JSON.stringify(transcript), "utf8"),
      chunkAad
    );
    await writeFileAtomic(targetPath, ciphertext);
    existingTranscriptHashes.add(hashHex);
    importedTranscripts += 1;
  }

  return { importedRecords, importedTranscripts };
}
