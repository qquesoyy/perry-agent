import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
  mkdir,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  encryptEnvelope,
  generateMasterKey,
  parseMasterKey,
} from "../../src/vault/crypto.js";
import {
  SCHEMA_VER,
  VaultIntegrityError,
  VaultKeyMismatchError,
  VaultStore,
} from "../../src/vault/store.js";
import { searchRecords } from "../../src/core/search.js";
import type {
  ProfileData,
  TaskData,
  TranscriptV1,
  VaultEventEnvelope,
} from "../../src/types.js";

const execFileAsync = promisify(execFile);

async function makeTempVaultDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "perry-vault-test-"));
}

async function listAllFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listAllFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

async function writeRawEventFile<T>(
  vaultDir: string,
  key: Buffer,
  filename: string,
  envelope: VaultEventEnvelope<T>
): Promise<string> {
  const dir = path.join(vaultDir, "events", envelope.kind, envelope.id);
  await mkdir(dir, { recursive: true });
  const aad = `${envelope.id}|${envelope.kind}|${filename}|${SCHEMA_VER}`;
  const ciphertext = encryptEnvelope(
    key,
    Buffer.from(JSON.stringify(envelope), "utf8"),
    aad
  );
  const fullPath = path.join(dir, filename);
  await writeFile(fullPath, ciphertext);
  return fullPath;
}

test("auto-initializes manifest and keycheck, and rejects wrong key", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key1 = parseMasterKey(generateMasterKey());
    const key2 = parseMasterKey(generateMasterKey());

    const store1 = new VaultStore(vaultDir, key1);
    const manifest = await store1.ensureInitialized();
    assert.equal(manifest.schema_ver, SCHEMA_VER);
    assert.equal(manifest.cipher, "aes-256-gcm");
    assert.ok(manifest.vault_id.length > 0);
    assert.ok(manifest.created_at.length > 0);

    const manifestBytes = await readFile(path.join(vaultDir, "manifest.json"));
    const keycheckBytes = await readFile(path.join(vaultDir, "keycheck.enc"));
    assert.ok(manifestBytes.length > 0);
    assert.ok(keycheckBytes.length > 0);

    // Re-opening with the same key succeeds
    const store1Reopened = new VaultStore(vaultDir, key1);
    const reopenedManifest = await store1Reopened.ensureInitialized();
    assert.equal(reopenedManifest.vault_id, manifest.vault_id);

    // Re-opening with a wrong key fails immediately
    const store2 = new VaultStore(vaultDir, key2);
    await assert.rejects(() => store2.ensureInitialized(), VaultKeyMismatchError);
    await assert.rejects(() => store2.list("task"), VaultKeyMismatchError);
    await assert.rejects(
      () => store2.put("task", "task-1", { title: "nope", status: "open" }),
      VaultKeyMismatchError
    );
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("detects missing or corrupted vault metadata during initialization", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.ensureInitialized();

    // Remove manifest.json while keycheck.enc exists
    await rm(path.join(vaultDir, "manifest.json"));
    const reopened = new VaultStore(vaultDir, key);
    await assert.rejects(() => reopened.ensureInitialized(), VaultIntegrityError);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }

  const vaultDir2 = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir2, key);
    await store.ensureInitialized();
    await rm(path.join(vaultDir2, "keycheck.enc"));
    const reopened = new VaultStore(vaultDir2, key);
    await assert.rejects(() => reopened.ensureInitialized(), VaultIntegrityError);
  } finally {
    await rm(vaultDir2, { recursive: true, force: true });
  }

  const vaultDir3 = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir3, key);
    await store.ensureInitialized();
    await writeFile(path.join(vaultDir3, "manifest.json"), "{bad json");
    const reopened = new VaultStore(vaultDir3, key);
    await assert.rejects(() => reopened.ensureInitialized(), VaultIntegrityError);
  } finally {
    await rm(vaultDir3, { recursive: true, force: true });
  }

  const vaultDir4 = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir4, key);
    await store.put("task", "existing-1", { title: "keep", status: "open" });
    await rm(path.join(vaultDir4, "manifest.json"));
    await rm(path.join(vaultDir4, "keycheck.enc"));
    const reopened = new VaultStore(vaultDir4, key);
    await assert.rejects(() => reopened.ensureInitialized(), VaultIntegrityError);
  } finally {
    await rm(vaultDir4, { recursive: true, force: true });
  }
});

