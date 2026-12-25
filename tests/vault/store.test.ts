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
  symlink,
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
  DeferredWatcherAlert,
  ProfileData,
  TaskData,
  TranscriptV1,
  VaultEventEnvelope,
  WatcherStateData,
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

  // Nested objects, arrays, numbers, booleans, and Cyrillic text
  const richRecords: VaultEventEnvelope<Record<string, unknown>>[] = [
    {
      id: "r1",
      kind: "research",
      timestamp_ms: 5000,
      schema_ver: 1,
      data: {
        title: "Запись к кардиологу",
        nested: { clinic: "Здоровье", floor: 3, confirmed: true },
        tags: ["Москва", "анализы"],
      },
    },
    {
      id: "r2",
      kind: "memory",
      timestamp_ms: 6000,
      schema_ver: 1,
      data: {
        topic: "Налоги",
        active: false,
        amount: 42500,
      },
    },
  ];
  assert.deepEqual(
    searchRecords(richRecords, "КАРДИОЛОГУ москва").map((r) => r.id),
    ["r1"]
  );
  assert.deepEqual(
    searchRecords(richRecords, "здоровье 3 true").map((r) => r.id),
    ["r1"]
  );
  assert.deepEqual(
    searchRecords(richRecords, "42500 false").map((r) => r.id),
    ["r2"]
  );
});

