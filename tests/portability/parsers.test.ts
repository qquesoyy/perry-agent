import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, open, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isPerrySession,
  parseAntigravityTranscript,
  parseClaudeTranscript,
  parseCodexTranscript,
} from "../../src/portability/parsers.js";
import {
  MAX_TRANSCRIPT_FILE_BYTES,
  syncHostTranscripts,
} from "../../src/portability/transcripts.js";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";

const FAKE_BASE64 = "A".repeat(220) + "==";

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("parseAntigravityTranscript normalizes JSONL, skips corrupt lines, strips binary dumps, and builds summary/digest", () => {
  const jsonl = [
    "",
    "{not valid json",
    "42",
    JSON.stringify({
      role: "user",
      timestamp: "2026-12-22T08:00:00Z",
      content: `Plan my morning data:image/png;base64,${FAKE_BASE64} please`,
    }),
    JSON.stringify({
      type: "planner_response",
      timestamp: "2026-12-22T08:00:05Z",
      parts: [
        { text: "Checking your urgent tasks." },
        { functionCall: { name: "perry_tasks", args: { action: "list" } } },
        { inlineData: { mimeType: "image/png", data: FAKE_BASE64 } },
      ],
    }),
    JSON.stringify({
      role: "tool",
      timestamp: "2026-12-22T08:00:06Z",
      parts: [
        { functionResponse: { name: "perry_tasks", response: { dump: FAKE_BASE64 } } },
      ],
    }),
  ].join("\n");

  const t = parseAntigravityTranscript(jsonl, "ag-session-1", "/Users/alice/my-perry");
  assert.equal(t.schema_ver, 1);
  assert.equal(t.source_platform, "antigravity");
  assert.equal(t.session_id, "ag-session-1");
  assert.equal(t.workspace, "/Users/alice/my-perry");
  assert.equal(t.started_at, "2026-12-22T08:00:00.000Z");
  assert.equal(t.ended_at, "2026-12-22T08:00:06.000Z");
  assert.ok(t.messages.length >= 2);
  assert.equal(t.messages[0].role, "user");
  assert.equal(t.messages[0].text.includes(FAKE_BASE64), false);
  assert.equal(t.messages[0].text.includes("data:image/png;base64"), false);
  assert.equal(t.messages[1].role, "assistant");
  assert.match(t.messages[1].tool_summary ?? "", /perry_tasks/);
  for (const m of t.messages) {
    assert.equal(m.text.includes(FAKE_BASE64), false);
  }
  assert.ok(t.digest.length > 0);
  assert.equal(t.digest.includes(FAKE_BASE64), false);
});

test("parseClaudeTranscript normalizes JSONL with image/tool blocks and extracts cwd", () => {
  const jsonl = [
    "{corrupt line",
    JSON.stringify({
      type: "file-history-snapshot",
      timestamp: "2026-12-22T09:00:00Z",
      snapshot: { files: [] },
    }),
    JSON.stringify({
      type: "user",
      cwd: "/Users/alice/work-client",
      timestamp: "2026-12-22T09:00:01Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Help me review tasks via /perry" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: FAKE_BASE64 },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      cwd: "/Users/alice/work-client",
      timestamp: "2026-12-22T09:00:04Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `secret internal blob ${FAKE_BASE64}` },
          { type: "text", text: "Listing your tasks now." },
          { type: "tool_use", name: "mcp__perry-agent__perry_tasks", input: { action: "list" } },
          { type: "tool_use", name: "mcp__perry-agent__perry_tasks", input: { action: "list" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      cwd: "/Users/alice/work-client",
      timestamp: "2026-12-22T09:00:05Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", content: `raw output ${FAKE_BASE64}` }],
      },
    }),
  ].join("\n");

  const t = parseClaudeTranscript(jsonl, "claude-sess-1");
  assert.equal(t.schema_ver, 1);
  assert.equal(t.source_platform, "claude");
  assert.equal(t.session_id, "claude-sess-1");
  assert.equal(t.workspace, "/Users/alice/work-client");
  assert.equal(t.started_at, "2026-12-22T09:00:01.000Z");
  assert.equal(t.ended_at, "2026-12-22T09:00:05.000Z");
  assert.equal(t.messages.length, 2);
  assert.equal(t.messages[0].role, "user");
  assert.equal(t.messages[0].text.includes(FAKE_BASE64), false);
  assert.equal(t.messages[1].role, "assistant");
  assert.equal(t.messages[1].text.includes(FAKE_BASE64), false);
  assert.equal(t.messages[1].tool_summary, "mcp__perry-agent__perry_tasks");
  assert.ok(t.digest.includes("Help me review tasks"));
});

