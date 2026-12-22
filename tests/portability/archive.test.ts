import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  exportEncryptedArchive,
  importEncryptedArchive,
} from "../../src/portability/archive.js";
import type { MemoryData, TaskData, TranscriptV1 } from "../../src/types.js";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";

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