test("mergeFields: false creates a reset barrier preventing resurrection of older fields", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);

    await store.put<ProfileData>("profile", "me", {
      notes: "old_field",
      assistant_name: "OldPerry",
    });
    await store.put<ProfileData>(
      "profile",
      "me",
      { language: "ru" },
      { mergeFields: false }
    );
    const afterReplace = await store.get<ProfileData>("profile", "me");
    assert.ok(afterReplace);
    assert.deepEqual(afterReplace.data, { language: "ru" });

    await store.put<ProfileData>(
      "profile",
      "me",
      { timezone: "UTC" },
      { mergeFields: true }
    );
    const afterPatch = await store.get<ProfileData>("profile", "me");
    assert.ok(afterPatch);
    assert.equal(afterPatch.data.notes, undefined);
    assert.equal(afterPatch.data.assistant_name, undefined);
    assert.deepEqual(afterPatch.data, { language: "ru", timezone: "UTC" });

    // Same barrier behavior for onboarding
    await store.put("onboarding", "ob-reset", {
      state: "in_progress",
      summary: "stale summary",
    });
    await store.put(
      "onboarding",
      "ob-reset",
      { state: "paused" },
      { mergeFields: false }
    );
    await store.put(
      "onboarding",
      "ob-reset",
      { current_module: "trust" },
      { mergeFields: true }
    );
    const ob = await store.get<Record<string, unknown>>("onboarding", "ob-reset");
    assert.ok(ob);
    assert.deepEqual(ob.data, { state: "paused", current_module: "trust" });
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("compact preserves reset_after_ms so unmerged pre-tombstone and pre-replace branches never resurrect fields", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.ensureInitialized();

    // Scenario A: rev1 (1000) -> tombstone (2000) -> recreate (3000) -> compact(2)
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001000-00000001.enc", {
      id: "p-tomb",
      kind: "profile",
      timestamp_ms: 1000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { notes: 1000, user_name: 1000 },
      data: { notes: "legacy secret", user_name: "Old" },
    });
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000002000-00000002.enc", {
      id: "p-tomb",
      kind: "profile",
      timestamp_ms: 2000,
      schema_ver: SCHEMA_VER,
      tombstone: true,
      data: {},
    });
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000003000-00000003.enc", {
      id: "p-tomb",
      kind: "profile",
      timestamp_ms: 3000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { language: 3000 },
      data: { language: "en" },
    });

    // Scenario B: rev1 (1000) -> merge_fields: false (2000) -> rev3 (3000) -> compact(2)
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001000-00000001.enc", {
      id: "p-replace",
      kind: "profile",
      timestamp_ms: 1000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { notes: 1000 },
      data: { notes: "before replace" },
    });
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000002000-00000002.enc", {
      id: "p-replace",
      kind: "profile",
      timestamp_ms: 2000,
      schema_ver: SCHEMA_VER,
      merge_fields: false,
      data: { language: "ru" },
    });
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000003000-00000003.enc", {
      id: "p-replace",
      kind: "profile",
      timestamp_ms: 3000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { timezone: 3000 },
      data: { timezone: "UTC" },
    });

    // Scenario C: rev1 (1000) -> merge_fields: false (2000) -> compact(2) (snapshot ts === reset_after_ms)
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001000-00000001.enc", {
      id: "p-replace-last",
      kind: "profile",
      timestamp_ms: 1000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { notes: 1000 },
      data: { notes: "stale" },
    });
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000002000-00000002.enc", {
      id: "p-replace-last",
      kind: "profile",
      timestamp_ms: 2000,
      schema_ver: SCHEMA_VER,
      merge_fields: false,
      data: { language: "de" },
    });

    const compactRes = await store.compact(2);
    assert.deepEqual(compactRes, { compactedRecords: 3, removedFiles: 8 });

    const pTombHistory = await store.getHistory<ProfileData>("profile", "p-tomb");
    assert.equal(pTombHistory.length, 1);
    assert.equal(pTombHistory[0].reset_after_ms, 2000);

    // Late unmerged branch from ts=1500 must NOT resurrect fields into p-tomb
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001500-dead0001.enc", {
      id: "p-tomb",
      kind: "profile",
      timestamp_ms: 1500,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { notes: 1500, user_name: 1500 },
      data: { notes: "zombie", user_name: "Zombie" },
    });
    const pTombAfterLate = await store.get<ProfileData>("profile", "p-tomb");
    assert.ok(pTombAfterLate);
    assert.deepEqual(pTombAfterLate.data, { language: "en" });

    // Post-tombstone branch from ts=2500 MUST merge cleanly
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000002500-beef0002.enc", {
      id: "p-tomb",
      kind: "profile",
      timestamp_ms: 2500,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { timezone: 2500 },
      data: { timezone: "Europe/Paris" },
    });
    const pTombAfterPost = await store.get<ProfileData>("profile", "p-tomb");
    assert.ok(pTombAfterPost);
    assert.deepEqual(pTombAfterPost.data, {
      language: "en",
      timezone: "Europe/Paris",
    });

    // Late unmerged branch from ts=1500 must NOT resurrect fields into p-replace
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001500-dead0003.enc", {
      id: "p-replace",
      kind: "profile",
      timestamp_ms: 1500,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { notes: 1500 },
      data: { notes: "zombie replace" },
    });
    const pReplaceAfterLate = await store.get<ProfileData>("profile", "p-replace");
    assert.ok(pReplaceAfterLate);
    assert.deepEqual(pReplaceAfterLate.data, { language: "ru", timezone: "UTC" });

    // Late unmerged branch from ts=1500 must NOT resurrect fields into p-replace-last, while ts=2500 merges
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001500-dead0004.enc", {
      id: "p-replace-last",
      kind: "profile",
      timestamp_ms: 1500,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { notes: 1500 },
      data: { notes: "zombie last" },
    });
    const pReplaceLast = await store.get<ProfileData>("profile", "p-replace-last");
    assert.ok(pReplaceLast);
    assert.deepEqual(pReplaceLast.data, { language: "de" });

    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000002500-beef0005.enc", {
      id: "p-replace-last",
      kind: "profile",
      timestamp_ms: 2500,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { timezone: 2500 },
      data: { timezone: "Europe/Berlin" },
    });
    const pReplaceLastMerged = await store.get<ProfileData>(
      "profile",
      "p-replace-last"
    );
    assert.ok(pReplaceLastMerged);
    assert.deepEqual(pReplaceLastMerged.data, {
      language: "de",
      timezone: "Europe/Berlin",
    });
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("rejects invalid reset_after_ms in event envelope", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.ensureInitialized();

    const filename = "0000000001000-00000001.enc";
    const dir = path.join(vaultDir, "events", "profile", "bad-reset");
    await mkdir(dir, { recursive: true });
    const badEnvelope = {
      id: "bad-reset",
      kind: "profile",
      timestamp_ms: 1000,
      schema_ver: SCHEMA_VER,
      reset_after_ms: "not-a-number",
      data: {},
    };
    const aad = `bad-reset|profile|${filename}|${SCHEMA_VER}`;
    await writeFile(
      path.join(dir, filename),
      encryptEnvelope(key, Buffer.from(JSON.stringify(badEnvelope), "utf8"), aad)
    );
    await assert.rejects(() => store.get("profile", "bad-reset"), VaultIntegrityError);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("get reads single record even when unrelated record in same kind is tampered and detects updates after cache warm", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const otherStore = new VaultStore(vaultDir, key);

    await store.put<TaskData>("task", "good", { title: "Healthy", status: "open" });
    await store.put<TaskData>("task", "bad", { title: "Corrupt me", status: "open" });

    const badDir = path.join(vaultDir, "events", "task", "bad");
    const [badFile] = await readdir(badDir);
    const badPath = path.join(badDir, badFile);
    const badBuf = await readFile(badPath);
    badBuf[badBuf.length - 1] ^= 0xff;
    await writeFile(badPath, badBuf);

    // Cold-cache get("task", "good") only reads events/task/good
    const good = await store.get<TaskData>("task", "good");
    assert.equal(good?.data.title, "Healthy");
    await assert.rejects(() => store.get("task", "bad"), VaultIntegrityError);
    await assert.rejects(() => store.list("task"), VaultIntegrityError);

    // Fix bad record, warm cache via list(), then update "good" externally and verify get() & list() see update
    badBuf[badBuf.length - 1] ^= 0xff;
    await writeFile(badPath, badBuf);
    assert.equal((await store.list("task")).length, 2);
    await otherStore.put<TaskData>("task", "good", {
      title: "Updated externally",
      status: "completed",
    });
    assert.equal((await store.get<TaskData>("task", "good"))?.data.title, "Updated externally");
    assert.equal(
      (await store.list<TaskData>("task")).find((r) => r.id === "good")?.data.title,
      "Updated externally"
    );
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("survives concurrent compact and list/get reads without ENOENT", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const writer = new VaultStore(vaultDir, key);
    const reader = new VaultStore(vaultDir, key);

    for (let round = 0; round < 5; round += 1) {
      await writer.put<TaskData>("task", "race", {
        title: `round-${round}-a`,
        status: "open",
      });
      await writer.put<TaskData>("task", "race", {
        title: `round-${round}-b`,
        status: "waiting",
      });
      await writer.put<TaskData>("task", "race", {
        title: `round-${round}-c`,
        status: "completed",
      });
      const [, listResult, getResult] = await Promise.all([
        writer.compact(2),
        reader.list<TaskData>("task"),
        reader.get<TaskData>("task", "race"),
      ]);
      assert.equal(listResult.length, 1);
      assert.equal(listResult[0].data.title, `round-${round}-c`);
      assert.equal(getResult?.data.title, `round-${round}-c`);
    }
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("validates VaultStore constructor, compact minRevisions, and listTranscripts without transcripts dir", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const validKey = parseMasterKey(generateMasterKey());
    assert.throws(() => new VaultStore("", validKey));
    assert.throws(() => new VaultStore("   ", validKey));
    assert.throws(() => new VaultStore(vaultDir, Buffer.alloc(16)));
    assert.throws(() => new VaultStore(vaultDir, "not-a-buffer" as unknown as Buffer));

    const store = new VaultStore(vaultDir, validKey);
    await assert.rejects(() => store.compact(1));
    await assert.rejects(() => store.compact(0));
    await assert.rejects(() => store.compact(2.5));
    await assert.rejects(() => store.compact(Number.NaN));

    await store.ensureInitialized();
    await rm(path.join(vaultDir, "transcripts"), { recursive: true, force: true });
    assert.deepEqual(await store.listTranscripts(), []);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("VaultStore rejects symlinks in vault, uses Object.hasOwn for field_timestamps, and searchRecords handles NaN limit", async () => {
  const root = await makeTempVaultDir();
  const vaultDir = path.join(root, "vault");
  const outsideFile = path.join(root, "outside.enc");
  const outsideDir = path.join(root, "outside-dir");
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.ensureInitialized();
    await writeFile(outsideFile, Buffer.from("outside"));
    await mkdir(outsideDir, { recursive: true });

    // Symlinked .enc file inside events/<kind>/<id>/ must be rejected
    const recDir = path.join(vaultDir, "events", "task", "sym-task");
    await mkdir(recDir, { recursive: true });
    await symlink(outsideFile, path.join(recDir, "1700000000000-deadbeef.enc"));
    await assert.rejects(() => store.list("task"), VaultIntegrityError);
    await assert.rejects(() => store.get("task", "sym-task"), VaultIntegrityError);
    await rm(recDir, { recursive: true, force: true });

    // Symlinked record directory inside events/<kind>/ must be rejected on read and write
    await symlink(outsideDir, recDir);
    await assert.rejects(() => store.list("task"), VaultIntegrityError);
    await assert.rejects(
      () => store.put("task", "sym-task", { title: "escape", status: "open" }),
      VaultIntegrityError
    );
    await rm(recDir);

    // Symlinked transcript directory must be rejected
    const txPlatDir = path.join(vaultDir, "transcripts", "claude");
    await mkdir(txPlatDir, { recursive: true });
    const txSymDir = path.join(txPlatDir, "sym-session");
    await symlink(outsideDir, txSymDir);
    await assert.rejects(() => store.listTranscripts(), VaultIntegrityError);
    await assert.rejects(
      () =>
        store.putTranscriptChunk("claude", "sym-session", {
          schema_ver: 1,
          source_platform: "claude",
          session_id: "sym-session",
          started_at: "2026-12-22T00:00:00Z",
          messages: [],
          digest: "d",
        }),
      VaultIntegrityError
    );
    await rm(txSymDir);

    // Object.hasOwn protects field_timestamps lookup against prototype keys like toString
    const pId = "proto-profile";
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000001000-00000001.enc", {
      id: pId,
      kind: "profile",
      timestamp_ms: 1000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { timezone: 1000 },
      data: { timezone: "UTC", toString: "v1" },
    });
    await writeRawEventFile<ProfileData>(vaultDir, key, "0000000002000-00000002.enc", {
      id: pId,
      kind: "profile",
      timestamp_ms: 2000,
      schema_ver: SCHEMA_VER,
      merge_fields: true,
      field_timestamps: { timezone: 2000 },
      data: { toString: "v2" },
    });
    const mergedProto = await store.get<ProfileData>("profile", pId);
    assert.equal(mergedProto?.data.toString, "v2");
    assert.equal(mergedProto?.field_timestamps?.toString, 2000);

    // searchRecords returns [] for NaN limit
    assert.deepEqual(
      searchRecords(
        [
          {
            id: "r1",
            kind: "task",
            timestamp_ms: 1000,
            schema_ver: 1,
            data: { title: "Match", status: "open" },
          },
        ],
        "match",
        { limit: Number.NaN }
      ),
      []
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("merges concurrent watcher_state revisions by union and preserves acked_deferred_hashes across compact", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.ensureInitialized();

    const watcherId = "watcher-1";
    const dayMs = 24 * 60 * 60 * 1000;
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 10_000;
    const t3 = t1 + 20_000;
    const staleTs = t3 - dayMs - 21;
    const boundaryTs = t3 - dayMs;

    const makeHash = (n: number): string => n.toString(16).padStart(64, "0");
    const makeAlert = (
      idx: number,
      minuteOffset: number,
      summary: string
    ): DeferredWatcherAlert => ({
      item_hash: makeHash(1000 + idx),
      title: `Alert ${idx}`,
      summary,
      detected_at: new Date(t1 + minuteOffset * 60_000).toISOString(),
    });

    const rev1Seen = Array.from({ length: 300 }, (_, i) => makeHash(i));
    const rev2Seen = [
      makeHash(0), // re-seen oldest hash should move to tail
      ...Array.from({ length: 210 }, (_, i) => makeHash(300 + i)),
    ];
    const rev1Acked = Array.from({ length: 300 }, (_, i) => makeHash(5000 + i));
    const rev3Acked = [
      makeHash(1002), // ack Alert 2
      ...Array.from({ length: 205 }, (_, i) => makeHash(5300 + i)),
    ];

    const rev1Alerts = Array.from({ length: 30 }, (_, i) =>
      makeAlert(i, i, `rev1-${i}`)
    );
    const rev2Alerts = [
      makeAlert(2, 99, "rev2-acked-older-update"), // newer than rev1 alert 2, still acked by rev3
      makeAlert(5, 120, "rev2-newer-5"), // newer than rev1 alert 5
      ...Array.from({ length: 25 }, (_, i) => makeAlert(30 + i, 30 + i, `rev2-${30 + i}`)),
    ];

    // Write concurrent revisions (out-of-order filenames relative to timestamps)
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000000001-bbbbbbbb.enc",
      {
        id: watcherId,
        kind: "watcher_state",
        timestamp_ms: t1,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: watcherId,
          last_checked_at: new Date(t1).toISOString(),
          last_status: "error",
          seen_hashes: rev1Seen,
          acked_deferred_hashes: rev1Acked,
          deferred_alerts: rev1Alerts,
          recent_action_timestamps_ms: [staleTs, t1 - 500, boundaryTs],
          recent_notification_timestamps_ms: [staleTs, t1 - 200],
          last_error: "temporary failure",
        },
      }
    );
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000000001-aaaaaaaa.enc",
      {
        id: watcherId,
        kind: "watcher_state",
        timestamp_ms: t2,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: watcherId,
          last_checked_at: new Date(t2).toISOString(),
          last_status: "deferred_quiet",
          seen_hashes: rev2Seen,
          acked_deferred_hashes: [],
          deferred_alerts: rev2Alerts,
          recent_action_timestamps_ms: [t2 - 100, t1 - 500],
          recent_notification_timestamps_ms: [t2 - 50, boundaryTs],
          last_error: "still retrying",
        },
      }
    );
    // Older revision that re-adds the acked alert (must still be excluded after merge)
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000000000-00000001.enc",
      {
        id: watcherId,
        kind: "watcher_state",
        timestamp_ms: t1 - 1000,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: watcherId,
          last_status: "deferred_quiet",
          seen_hashes: [],
          acked_deferred_hashes: [],
          deferred_alerts: [makeAlert(2, 200, "older-rev-resurrect")],
          recent_action_timestamps_ms: [],
          recent_notification_timestamps_ms: [],
        },
      }
    );
    // Third (latest) revision acknowledging Alert 2 and clearing last_error
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000000002-cccccccc.enc",
      {
        id: watcherId,
        kind: "watcher_state",
        timestamp_ms: t3,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: watcherId,
          last_checked_at: new Date(t3).toISOString(),
          last_status: "ok_silent",
          seen_hashes: [],
          acked_deferred_hashes: rev3Acked,
          deferred_alerts: [],
          recent_action_timestamps_ms: [t3 - 10],
          recent_notification_timestamps_ms: [t3 - 20],
        },
      }
    );

    const assertMerged = (state: WatcherStateData) => {
      assert.equal(state.watcher_id, watcherId);
      assert.equal(state.last_checked_at, new Date(t3).toISOString());
      assert.equal(state.last_status, "ok_silent");
      assert.equal(state.last_error, undefined);

      // seen_hashes: 510 unique total, oldest 10 dropped (1..10), re-seen 0 moved to its rev2 position
      assert.equal(state.seen_hashes.length, 500);
      assert.equal(state.seen_hashes.includes(makeHash(1)), false);
      assert.equal(state.seen_hashes.includes(makeHash(10)), false);
      assert.equal(state.seen_hashes.includes(makeHash(11)), true);
      assert.equal(state.seen_hashes.includes(makeHash(0)), true);
      assert.equal(state.seen_hashes[0], makeHash(11));
      assert.equal(state.seen_hashes[289], makeHash(0));
      assert.equal(state.seen_hashes[499], makeHash(509));

      // acked_deferred_hashes: 506 unique total, oldest 6 dropped (5000..5005)
      assert.equal(state.acked_deferred_hashes.length, 500);
      assert.equal(state.acked_deferred_hashes.includes(makeHash(5005)), false);
      assert.equal(state.acked_deferred_hashes.includes(makeHash(5006)), true);
      assert.equal(state.acked_deferred_hashes.includes(makeHash(1002)), true);

      // timestamps pruned (>24h removed, exact 24h boundary kept), deduped, sorted ascending
      assert.deepEqual(state.recent_action_timestamps_ms, [
        boundaryTs,
        t1 - 500,
        t2 - 100,
        t3 - 10,
      ]);
      assert.deepEqual(state.recent_notification_timestamps_ms, [
        boundaryTs,
        t1 - 200,
        t2 - 50,
        t3 - 20,
      ]);

      // deferred_alerts: Alert 2 excluded, Alert 5 has rev2 newer summary, capped at 50 newest, sorted asc
      assert.equal(state.deferred_alerts.length, 50);
      assert.equal(
        state.deferred_alerts.some((a) => a.item_hash === makeHash(1002)),
        false
      );
      const alert5 = state.deferred_alerts.find((a) => a.item_hash === makeHash(1005));
      assert.ok(alert5);
      assert.equal(alert5.summary, "rev2-newer-5");
      assert.equal(state.deferred_alerts[state.deferred_alerts.length - 1].item_hash, makeHash(1005));
      for (let i = 1; i < state.deferred_alerts.length; i += 1) {
        assert.ok(
          Date.parse(state.deferred_alerts[i - 1].detected_at) <=
            Date.parse(state.deferred_alerts[i].detected_at)
        );
      }
    };

    const beforeCompact = await store.get<WatcherStateData>("watcher_state", watcherId);
    assert.ok(beforeCompact);
    assertMerged(beforeCompact.data);

    const compactRes = await store.compact(2);
    assert.deepEqual(compactRes, { compactedRecords: 1, removedFiles: 4 });

    const afterCompact = await store.get<WatcherStateData>("watcher_state", watcherId);
    assert.ok(afterCompact);
    assertMerged(afterCompact.data);

    // Tombstone + re-create resets watcher_state cleanly and survives compact against late branch
    const tombId = "watcher-reset";
    await store.put<WatcherStateData>("watcher_state", tombId, {
      watcher_id: tombId,
      last_status: "notified",
      seen_hashes: [makeHash(1)],
      acked_deferred_hashes: [makeHash(2)],
      deferred_alerts: [makeAlert(1, 1, "old")],
      recent_action_timestamps_ms: [Date.now()],
      recent_notification_timestamps_ms: [Date.now()],
    });
    const tombEnv = await store.put<WatcherStateData>(
      "watcher_state",
      tombId,
      {
        watcher_id: tombId,
        last_status: "ok_silent",
        seen_hashes: [],
        acked_deferred_hashes: [],
        deferred_alerts: [],
        recent_action_timestamps_ms: [],
        recent_notification_timestamps_ms: [],
      },
      { tombstone: true }
    );
    assert.equal(await store.get("watcher_state", tombId), null);

    await store.put<WatcherStateData>("watcher_state", tombId, {
      watcher_id: tombId,
      last_status: "ok_silent",
      seen_hashes: [makeHash(9)],
      acked_deferred_hashes: [],
      deferred_alerts: [],
      recent_action_timestamps_ms: [],
      recent_notification_timestamps_ms: [],
    });
    await store.compact(2);
    // Late pre-tombstone branch must not resurrect watcher_state after compact
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000000001-dead0000.enc",
      {
        id: tombId,
        kind: "watcher_state",
        timestamp_ms: tombEnv.timestamp_ms - 1,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: tombId,
          last_status: "notified",
          seen_hashes: [makeHash(123)],
          acked_deferred_hashes: [makeHash(124)],
          deferred_alerts: [makeAlert(123, 1, "zombie")],
          recent_action_timestamps_ms: [],
          recent_notification_timestamps_ms: [],
        },
      }
    );
    const afterTombRecreate = await store.get<WatcherStateData>("watcher_state", tombId);
    assert.ok(afterTombRecreate);
    assert.deepEqual(afterTombRecreate.data.seen_hashes, [makeHash(9)]);
    assert.deepEqual(afterTombRecreate.data.acked_deferred_hashes, []);
    assert.deepEqual(afterTombRecreate.data.deferred_alerts, []);

    // merge_fields: false resets watcher_state cleanly even without tombstone
    const replaceId = "watcher-replace";
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000001000-00000001.enc",
      {
        id: replaceId,
        kind: "watcher_state",
        timestamp_ms: 1000,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: replaceId,
          last_status: "notified",
          seen_hashes: [makeHash(77)],
          acked_deferred_hashes: [makeHash(78)],
          deferred_alerts: [makeAlert(77, 1, "stale")],
          recent_action_timestamps_ms: [900],
          recent_notification_timestamps_ms: [900],
        },
      }
    );
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000002000-00000002.enc",
      {
        id: replaceId,
        kind: "watcher_state",
        timestamp_ms: 2000,
        schema_ver: SCHEMA_VER,
        merge_fields: false,
        data: {
          watcher_id: replaceId,
          last_status: "ok_silent",
          seen_hashes: [makeHash(88)],
          acked_deferred_hashes: [],
          deferred_alerts: [],
          recent_action_timestamps_ms: [],
          recent_notification_timestamps_ms: [],
        },
      }
    );
    await store.compact(2);
    // Late pre-replace branch must not resurrect hashes
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000001500-dead0001.enc",
      {
        id: replaceId,
        kind: "watcher_state",
        timestamp_ms: 1500,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: replaceId,
          last_status: "notified",
          seen_hashes: [makeHash(99)],
          acked_deferred_hashes: [],
          deferred_alerts: [],
          recent_action_timestamps_ms: [],
          recent_notification_timestamps_ms: [],
        },
      }
    );
    const afterReplace = await store.get<WatcherStateData>("watcher_state", replaceId);
    assert.ok(afterReplace);
    assert.deepEqual(afterReplace.data.seen_hashes, [makeHash(88)]);
    assert.deepEqual(afterReplace.data.acked_deferred_hashes, []);
    assert.deepEqual(afterReplace.data.deferred_alerts, []);

    // Edge cases: future/negative timestamps filtered, valid ISO beats invalid date in any order,
    // equal detected_at tie-breaks to later revision, and overflowed acked_deferred_hashes (>500)
    // still exclude matching alerts before slicing.
    const edgeId = "watcher-edges";
    const edgeMaxTs = 1_700_000_500_000;
    const validIso = "2026-12-22T10:00:00.000Z";
    const evictedAckHash = makeHash(9000);
    const overflowAcked = [
      evictedAckHash,
      ...Array.from({ length: 505 }, (_, i) => makeHash(9001 + i)),
    ];
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000001000-00000001.enc",
      {
        id: edgeId,
        kind: "watcher_state",
        timestamp_ms: edgeMaxTs - 1000,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: edgeId,
          last_status: "deferred_quiet",
          seen_hashes: [],
          acked_deferred_hashes: overflowAcked,
          deferred_alerts: [
            {
              item_hash: evictedAckHash,
              title: "Evicted ack target",
              summary: "must be excluded by full ackedSet",
              detected_at: validIso,
            },
            {
              item_hash: makeHash(9901),
              title: "Valid first",
              summary: "valid-wins-over-later-invalid",
              detected_at: validIso,
            },
            {
              item_hash: makeHash(9902),
              title: "Invalid first",
              summary: "invalid-loses-to-later-valid",
              detected_at: "not-a-date",
            },
            {
              item_hash: makeHash(9903),
              title: "Tie earlier",
              summary: "earlier-rev",
              detected_at: validIso,
            },
          ],
          recent_action_timestamps_ms: [-1, edgeMaxTs + 1, edgeMaxTs - 500],
          recent_notification_timestamps_ms: [-5, edgeMaxTs + 60_000, edgeMaxTs - 100],
        },
      }
    );
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000002000-00000002.enc",
      {
        id: edgeId,
        kind: "watcher_state",
        timestamp_ms: edgeMaxTs,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: edgeId,
          last_status: "deferred_quiet",
          seen_hashes: [],
          acked_deferred_hashes: [],
          deferred_alerts: [
            {
              item_hash: makeHash(9901),
              title: "Invalid later",
              summary: "must-lose-to-valid",
              detected_at: "zzz-invalid",
            },
            {
              item_hash: makeHash(9902),
              title: "Valid later",
              summary: "valid-later-wins",
              detected_at: validIso,
            },
            {
              item_hash: makeHash(9903),
              title: "Tie later",
              summary: "later-rev-wins",
              detected_at: validIso,
            },
          ],
          recent_action_timestamps_ms: [edgeMaxTs],
          recent_notification_timestamps_ms: [edgeMaxTs + 10],
        },
      }
    );
    const edgeState = await store.get<WatcherStateData>("watcher_state", edgeId);
    assert.ok(edgeState);
    assert.deepEqual(edgeState.data.recent_action_timestamps_ms, [
      edgeMaxTs - 500,
      edgeMaxTs,
    ]);
    assert.deepEqual(edgeState.data.recent_notification_timestamps_ms, [
      edgeMaxTs - 100,
    ]);
    assert.equal(edgeState.data.acked_deferred_hashes.length, 500);
    assert.equal(edgeState.data.acked_deferred_hashes.includes(evictedAckHash), false);
    assert.equal(
      edgeState.data.deferred_alerts.some((a) => a.item_hash === evictedAckHash),
      false
    );
    assert.equal(
      edgeState.data.deferred_alerts.find((a) => a.item_hash === makeHash(9901))?.summary,
      "valid-wins-over-later-invalid"
    );
    assert.equal(
      edgeState.data.deferred_alerts.find((a) => a.item_hash === makeHash(9902))?.summary,
      "valid-later-wins"
    );
    assert.equal(
      edgeState.data.deferred_alerts.find((a) => a.item_hash === makeHash(9903))?.summary,
      "later-rev-wins"
    );
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});