test("parseCodexTranscript extracts cwd from session_meta and normalizes response items & tools", () => {
  const jsonl = [
    "not-json-at-all",
    JSON.stringify({
      timestamp: "2026-12-22T10:00:00.000Z",
      type: "session_meta",
      payload: { id: "rollout-abc", cwd: "/tmp/work-client" },
    }),
    JSON.stringify({
      timestamp: "2026-12-22T10:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Fix unit test in payment parser" }],
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-22T10:00:03.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell",
        arguments: JSON.stringify({ cmd: "npm test", dump: FAKE_BASE64 }),
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-22T10:00:04.000Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        output: `huge binary dump ${FAKE_BASE64}`,
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-22T10:00:06.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Fixed the payment parser test." }],
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-22T10:00:06.500Z",
      type: "event_msg",
      payload: {
        type: "agent_message",
        message: "Fixed the payment parser test.",
      },
    }),
  ].join("\n");

  const t = parseCodexTranscript(jsonl, "rollout-2026-12-22-abc");
  assert.equal(t.schema_ver, 1);
  assert.equal(t.source_platform, "codex");
  assert.equal(t.session_id, "rollout-2026-12-22-abc");
  assert.equal(t.workspace, "/tmp/work-client");
  assert.equal(t.started_at, "2026-12-22T10:00:00.000Z");
  assert.equal(t.ended_at, "2026-12-22T10:00:06.500Z");
  assert.equal(t.messages.length, 3);
  assert.equal(t.messages[0].text, "Fix unit test in payment parser");
  assert.equal(t.messages[1].tool_summary, "shell");
  assert.equal(t.messages[1].text.includes(FAKE_BASE64), false);
  assert.equal(t.messages[2].text, "Fixed the payment parser test.");
  assert.ok(t.digest.includes("Fix unit test"));
});

test("isPerrySession enforces path boundaries and rejects unrelated work sessions", () => {
  const base = {
    schema_ver: 1 as const,
    source_platform: "claude" as const,
    session_id: "s1",
    started_at: "2026-12-22T00:00:00.000Z",
    messages: [{ role: "user" as const, text: "Refactor billing service" }],
    digest: "Refactor billing service",
  };

  assert.equal(isPerrySession({ ...base, workspace: "/Users/alice/my-perry" }, []), true);
  assert.equal(isPerrySession({ ...base, workspace: "/Users/alice/my-perry/notes" }, []), true);
  assert.equal(isPerrySession({ ...base, workspace: "/Users/alice/my-perry-fork" }, []), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-perry/../work-client" }, []), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-perry\\..\\work-client" }, []), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-perry/..\\work-client" }, []), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-dir\\..\\work-client" }, ["/tmp/my-dir"]), false);
  assert.equal(isPerrySession({ ...base, workspace: "my-perry/../work-client" }, []), false);
  assert.equal(isPerrySession({ ...base, workspace: "C:\\tmp\\my-perry\\..\\work-client" }, []), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-dir" }, ["/tmp/my-dir"]), true);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-dir/sub" }, ["/tmp/my-dir"]), true);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/my-dir-other" }, ["/tmp/my-dir"]), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/work-client" }, [""]), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/work-client" }, ["/"]), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/work-client" }, ["//"]), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/work-client" }, ["C:\\"]), false);
  assert.equal(isPerrySession({ ...base, workspace: "/tmp/work-client" }, ["C:/"]), false);
  assert.equal(isPerrySession({ ...base, workspace: "work-client" }, [process.cwd()]), false);
  assert.equal(
    isPerrySession(
      {
        ...base,
        workspace: "/tmp/work-client",
        messages: [{ role: "assistant", text: "ok", tool_summary: "mcp__perry-agent__perry_tasks" }],
      },
      []
    ),
    true
  );
  assert.equal(
    isPerrySession(
      {
        ...base,
        workspace: "/tmp/work-client",
        messages: [{ role: "user", text: "Check https://example.com/perry docs" }],
      },
      []
    ),
    false
  );
  assert.equal(
    isPerrySession(
      {
        ...base,
        workspace: "/tmp/work-client",
        messages: [{ role: "user", text: "/perry what is urgent today?" }],
      },
      []
    ),
    true
  );
});

