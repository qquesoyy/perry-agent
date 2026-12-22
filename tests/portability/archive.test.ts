import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  exportEncryptedArchive,
  importEncryptedArchive,
} from "../../src/portability/archive.js";
import type { MemoryData, TaskData, TranscriptV1 } from "../../src/types.js";
import {
  encryptEnvelope,
  generateMasterKey,
  parseMasterKey,
} from "../../src/vault/crypto.js";
import {
  VaultIntegrityError,
  VaultKeyMismatchError,
  VaultStore,
} from "../../src/vault/store.js";

function buildSyntheticArchive(
  passphrase: string,
  payload: Buffer,
  opts?: { N?: number; r?: number; p?: number; headerOverride?: Record<string, unknown>; skipGzip?: boolean }
): Buffer {
  const N = opts?.N ?? 16384;
  const r = opts?.r ?? 8;
  const p = opts?.p ?? 1;
  const salt = randomBytes(32);
  const header = opts?.headerOverride ?? {
    v: 1,
    kdf: "scrypt",
    N,
    r,
    p,
    salt: salt.toString("base64url"),
  };
  const headerJson = JSON.stringify(header);
  const headerBuf = Buffer.from(headerJson, "utf8");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);
  const body = opts?.skipGzip ? payload : gzipSync(payload);
  const kek = scryptSync(passphrase, salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 });
  try {
    const aad = `PERRY1|1|${headerJson}`;
    const envelope = encryptEnvelope(kek, body, aad);
    return Buffer.concat([Buffer.from("PERRY1", "ascii"), Buffer.from([1]), lenBuf, headerBuf, envelope]);
  } finally {
    kek.fill(0);
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test("PERRY1 archive round-trips records, histories, tombstones & transcripts across different vault keys with zero plaintext", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-archive-test-"));
  try {
    const sourceVaultDir = path.join(tmp, "source-vault");
    const targetVaultDir = path.join(tmp, "target-vault");
    const archivePath = path.join(tmp, "backup.perry");
    const sourceKeyStr = generateMasterKey();
    const sourceKey = parseMasterKey(sourceKeyStr);
    const targetKey = parseMasterKey(generateMasterKey());
    const passphrase = "transfer-passphrase-correct-horse-battery";

    const sourceStore = new VaultStore(sourceVaultDir, sourceKey);
    const mem = await sourceStore.put<MemoryData>("memory", "11111111-1111-4111-8111-111111111111", {
      topic: "allergies",
      content: "HighlyConfidentialPeanutAllergy",
      tags: ["health"],
    });
    const taskId = "22222222-2222-4222-8222-222222222222";
    await sourceStore.put<TaskData>("task", taskId, {
      title: "BookDentistAppointment",
      status: "open",
      priority: "high",
    });
    await sourceStore.put<TaskData>("task", taskId, {
      title: "BookDentistAppointment",
      status: "completed",
      priority: "high",
      completed_at: "2026-12-22T12:00:00Z",
    });
    const deletedId = "33333333-3333-4333-8333-333333333333";
    await sourceStore.put<MemoryData>("memory", deletedId, {
      topic: "temp-note",
      content: "DeletedTempNoteSecret",
    });
    await sourceStore.put<MemoryData>(
      "memory",
      deletedId,
      { topic: "temp-note", content: "" },
      { tombstone: true }
    );
    await sourceStore.put("profile", "default", {
      assistant_name: "Perry",
      language: "en",
    });
    await sourceStore.put("profile", "default", {
      timezone: "Europe/Moscow",
    });

    const transcript: TranscriptV1 = {
      schema_ver: 1,
      source_platform: "claude",
      session_id: "sess-export-1",
      workspace: "/Users/alice/my-perry",
      started_at: "2026-12-22T08:00:00.000Z",
      ended_at: "2026-12-22T08:05:00.000Z",
      messages: [
        { role: "user", text: "SuperSecretTranscriptPhrase" },
        { role: "assistant", text: "Saved it.", tool_summary: "perry_memory" },
      ],
      digest: "SuperSecretTranscriptPhrase",
      is_perry_session: true,
    };
    await sourceStore.putTranscriptChunk("claude", "a".repeat(32), transcript);

    // Wrong vaultKey on export must fail via keycheck.enc
    await assert.rejects(() =>
      exportEncryptedArchive(sourceVaultDir, targetKey, passphrase, archivePath)
    );

    const exported = await exportEncryptedArchive(
      sourceVaultDir,
      sourceKey,
      passphrase,
      archivePath
    );
    assert.equal(exported.recordCount, 4);
    assert.equal(exported.transcriptCount, 1);

    const raw = await readFile(archivePath);
    assert.equal(exported.bytes, raw.length);
    assert.equal(raw.subarray(0, 6).toString("ascii"), "PERRY1");
    assert.equal(raw[6], 1);
    const headerLen = raw.readUInt32BE(7);
    assert.ok(headerLen > 0 && headerLen < 4096);
    const header = JSON.parse(raw.subarray(11, 11 + headerLen).toString("utf8"));
    assert.equal(header.kdf, "scrypt");
    assert.equal(header.N, 131072);
    assert.equal(header.r, 8);
    assert.equal(header.p, 1);

    // File permissions 0600 on POSIX
    const st = await stat(archivePath);
    assert.equal(st.mode & 0o777, 0o600);

    // Zero plaintext in archive file
    const rawStr = raw.toString("latin1");
    assert.equal(rawStr.includes("HighlyConfidentialPeanutAllergy"), false);
    assert.equal(rawStr.includes("BookDentistAppointment"), false);
    assert.equal(rawStr.includes("SuperSecretTranscriptPhrase"), false);
    assert.equal(rawStr.includes("DeletedTempNoteSecret"), false);
    assert.equal(rawStr.includes(sourceKeyStr), false);

    // Wrong passphrase or flipped byte throws integrity error
    await assert.rejects(() =>
      importEncryptedArchive(archivePath, "wrong-passphrase", targetVaultDir, targetKey)
    );
    const tamperedPath = path.join(tmp, "tampered.perry");
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 1] ^= 0x55;
    await writeFile(tamperedPath, tampered);
    await assert.rejects(() =>
      importEncryptedArchive(tamperedPath, passphrase, targetVaultDir, targetKey)
    );

    // Import into fresh vault with a DIFFERENT master key
    const imported = await importEncryptedArchive(
      archivePath,
      passphrase,
      targetVaultDir,
      targetKey,
      { mode: "restore" }
    );
    assert.equal(imported.importedRecords, 4);
    assert.equal(imported.importedTranscripts, 1);

    const targetStore = new VaultStore(targetVaultDir, targetKey);
    const gotMem = await targetStore.get<MemoryData>("memory", mem.id);
    assert.equal(gotMem?.data.content, "HighlyConfidentialPeanutAllergy");

    const taskHistory = await targetStore.getHistory<TaskData>("task", taskId);
    assert.equal(taskHistory.length, 2);
    const gotTask = await targetStore.get<TaskData>("task", taskId);
    assert.equal(gotTask?.data.status, "completed");

    // Tombstone preserved
    assert.equal(await targetStore.get("memory", deletedId), null);
    const deletedHistory = await targetStore.getHistory("memory", deletedId);
    assert.equal(deletedHistory.length, 2);
    assert.equal(deletedHistory[1].tombstone, true);

    // Field-merge profile preserved
    const profile = await targetStore.get<Record<string, unknown>>("profile", "default");
    assert.equal(profile?.data.assistant_name, "Perry");
    assert.equal(profile?.data.timezone, "Europe/Moscow");

    const transcripts = await targetStore.listTranscripts();
    assert.equal(transcripts.length, 1);
    assert.equal(transcripts[0].digest, "SuperSecretTranscriptPhrase");

    // Restore into non-empty vault MUST fail
    await assert.rejects(() =>
      importEncryptedArchive(archivePath, passphrase, targetVaultDir, targetKey, {
        mode: "restore",
      })
    );

    // Re-import with mode: "merge" MUST be strictly idempotent
    const mergedAgain = await importEncryptedArchive(
      archivePath,
      passphrase,
      targetVaultDir,
      targetKey,
      { mode: "merge" }
    );
    assert.equal(mergedAgain.importedRecords, 0);
    assert.equal(mergedAgain.importedTranscripts, 0);
    assert.equal((await targetStore.getHistory<TaskData>("task", taskId)).length, 2);
    assert.equal((await targetStore.listTranscripts()).length, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("archive rejects bad magic, bad version, oversized headerLen, and empty passphrase", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-archive-bad-"));
  try {
    const key = parseMasterKey(generateMasterKey());
    const vaultDir = path.join(tmp, "vault");
    const targetDir = path.join(tmp, "target");
    const badPath = path.join(tmp, "bad.perry");

    // Empty passphrase
    await assert.rejects(() =>
      exportEncryptedArchive(vaultDir, key, "", path.join(tmp, "out.perry"))
    );
    await assert.rejects(() =>
      importEncryptedArchive(badPath, "", targetDir, key)
    );

    // Bad magic
    await writeFile(badPath, Buffer.from("NOTPRY\x01\x00\x00\x00\x02{}123456789012345678901234567890"));
    await assert.rejects(
      () => importEncryptedArchive(badPath, "pass", targetDir, key),
      /magic|PERRY1/i
    );

    // Bad version
    await writeFile(badPath, Buffer.from("PERRY1\x02\x00\x00\x00\x02{}123456789012345678901234567890"));
    await assert.rejects(
      () => importEncryptedArchive(badPath, "pass", targetDir, key),
      /version/i
    );

    // Oversized headerLen rejected before scrypt
    const bigHeader = Buffer.alloc(128);
    bigHeader.write("PERRY1", 0, "ascii");
    bigHeader[6] = 1;
    bigHeader.writeUInt32BE(1024 * 1024, 7);
    await writeFile(badPath, bigHeader);
    await assert.rejects(
      () => importEncryptedArchive(badPath, "pass", targetDir, key),
      /header/i
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("archive mode merge adds new revision and transcript without duplicating existing items", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-archive-merge-"));
  try {
    const srcDir = path.join(tmp, "src");
    const dstDir = path.join(tmp, "dst");
    const archivePath = path.join(tmp, "merge.perry");
    const srcKey = parseMasterKey(generateMasterKey());
    const dstKey = parseMasterKey(generateMasterKey());
    const pass = "merge-passphrase-123";

    const srcStore = new VaultStore(srcDir, srcKey);
    const taskId = "44444444-4444-4444-8444-444444444444";
    const rev1 = await srcStore.put<TaskData>("task", taskId, {
      title: "Renew passport",
      status: "open",
    });

    const t1: TranscriptV1 = {
      schema_ver: 1,
      source_platform: "claude",
      session_id: "sess-1",
      started_at: "2026-12-22T08:00:00.000Z",
      messages: [{ role: "user", text: "Existing transcript" }],
      digest: "Existing transcript",
    };
    const t2: TranscriptV1 = {
      schema_ver: 1,
      source_platform: "codex",
      session_id: "sess-2",
      started_at: "2026-12-22T09:00:00.000Z",
      messages: [{ role: "user", text: "New transcript from another device" }],
      digest: "New transcript from another device",
    };
    await srcStore.putTranscriptChunk("claude", "b".repeat(32), t1);

    // Seed target vault with rev1 + t1 via initial restore.
    await exportEncryptedArchive(srcDir, srcKey, pass, archivePath);
    await importEncryptedArchive(archivePath, pass, dstDir, dstKey, { mode: "restore" });

    // Add a new revision, a brand-new record, and a new transcript to source vault.
    await srcStore.put<TaskData>("task", taskId, {
      title: "Renew passport",
      status: "completed",
      completed_at: "2026-12-22T10:00:00Z",
    });
    const memId = "55555555-5555-4555-8555-555555555555";
    await srcStore.put<MemoryData>("memory", memId, {
      topic: "travel",
      content: "Prefers aisle seat",
    });
    await srcStore.putTranscriptChunk("codex", "c".repeat(32), t2);

    await exportEncryptedArchive(srcDir, srcKey, pass, archivePath);
    const merged = await importEncryptedArchive(archivePath, pass, dstDir, dstKey, {
      mode: "merge",
    });
    // taskId (1 new rev) + memId (new record); t1 skipped, t2 imported.
    assert.deepEqual(merged, { importedRecords: 2, importedTranscripts: 1 });

    const dstStore = new VaultStore(dstDir, dstKey);
    const hist = await dstStore.getHistory<TaskData>("task", taskId);
    assert.equal(hist.length, 2);
    assert.equal(hist[0].timestamp_ms, rev1.timestamp_ms);
    assert.equal((await dstStore.get<TaskData>("task", taskId))?.data.status, "completed");
    assert.equal((await dstStore.get<MemoryData>("memory", memId))?.data.content, "Prefers aisle seat");
    assert.equal((await dstStore.listTranscripts()).length, 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("archive enforces AAD on KDF header, scrypt bounds, gzip/JSON/schema validation, and vault key checks", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-archive-strict-"));
  try {
    const key = parseMasterKey(generateMasterKey());
    const wrongKey = parseMasterKey(generateMasterKey());
    const pass = "strict-passphrase-123";
    const missingVault = path.join(tmp, "does-not-exist");
    const targetDir = path.join(tmp, "target");
    const archivePath = path.join(tmp, "synthetic.perry");

    // Export from non-existent vaultDir must fail without creating it.
    await assert.rejects(
      () => exportEncryptedArchive(missingVault, key, pass, path.join(tmp, "out.perry")),
      VaultIntegrityError
    );
    assert.equal(await pathExists(missingVault), false);

    // Tampered KDF header JSON with identical N/r/p/salt (proves AAD binding).
    const validBundle = Buffer.from(
      JSON.stringify({
        schema_ver: 1,
        exported_at: "2026-12-22T00:00:00.000Z",
        source_vault_id: "v-1",
        records: [],
        transcripts: [],
      }),
      "utf8"
    );
    const okArchive = buildSyntheticArchive(pass, validBundle);
    const origHeaderLen = okArchive.readUInt32BE(7);
    const origHeaderJson = okArchive.subarray(11, 11 + origHeaderLen).toString("utf8");
    const reformattedHeader = Buffer.from(`${origHeaderJson} `, "utf8");
    const newLen = Buffer.allocUnsafe(4);
    newLen.writeUInt32BE(reformattedHeader.length, 0);
    const aadTampered = Buffer.concat([
      okArchive.subarray(0, 7),
      newLen,
      reformattedHeader,
      okArchive.subarray(11 + origHeaderLen),
    ]);
    await writeFile(archivePath, aadTampered);
    await assert.rejects(
      () => importEncryptedArchive(archivePath, pass, targetDir, key),
      VaultIntegrityError
    );

    // Invalid scrypt params (non-power-of-two N, exceeds maxmem, exceeds cost limit).
    const badScryptHeaders = [
      { v: 1, kdf: "scrypt", N: 1000, r: 8, p: 1, salt: randomBytes(32).toString("base64url") },
      { v: 1, kdf: "scrypt", N: 262144, r: 16, p: 1, salt: randomBytes(32).toString("base64url") },
      { v: 1, kdf: "scrypt", N: 262144, r: 8, p: 4, salt: randomBytes(32).toString("base64url") },
    ];
    for (const hdr of badScryptHeaders) {
      const hdrBuf = Buffer.from(JSON.stringify(hdr), "utf8");
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32BE(hdrBuf.length, 0);
      await writeFile(
        archivePath,
        Buffer.concat([Buffer.from("PERRY1", "ascii"), Buffer.from([1]), lenBuf, hdrBuf, Buffer.alloc(40)])
      );
      await assert.rejects(
        () => importEncryptedArchive(archivePath, pass, targetDir, key),
        VaultIntegrityError
      );
    }

    // Corrupt gzip payload.
    await writeFile(
      archivePath,
      buildSyntheticArchive(pass, Buffer.from("not-valid-gzip"), { skipGzip: true })
    );
    await assert.rejects(
      () => importEncryptedArchive(archivePath, pass, targetDir, key),
      VaultIntegrityError
    );

    // Corrupt JSON bundle inside valid gzip.
    await writeFile(archivePath, buildSyntheticArchive(pass, Buffer.from("{broken-json")));
    await assert.rejects(
      () => importEncryptedArchive(archivePath, pass, targetDir, key),
      VaultIntegrityError
    );

    // Invalid kind, unsafe id, and non-string id inside valid gzipped JSON bundle.
    const invalidBundles = [
      { kind: "not_a_kind", id: "abc", revisions: [] },
      { kind: "task", id: "../evil", revisions: [] },
      { kind: "task", id: 123, revisions: [] },
    ];
    for (const rec of invalidBundles) {
      const payload = Buffer.from(
        JSON.stringify({
          schema_ver: 1,
          exported_at: "2026-12-22T00:00:00.000Z",
          source_vault_id: "v-1",
          records: [rec],
          transcripts: [],
        })
      );
      await writeFile(archivePath, buildSyntheticArchive(pass, payload));
      await assert.rejects(
        () => importEncryptedArchive(archivePath, pass, targetDir, key),
        VaultIntegrityError
      );
    }

    // Valid import into initialized target vault with a DIFFERENT key must throw VaultKeyMismatchError.
    const initializedTarget = path.join(tmp, "init-target");
    const initStore = new VaultStore(initializedTarget, key);
    await initStore.ensureInitialized();
    await writeFile(archivePath, okArchive);
    await assert.rejects(
      () =>
        importEncryptedArchive(archivePath, pass, initializedTarget, wrongKey, {
          mode: "merge",
        }),
      VaultKeyMismatchError
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("archive export and import reject symlinked vault metadata and directories", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-archive-sym-"));
  try {
    const srcVault = path.join(tmp, "src-vault");
    const dstVault = path.join(tmp, "dst-vault");
    const outsideDir = path.join(tmp, "outside");
    const outsideFile = path.join(tmp, "outside.json");
    const archivePath = path.join(tmp, "valid.perry");
    const key = parseMasterKey(generateMasterKey());
    const pass = "sym-pass-12345";

    await mkdir(outsideDir, { recursive: true });
    await writeFile(outsideFile, "{}");

    const srcStore = new VaultStore(srcVault, key);
    await srcStore.put("task", "11111111-1111-4111-8111-111111111111", {
      title: "Safe task",
      status: "open",
    });
    await exportEncryptedArchive(srcVault, key, pass, archivePath);

    // Replace manifest.json with symlink -> export must reject
    await rm(path.join(srcVault, "manifest.json"));
    await symlink(outsideFile, path.join(srcVault, "manifest.json"));
    await assert.rejects(
      () => exportEncryptedArchive(srcVault, key, pass, path.join(tmp, "bad.perry")),
      VaultIntegrityError
    );

    // Symlinked events/task dir in target vault -> import must reject
    const dstStore = new VaultStore(dstVault, key);
    await dstStore.ensureInitialized();
    await mkdir(path.join(dstVault, "events"), { recursive: true });
    await symlink(outsideDir, path.join(dstVault, "events", "task"));
    await assert.rejects(
      () => importEncryptedArchive(archivePath, pass, dstVault, key, { mode: "merge" }),
      VaultIntegrityError
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