test("reduceWatcherStateRevisions prunes action and notification timestamps against their own event horizon", async () => {
  const vaultDir = await makeTempVaultDir();
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    await store.ensureInitialized();

    const watcherId = "watcher-horizon";
    const dayMs = 24 * 60 * 60 * 1000;
    const hourMs = 60 * 60 * 1000;
    const actionHorizon = Date.parse("2026-12-22T12:00:00Z");
    const notifHorizon = actionHorizon - 6 * hourMs;
    const envelopeTs = actionHorizon + 40 * dayMs;

    const actionTail = Array.from({ length: 505 }, (_, i) => actionHorizon - 504 + i);
    const notifTail = Array.from({ length: 505 }, (_, i) => notifHorizon - 504 + i);

    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000001000-00000001.enc",
      {
        id: watcherId,
        kind: "watcher_state",
        timestamp_ms: envelopeTs - 1000,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: watcherId,
          last_status: "auto_acted",
          seen_hashes: [],
          acked_deferred_hashes: [],
          deferred_alerts: [],
          recent_action_timestamps_ms: [
            actionHorizon - 25 * hourMs,
            actionHorizon - dayMs,
            ...actionTail.slice(0, 250),
          ],
          recent_notification_timestamps_ms: [
            notifHorizon - 25 * hourMs,
            notifHorizon - dayMs,
            notifHorizon - 20 * hourMs,
            ...notifTail.slice(0, 250),
          ],
        },
      }
    );
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000002000-00000002.enc",
      {
        id: watcherId,
        kind: "watcher_state",
        timestamp_ms: envelopeTs,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: watcherId,
          last_status: "ok_silent",
          seen_hashes: [],
          acked_deferred_hashes: [],
          deferred_alerts: [],
          recent_action_timestamps_ms: actionTail.slice(250),
          recent_notification_timestamps_ms: notifTail.slice(250),
        },
      }
    );

    const reduced = await store.get<WatcherStateData>("watcher_state", watcherId);
    assert.ok(reduced);

    // Both series retain timestamps within 24h of their own horizon even when envelope ts is 40 days later,
    // drop values >24h before their own horizon, sort ascending, and cap at 500 newest.
    assert.equal(reduced.data.recent_action_timestamps_ms.length, 500);
    assert.deepEqual(reduced.data.recent_action_timestamps_ms, actionTail.slice(-500));
    assert.equal(reduced.data.recent_notification_timestamps_ms.length, 500);
    assert.deepEqual(reduced.data.recent_notification_timestamps_ms, notifTail.slice(-500));

    // Verify exact 24h boundary and independent horizon without 500-cap eviction
    const indepId = "watcher-horizon-indep";
    await writeRawEventFile<WatcherStateData>(
      vaultDir,
      key,
      "0000000001000-00000003.enc",
      {
        id: indepId,
        kind: "watcher_state",
        timestamp_ms: envelopeTs,
        schema_ver: SCHEMA_VER,
        data: {
          watcher_id: indepId,
          last_status: "notified",
          seen_hashes: [],
          acked_deferred_hashes: [],
          deferred_alerts: [],
          recent_action_timestamps_ms: [
            actionHorizon - 25 * hourMs,
            actionHorizon - dayMs,
            actionHorizon,
          ],
          recent_notification_timestamps_ms: [
            notifHorizon - 25 * hourMs,
            notifHorizon - dayMs,
            actionHorizon - 26 * hourMs,
            notifHorizon,
          ],
        },
      }
    );

    const indep = await store.get<WatcherStateData>("watcher_state", indepId);
    assert.ok(indep);
    assert.deepEqual(indep.data.recent_action_timestamps_ms, [
      actionHorizon - dayMs,
      actionHorizon,
    ]);
    assert.deepEqual(indep.data.recent_notification_timestamps_ms, [
      notifHorizon - dayMs,
      actionHorizon - 26 * hourMs,
      notifHorizon,
    ]);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});