test("syncHostTranscripts enforces perry-only isolation, confirmation for purgeSource, and protects work sessions", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-sync-test-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const agDir = path.join(tmp, "ag");
    const claudeDir = path.join(tmp, "claude");
    const codexDir = path.join(tmp, "codex");

    // 1) Personal Antigravity session in my-perry
    const agFile = path.join(agDir, "conv-personal", ".system_generated", "logs", "transcript.jsonl");
    await mkdir(path.dirname(agFile), { recursive: true });
    await writeFile(
      agFile,
      JSON.stringify({
        role: "user",
        workspace: "/Users/alice/my-perry",
        timestamp: "2026-12-22T08:00:00Z",
        content: "Morning check-in",
      }) + "\n"
    );

    // 2) Claude session in /tmp/work-client that explicitly called perry_tasks
    const claudeFile = path.join(claudeDir, "-tmp-work-client", "perry-call-session.jsonl");
    await mkdir(path.dirname(claudeFile), { recursive: true });
    await writeFile(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          cwd: "/tmp/work-client",
          timestamp: "2026-12-22T09:00:00Z",
          message: { role: "user", content: "Quick reminder check" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: "/tmp/work-client",
          timestamp: "2026-12-22T09:00:02Z",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", name: "perry_tasks", input: { action: "list" } }],
          },
        }),
      ].join("\n") + "\n"
    );

    // 3) Unrelated Codex work coding session in /tmp/work-client (NO Perry calls)
    const codexFile = path.join(codexDir, "2026", "12", "22", "rollout-work-123.jsonl");
    await mkdir(path.dirname(codexFile), { recursive: true });
    const workContent =
      [
        JSON.stringify({
          timestamp: "2026-12-22T10:00:00Z",
          type: "session_meta",
          payload: { id: "rollout-work-123", cwd: "/tmp/work-client" },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T10:00:01Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Debug client NDA billing microservice" }],
          },
        }),
      ].join("\n") + "\n";
    await writeFile(codexFile, workContent);

    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const roots = {
      antigravityDir: agDir,
      claudeDir,
      codexDir,
      // missing dir check handled in separate test below
    };

    // purgeSource WITHOUT confirmedPurge MUST throw and leave ALL files intact
    await assert.rejects(
      () =>
        syncHostTranscripts(store, {
          roots,
          scope: "perry-only",
          purgeSource: true,
        }),
      /confirm/i
    );
    assert.equal(await exists(agFile), true);
    assert.equal(await exists(claudeFile), true);
    assert.equal(await exists(codexFile), true);
    assert.equal((await store.listTranscripts()).length, 0);

    // purgeSource WITH confirmedPurge syncs & deletes ONLY the two Perry sessions
    const res = await syncHostTranscripts(store, {
      roots,
      scope: "perry-only",
      purgeSource: true,
      confirmedPurge: true,
    });
    assert.deepEqual(res, { synced: 2, skippedWorkSessions: 1, purged: 2 });
    assert.equal(await exists(agFile), false);
    assert.equal(await exists(claudeFile), false);
    assert.equal(await exists(codexFile), true);
    assert.equal(await readFile(codexFile, "utf8"), workContent);

    const stored = await store.listTranscripts();
    assert.equal(stored.length, 2);
    assert.equal(
      stored.some((s) => s.digest.includes("NDA billing")),
      false
    );
    assert.equal(
      stored.every((s) => s.is_perry_session === true),
      true
    );

    // Opaque filenames check: no raw session id / user text in vault/transcripts paths
    const missingRootsRes = await syncHostTranscripts(store, {
      roots: {
        antigravityDir: path.join(tmp, "missing-ag"),
        claudeDir: path.join(tmp, "missing-claude"),
        codexDir: path.join(tmp, "missing-codex"),
      },
    });
    assert.deepEqual(missingRootsRes, { synced: 0, skippedWorkSessions: 0, purged: 0 });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("syncHostTranscripts supports scope: all and safe opaque session directory names", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-sync-all-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const claudeDir = path.join(tmp, "claude");
    const file = path.join(claudeDir, "-tmp-client", "secret-client-name-session.jsonl");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        type: "user",
        cwd: "/tmp/client",
        timestamp: "2026-12-22T11:00:00Z",
        message: { role: "user", content: "Client architecture notes" },
      }) + "\n"
    );

    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const res = await syncHostTranscripts(store, {
      roots: {
        antigravityDir: path.join(tmp, "none-ag"),
        claudeDir,
        codexDir: path.join(tmp, "none-cx"),
      },
      scope: "all",
    });
    assert.deepEqual(res, { synced: 1, skippedWorkSessions: 0, purged: 0 });

    const { readdir } = await import("node:fs/promises");
    const sessionDirs = await readdir(path.join(vaultDir, "transcripts", "claude"));
    assert.equal(sessionDirs.length, 1);
    assert.equal(sessionDirs[0].includes("secret-client-name"), false);
    const expectedOpaqueId = createHash("sha256")
      .update("claude:secret-client-name-session")
      .digest("hex")
      .slice(0, 32);
    assert.equal(sessionDirs[0], expectedOpaqueId);

    const stored = await store.listTranscripts();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].is_perry_session, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("syncHostTranscripts ignores Antigravity transcripts reached via symlinked intermediate dirs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-sync-symlink-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const agDir = path.join(tmp, "ag");
    const externalSys = path.join(tmp, "external-sys");
    const externalSysFile = path.join(externalSys, "logs", "transcript.jsonl");
    const externalLogs = path.join(tmp, "external-logs");
    const externalLogsFile = path.join(externalLogs, "transcript.jsonl");
    const payload =
      JSON.stringify({
        role: "user",
        workspace: "/Users/alice/my-perry",
        timestamp: "2026-12-22T08:00:00Z",
        content: "External secret note",
      }) + "\n";

    await mkdir(path.dirname(externalSysFile), { recursive: true });
    await writeFile(externalSysFile, payload);
    await mkdir(externalLogs, { recursive: true });
    await writeFile(externalLogsFile, payload);

    // Symlink at .system_generated
    const convSys = path.join(agDir, "conv-sym-sys");
    await mkdir(convSys, { recursive: true });
    await symlink(externalSys, path.join(convSys, ".system_generated"));

    // Symlink at .system_generated/logs
    const convLogsParent = path.join(agDir, "conv-sym-logs", ".system_generated");
    await mkdir(convLogsParent, { recursive: true });
    await symlink(externalLogs, path.join(convLogsParent, "logs"));

    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const res = await syncHostTranscripts(store, {
      roots: {
        antigravityDir: agDir,
        claudeDir: path.join(tmp, "none-claude"),
        codexDir: path.join(tmp, "none-codex"),
      },
      scope: "all",
      purgeSource: true,
      confirmedPurge: true,
    });
    assert.deepEqual(res, { synced: 0, skippedWorkSessions: 0, purged: 0 });
    assert.equal((await store.listTranscripts()).length, 0);
    assert.equal(await exists(externalSysFile), true);
    assert.equal(await exists(externalLogsFile), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("syncHostTranscripts deduplicates repeated syncs, filters by sinceMs, and honors approvedPersonalDirs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-sync-dedup-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const claudeDir = path.join(tmp, "claude");
    const approvedDir = path.join(tmp, "personal-journal");

    const oldFile = path.join(claudeDir, "-tmp-personal-journal", "old-sess.jsonl");
    const newFile = path.join(claudeDir, "-tmp-personal-journal", "new-sess.jsonl");
    await mkdir(path.dirname(oldFile), { recursive: true });
    await writeFile(
      oldFile,
      JSON.stringify({
        type: "user",
        cwd: approvedDir,
        timestamp: "2026-12-20T08:00:00Z",
        message: { role: "user", content: "Old journal entry" },
      }) + "\n"
    );
    await writeFile(
      newFile,
      JSON.stringify({
        type: "user",
        cwd: approvedDir,
        timestamp: "2026-12-22T08:00:00Z",
        message: { role: "user", content: "Fresh journal entry" },
      }) + "\n"
    );

    const oldDate = new Date("2026-12-20T08:00:00Z");
    await utimes(oldFile, oldDate, oldDate);

    const roots = {
      antigravityDir: path.join(tmp, "none-ag"),
      claudeDir,
      codexDir: path.join(tmp, "none-cx"),
    };
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);

    // Without approvedPersonalDirs, both are skipped as work sessions.
    const skipped = await syncHostTranscripts(store, { roots, scope: "perry-only" });
    assert.deepEqual(skipped, { synced: 0, skippedWorkSessions: 2, purged: 0 });

    // With approvedPersonalDirs + sinceMs, only newFile is synced.
    const cutoffMs = Date.parse("2026-12-21T00:00:00Z");
    const first = await syncHostTranscripts(store, {
      roots,
      scope: "perry-only",
      approvedPersonalDirs: [approvedDir],
      sinceMs: cutoffMs,
    });
    assert.deepEqual(first, { synced: 1, skippedWorkSessions: 0, purged: 0 });

    // Running again without purgeSource must NOT duplicate already-synced transcript.
    const second = await syncHostTranscripts(store, {
      roots,
      scope: "perry-only",
      approvedPersonalDirs: [approvedDir],
      sinceMs: cutoffMs,
    });
    assert.deepEqual(second, { synced: 0, skippedWorkSessions: 0, purged: 0 });
    assert.equal((await store.listTranscripts()).length, 1);

    // Purging an already-synced file still cleans up source without duplicating vault chunk.
    const purgedRes = await syncHostTranscripts(store, {
      roots,
      scope: "perry-only",
      approvedPersonalDirs: [approvedDir],
      sinceMs: cutoffMs,
      purgeSource: true,
      confirmedPurge: true,
    });
    assert.deepEqual(purgedRes, { synced: 0, skippedWorkSessions: 0, purged: 1 });
    assert.equal(await exists(newFile), false);
    assert.equal(await exists(oldFile), true);
    assert.equal((await store.listTranscripts()).length, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("syncHostTranscripts ignores symlinks in Claude and Codex roots even with sinceMs and confirmedPurge", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-sync-cc-cx-sym-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const claudeDir = path.join(tmp, "claude");
    const codexDir = path.join(tmp, "codex");
    const externalDir = path.join(tmp, "external");
    const extClaudeFile = path.join(externalDir, "secret.jsonl");
    const extCodexFile = path.join(externalDir, "rollout-secret.jsonl");
    await mkdir(externalDir, { recursive: true });
    await writeFile(
      extClaudeFile,
      JSON.stringify({
        type: "user",
        cwd: "/Users/alice/my-perry",
        timestamp: "2026-12-22T08:00:00Z",
        message: { role: "user", content: "External Claude note" },
      }) + "\n"
    );
    await writeFile(
      extCodexFile,
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-22T08:00:00Z",
        payload: { id: "rollout-secret", cwd: "/Users/alice/my-perry" },
      }) + "\n"
    );

    // Claude symlinked project dir and symlinked leaf file.
    await mkdir(path.join(claudeDir, "proj-real"), { recursive: true });
    await symlink(externalDir, path.join(claudeDir, "proj-symlink"));
    await symlink(extClaudeFile, path.join(claudeDir, "proj-real", "leaf-sym.jsonl"));

    // Codex symlinked dir and symlinked rollout file.
    const codexDay = path.join(codexDir, "2026", "12", "22");
    await mkdir(codexDay, { recursive: true });
    await symlink(externalDir, path.join(codexDir, "2026", "sym-dir"));
    await symlink(extCodexFile, path.join(codexDay, "rollout-sym.jsonl"));

    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const res = await syncHostTranscripts(store, {
      roots: {
        antigravityDir: path.join(tmp, "none-ag"),
        claudeDir,
        codexDir,
      },
      scope: "all",
      sinceMs: 0,
      purgeSource: true,
      confirmedPurge: true,
    });
    assert.deepEqual(res, { synced: 0, skippedWorkSessions: 0, purged: 0 });
    assert.equal(await exists(extClaudeFile), true);
    assert.equal(await exists(extCodexFile), true);
    assert.equal((await store.listTranscripts()).length, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("syncHostTranscripts avoids initializing empty vault when synced === 0 and skips oversized JSONL files", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "perry-sync-lazy-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const claudeDir = path.join(tmp, "claude");
    const projDir = path.join(claudeDir, "proj");
    await mkdir(projDir, { recursive: true });

    // Work-only session -> skipped, must not initialize vault/
    const workFile = path.join(projDir, "work.jsonl");
    await writeFile(
      workFile,
      JSON.stringify({
        type: "user",
        cwd: "/tmp/work-only",
        timestamp: "2026-12-22T08:00:00Z",
        message: { role: "user", content: "Client work" },
      }) + "\n"
    );

    // Oversized sparse file (> 32 MiB) -> skipped without OOM
    const hugeFile = path.join(projDir, "huge.jsonl");
    const fh = await open(hugeFile, "w");
    try {
      await fh.truncate(MAX_TRANSCRIPT_FILE_BYTES + 1);
    } finally {
      await fh.close();
    }

    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const res = await syncHostTranscripts(store, {
      roots: {
        antigravityDir: path.join(tmp, "none-ag"),
        claudeDir,
        codexDir: path.join(tmp, "none-cx"),
      },
      scope: "perry-only",
    });
    assert.deepEqual(res, { synced: 0, skippedWorkSessions: 1, purged: 0 });
    assert.equal(await exists(path.join(vaultDir, "manifest.json")), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