test("writes immutable append-only event files with zero plaintext at rest", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);

    const id = "550e8400-e29b-41d4-a716-446655440000";
    await store.put<TaskData>("task", id, {
      title: "Book cardiologist appointment",
      status: "open",
      notes: "Ask Alice about quarterly tax documents",
    });
    await store.put<TaskData>("task", id, {
      title: "Book cardiologist appointment",
      status: "waiting",
      waiting_on: "Alice",
      notes: "Submit quarterly tax folder first",
    });

    const eventDir = path.join(vaultDir, "events", "task", id);
    const files = (await readdir(eventDir)).sort();
    assert.equal(files.length, 2);
    for (const file of files) {
      assert.match(file, /^\d{13,}-[0-9a-f]{8}\.enc$/);
    }

    const chunk: TranscriptV1 = {
      schema_ver: 1,
      source_platform: "claude",
      session_id: "session-001",
      started_at: "2026-12-22T09:00:00Z",
      messages: [
        { role: "user", text: "Remind me about cardiologist and Alice" },
        { role: "assistant", text: "Added quarterly tax reminder." },
      ],
      digest: "cardiologist, quarterly tax, Alice",
      is_perry_session: true,
    };
    const chunkPath = await store.putTranscriptChunk("claude", "session-001", chunk);
    assert.ok(chunkPath.endsWith(".enc"));
    assert.ok(chunkPath.includes(path.join("transcripts", "claude", "session-001")));
    const transcriptFiles = await readdir(
      path.join(vaultDir, "transcripts", "claude", "session-001")
    );
    assert.equal(transcriptFiles.length, 1);
    assert.match(transcriptFiles[0], /^\d{13,}-[0-9a-f]{8}\.enc$/);

    // Zero plaintext in any path or file contents under vaultDir
    const allFiles = await listAllFiles(vaultDir);
    assert.equal(
      allFiles.some((f) => path.basename(f).includes(".tmp.")),
      false
    );
    const secrets = ["cardiologist", "quarterly tax", "Alice"];
    for (const filePath of allFiles) {
      const rel = path.relative(vaultDir, filePath).toLowerCase();
      const raw = (await readFile(filePath)).toString("utf8").toLowerCase();
      for (const word of secrets) {
        const needle = word.toLowerCase();
        assert.equal(rel.includes(needle), false, `plaintext in filename: ${rel}`);
        assert.equal(raw.includes(needle), false, `plaintext in bytes: ${rel}`);
      }
    }

    const transcripts = await store.listTranscripts();
    assert.equal(transcripts.length, 1);
    assert.deepEqual(transcripts[0], chunk);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("merges concurrent profile and onboarding field updates and resolves LWW tasks deterministically", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const deviceA = new VaultStore(vaultDir, key);
    const deviceB = new VaultStore(vaultDir, key);
    await deviceA.ensureInitialized();

    const profileId = "main-profile";
    await deviceA.put<ProfileData>("profile", profileId, {
      timezone: "Europe/Moscow",
      language: "ru",
    });
    await deviceB.put<ProfileData>("profile", profileId, {
      assistant_name: "Jarvis",
      timezone: undefined,
    });

    const mergedProfile = await deviceA.get<ProfileData>("profile", profileId);
    assert.ok(mergedProfile);
    assert.equal(mergedProfile.merge_fields, true);
    assert.equal(mergedProfile.data.timezone, "Europe/Moscow");
    assert.equal(mergedProfile.data.language, "ru");
    assert.equal(mergedProfile.data.assistant_name, "Jarvis");

    // Field-level timestamps beat envelope order even with clock skew on sibling fields
    const skewedProfileId = "skewed-profile";
    await writeRawEventFile<ProfileData>(
      vaultDir,
      key,
      "0000000002000-00000001.enc",
      {
        id: skewedProfileId,
        kind: "profile",
        timestamp_ms: 2000,
        schema_ver: SCHEMA_VER,
        merge_fields: true,
        field_timestamps: { timezone: 2000, notes: 1000 },
        data: { timezone: "UTC", notes: "old note" },
      }
    );
    await writeRawEventFile<ProfileData>(
      vaultDir,
      key,
      "0000000001500-00000002.enc",
      {
        id: skewedProfileId,
        kind: "profile",
        timestamp_ms: 1500,
        schema_ver: SCHEMA_VER,
        merge_fields: true,
        field_timestamps: { notes: 1500, assistant_name: 1500 },
        data: { notes: "newer note", assistant_name: "Perry" },
      }
    );
    const skewed = await deviceA.get<ProfileData>("profile", skewedProfileId);
    assert.ok(skewed);
    assert.deepEqual(skewed.data, {
      timezone: "UTC",
      notes: "newer note",
      assistant_name: "Perry",
    });

    // Onboarding also merges sibling fields
    await deviceA.put("onboarding", "ob-1", {
      state: "in_progress",
      covered_modules: ["identity"],
    });
    await deviceB.put("onboarding", "ob-1", {
      summary: "Prefers short briefings",
    });
    const mergedOb = await deviceA.get<Record<string, unknown>>("onboarding", "ob-1");
    assert.ok(mergedOb);
    assert.equal(mergedOb.data.state, "in_progress");
    assert.equal(mergedOb.data.summary, "Prefers short briefings");

    // Explicit mergeFields: true works on non-merge kinds
    await deviceA.put<Partial<TaskData>>(
      "task",
      "task-merge",
      { title: "Plan trip", status: "open" },
      { mergeFields: true }
    );
    await deviceB.put<Partial<TaskData>>(
      "task",
      "task-merge",
      { notes: "Check flights" },
      { mergeFields: true }
    );
    const mergedTask = await deviceA.get<Partial<TaskData>>("task", "task-merge");
    assert.ok(mergedTask);
    assert.equal(mergedTask.data.title, "Plan trip");
    assert.equal(mergedTask.data.notes, "Check flights");

    // Non-field-merge task: higher timestamp_ms wins even if filename sorts earlier
    await writeRawEventFile<TaskData>(
      vaultDir,
      key,
      "0000000000900-00000001.enc",
      {
        id: "task-lww",
        kind: "task",
        timestamp_ms: 2000,
        schema_ver: SCHEMA_VER,
        data: { title: "Higher timestamp wins", status: "open" },
      }
    );
    await writeRawEventFile<TaskData>(
      vaultDir,
      key,
      "0000000001000-00000002.enc",
      {
        id: "task-lww",
        kind: "task",
        timestamp_ms: 1000,
        schema_ver: SCHEMA_VER,
        data: { title: "Older timestamp loses", status: "open" },
      }
    );
    const lwwTask = await deviceA.get<TaskData>("task", "task-lww");
    assert.ok(lwwTask);
    assert.equal(lwwTask.data.title, "Higher timestamp wins");

    // Equal timestamp_ms breaks ties lexicographically by filename
    await writeRawEventFile<TaskData>(
      vaultDir,
      key,
      "0000000003000-aaaaaaaa.enc",
      {
        id: "task-tie",
        kind: "task",
        timestamp_ms: 3000,
        schema_ver: SCHEMA_VER,
        data: { title: "Earlier filename", status: "open" },
      }
    );
    await writeRawEventFile<TaskData>(
      vaultDir,
      key,
      "0000000003000-bbbbbbbb.enc",
      {
        id: "task-tie",
        kind: "task",
        timestamp_ms: 3000,
        schema_ver: SCHEMA_VER,
        data: { title: "Later filename wins", status: "completed" },
      }
    );
    const tieTask = await deviceB.get<TaskData>("task", "task-tie");
    assert.ok(tieTask);
    assert.equal(tieTask.data.title, "Later filename wins");
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("throws VaultIntegrityError on tampered, truncated, renamed, or schema-invalid files", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.put<TaskData>("task", "t1", {
      title: "Intact task",
      status: "open",
    });

    // Warm cache before tampering
    assert.equal((await store.list<TaskData>("task")).length, 1);

    const recDir = path.join(vaultDir, "events", "task", "t1");
    const [filename] = await readdir(recDir);
    const fullPath = path.join(recDir, filename);
    const original = await readFile(fullPath);

    // Flip 1 byte in place
    const tampered = Buffer.from(original);
    tampered[tampered.length - 1] ^= 0x01;
    await writeFile(fullPath, tampered);

    await assert.rejects(() => store.list("task"), VaultIntegrityError);
    await assert.rejects(() => store.get("task", "t1"), VaultIntegrityError);

    // Restore original and test truncated file
    await writeFile(fullPath, original.subarray(0, 10));
    await assert.rejects(() => store.list("task"), VaultIntegrityError);

    // Restore original and test renamed file (AAD mismatch)
    await writeFile(fullPath, original);
    assert.equal((await store.get<TaskData>("task", "t1"))?.data.title, "Intact task");
    const renamedPath = path.join(recDir, "0000000009999-deadbeef.enc");
    await writeFile(renamedPath, original);
    await assert.rejects(() => store.list("task"), VaultIntegrityError);
    await rm(renamedPath);

    // Valid encryption with invalid JSON payload
    const badJsonName = "0000000009999-cafebabe.enc";
    const badJsonAad = `t1|task|${badJsonName}|${SCHEMA_VER}`;
    await writeFile(
      path.join(recDir, badJsonName),
      encryptEnvelope(key, Buffer.from("not-json", "utf8"), badJsonAad)
    );
    await assert.rejects(() => store.list("task"), VaultIntegrityError);
    await rm(path.join(recDir, badJsonName));

    // Tampered transcript chunk
    const chunkPath = await store.putTranscriptChunk("codex", "s1", {
      schema_ver: 1,
      source_platform: "codex",
      session_id: "s1",
      started_at: "2026-12-22T10:00:00Z",
      messages: [],
      digest: "empty",
    });
    const chunkBuf = await readFile(chunkPath);
    chunkBuf[chunkBuf.length - 1] ^= 0x80;
    await writeFile(chunkPath, chunkBuf);
    await assert.rejects(() => store.listTranscripts(), VaultIntegrityError);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("supports tombstone soft-delete, history preservation, re-creation, and safe compaction", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);

    await store.put<TaskData>("task", "t1", { title: "v1", status: "open" });
    await store.put<TaskData>("task", "t1", { title: "v2", status: "waiting" });
    await store.put<TaskData>(
      "task",
      "t1",
      { title: "v2", status: "waiting" },
      { tombstone: true }
    );

    assert.equal(await store.get("task", "t1"), null);
    assert.equal((await store.list("task")).length, 0);
    const withDeleted = await store.list<TaskData>("task", {
      includeDeleted: true,
    });
    assert.equal(withDeleted.length, 1);
    assert.equal(withDeleted[0].tombstone, true);

    const history = await store.getHistory<TaskData>("task", "t1");
    assert.equal(history.length, 3);
    assert.equal(history[0].data.title, "v1");
    assert.equal(history[1].data.title, "v2");
    assert.equal(history[2].tombstone, true);

    // Record with 1 revision must not be compacted when minRevisions = 2
    await store.put<TaskData>("task", "single", { title: "only", status: "open" });

    // Profile with 2 revisions should preserve merged fields & field_timestamps after compaction
    await store.put<ProfileData>("profile", "me", { timezone: "Europe/Berlin" });
    await store.put<ProfileData>("profile", "me", { assistant_name: "Perry" });

    const result = await store.compact(2);
    assert.deepEqual(result, { compactedRecords: 2, removedFiles: 5 });

    // Verify only 1 file remains for compacted records
    assert.equal(
      (await readdir(path.join(vaultDir, "events", "task", "t1"))).length,
      1
    );
    assert.equal(
      (await readdir(path.join(vaultDir, "events", "profile", "me"))).length,
      1
    );
    assert.equal(
      (await readdir(path.join(vaultDir, "events", "task", "single"))).length,
      1
    );

    // Reduced state preserved after compaction
    assert.equal(await store.get("task", "t1"), null);
    assert.equal(
      (await store.list("task", { includeDeleted: true })).filter(
        (r) => r.id === "t1"
      )[0].tombstone,
      true
    );
    const me = await store.get<ProfileData>("profile", "me");
    assert.ok(me);
    assert.equal(me.data.timezone, "Europe/Berlin");
    assert.equal(me.data.assistant_name, "Perry");
    assert.equal(me.merge_fields, true);
    assert.ok(me.field_timestamps?.timezone);
    assert.ok(me.field_timestamps?.assistant_name);

    // Re-creating a tombstoned profile must not resurrect old fields
    await store.put<ProfileData>("profile", "me", {}, { tombstone: true });
    assert.equal(await store.get("profile", "me"), null);
    await store.put<ProfileData>("profile", "me", { language: "en" });
    const recreated = await store.get<ProfileData>("profile", "me");
    assert.ok(recreated);
    assert.deepEqual(recreated.data, { language: "en" });
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("invalidates in-RAM cache when another process adds an event file and protects cached objects", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const encodedKey = generateMasterKey();
    const key = parseMasterKey(encodedKey);
    const store = new VaultStore(vaultDir, key);

    await store.put<TaskData>("task", "t1", {
      title: "Initial task",
      status: "open",
    });

    const initial = await store.list<TaskData>("task");
    assert.equal(initial.length, 1);
    // Mutating returned object must not pollute cache
    initial[0].data.title = "MUTATED";
    const secondRead = await store.list<TaskData>("task");
    assert.equal(secondRead[0].data.title, "Initial task");

    // External child process adds a new event file
    const script = `
      import { VaultStore } from "./src/vault/store.js";
      import { parseMasterKey } from "./src/vault/crypto.js";
      const s = new VaultStore(process.env.TEST_VAULT_DIR, parseMasterKey(process.env.TEST_VAULT_KEY));
      await s.put("task", "t2", { title: "From another process", status: "open" });
    `;
    await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: path.resolve(import.meta.dirname, "../.."),
        env: {
          ...process.env,
          TEST_VAULT_DIR: vaultDir,
          TEST_VAULT_KEY: encodedKey,
        },
      }
    );

    const refreshed = await store.list<TaskData>("task");
    assert.equal(refreshed.length, 2);
    assert.ok(refreshed.some((r) => r.id === "t2" && r.data.title === "From another process"));
    const fetched = await store.get<TaskData>("task", "t2");
    assert.equal(fetched?.data.title, "From another process");

    // Verify in-flight .tmp.* files are ignored during list()
    const recDir = path.join(vaultDir, "events", "task", "t2");
    const tmpFile = path.join(recDir, "0000000000000-00000000.enc.tmp.99999.abcd1234");
    await writeFile(tmpFile, Buffer.from("partial"));
    assert.ok((await stat(tmpFile)).isFile());
    assert.equal((await store.list("task")).length, 2);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("rejects path traversal in id, platform, and sessionId", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const badSegments = ["", ".", "..", "../escape", "a/b", "a\\b", "a\0b"];
    for (const seg of badSegments) {
      await assert.rejects(() => store.put("task", seg, { title: "x" }));
      await assert.rejects(() => store.get("task", seg));
      await assert.rejects(() => store.getHistory("task", seg));
      const chunk: TranscriptV1 = {
        schema_ver: 1,
        source_platform: "claude",
        session_id: "ok",
        started_at: "2026-12-22T00:00:00Z",
        messages: [],
        digest: "d",
      };
      await assert.rejects(() => store.putTranscriptChunk(seg, "ok", chunk));
      await assert.rejects(() => store.putTranscriptChunk("claude", seg, chunk));
    }
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("searchRecords filters case-insensitively, skips tombstones, respects sinceMs and limit", () => {
  const records: VaultEventEnvelope<TaskData>[] = [
    {
      id: "t1",
      kind: "task",
      timestamp_ms: 1000,
      schema_ver: 1,
      data: { title: "Call Alice about quarterly tax", status: "open" },
    },
    {
      id: "t2",
      kind: "task",
      timestamp_ms: 2000,
      schema_ver: 1,
      tombstone: true,
      data: { title: "Deleted cardiologist note", status: "open" },
    },
    {
      id: "t3",
      kind: "task",
      timestamp_ms: 3000,
      schema_ver: 1,
      data: {
        title: "Book Cardiologist",
        status: "waiting",
        waiting_on: "Clinic",
        notes: "Bring quarterly tax receipt",
      },
    },
    {
      id: "t4",
      kind: "task",
      timestamp_ms: 4000,
      schema_ver: 1,
      data: { title: "Quarterly tax filing", status: "open", project: "Finance" },
    },
  ];

  assert.deepEqual(
    searchRecords(records, "CARDIOLOGIST").map((r) => r.id),
    ["t3"]
  );
  assert.deepEqual(
    searchRecords(records, "tax quarterly").map((r) => r.id),
    ["t1", "t3", "t4"]
  );
  assert.deepEqual(
    searchRecords(records, "quarterly tax", { sinceMs: 2500 }).map((r) => r.id),
    ["t3", "t4"]
  );
  assert.deepEqual(
    searchRecords(records, "quarterly tax", { limit: 2 }).map((r) => r.id),
    ["t1", "t3"]
  );
  assert.deepEqual(searchRecords(records, "quarterly tax", { limit: 0 }), []);
  assert.deepEqual(
    searchRecords(records, "").map((r) => r.id),
    ["t1", "t3", "t4"]
  );
  assert.deepEqual(searchRecords(records, "no-such-term"), []);
  // Does not falsely match JSON property names
  assert.deepEqual(searchRecords(records, "waiting_on"), []);
});
