import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import {
  DEFAULT_TRUST_POLICIES,
  TrustEscalationForbiddenError,
  TrustManager,
} from "../../src/core/trust.js";
import type { ApprovalRecord } from "../../src/types.js";

async function withTempStore(
  fn: (store: VaultStore, trust: TrustManager, vaultDir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-trust-test-"));
  const vaultDir = path.join(dir, "vault");
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(vaultDir, key);
  const trust = new TrustManager(store);
  try {
    await fn(store, trust, vaultDir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("DEFAULT_TRUST_POLICIES matches Spec §8.3 exactly", async () => {
  assert.deepEqual(DEFAULT_TRUST_POLICIES, {
    read_only: "auto",
    drafts_and_vault: "auto",
    file_organize: "ask",
    comms_send: "ask",
    calendar_write: "ask",
    file_delete: "ask",
    web_submit: "ask",
    payments: "deny",
  });

  await withTempStore(async (_store, trust) => {
    const policies = await trust.listPolicies();
    assert.deepEqual(policies, DEFAULT_TRUST_POLICIES);
    assert.deepEqual(await trust.check("read_only"), { mode: "auto", allowed: true });
    assert.deepEqual(await trust.check("comms_send"), { mode: "ask", allowed: false });
    assert.deepEqual(await trust.check("payments"), { mode: "deny", allowed: false });
  });
});

test("tighten allows only stricter or equal modes and rejects any escalation", async () => {
  await withTempStore(async (_store, trust) => {
    assert.equal(await trust.tighten("read_only", "ask"), "ask");
    assert.deepEqual(await trust.check("read_only"), { mode: "ask", allowed: false });

    // Idempotent same-level tighten succeeds
    assert.equal(await trust.tighten("read_only", "ask"), "ask");

    assert.equal(await trust.tighten("comms_send", "deny"), "deny");
    assert.equal(await trust.tighten("read_only", "deny"), "deny");
    assert.equal(await trust.tighten("payments", "deny"), "deny");

    // Loosening attempts MUST throw TrustEscalationForbiddenError
    await assert.rejects(
      () => trust.tighten("comms_send", "ask"),
      TrustEscalationForbiddenError
    );
    await assert.rejects(
      () => trust.tighten("comms_send", "auto"),
      TrustEscalationForbiddenError
    );
    await assert.rejects(
      () => trust.tighten("payments", "ask"),
      TrustEscalationForbiddenError
    );
    await assert.rejects(
      () => trust.tighten("payments", "auto"),
      TrustEscalationForbiddenError
    );
    await assert.rejects(
      () => trust.tighten("file_organize", "auto"),
      TrustEscalationForbiddenError
    );

    // Policies remained tightened after rejected attempts
    assert.equal((await trust.check("comms_send")).mode, "deny");
    assert.equal((await trust.check("payments")).mode, "deny");
    assert.equal((await trust.check("file_organize")).mode, "ask");

    // Only setPolicyOutOfBand may loosen
    assert.equal(await trust.setPolicyOutOfBand("comms_send", "auto"), "auto");
    assert.deepEqual(await trust.check("comms_send"), { mode: "auto", allowed: true });
    assert.equal(await trust.setPolicyOutOfBand("payments", "ask"), "ask");
    assert.deepEqual(await trust.check("payments"), { mode: "ask", allowed: false });
  });
});

test("trust rejects invalid categories, modes, and unsafe approval IDs", async () => {
  await withTempStore(async (_store, trust) => {
    await assert.rejects(() => trust.check("unknown_cat" as never));
    await assert.rejects(() => trust.tighten("read_only", "yolo" as never));
    await assert.rejects(() => trust.setPolicyOutOfBand("bad" as never, "auto"));
    await assert.rejects(() =>
      trust.requestApproval({
        category: "bad" as never,
        action: "Send email",
        preview: "preview",
      })
    );
    await assert.rejects(() =>
      trust.recordOutcome("../escape", "executed")
    );
    await assert.rejects(() =>
      trust.recordOutcome("missing-id", "executed")
    );
  });
});

test("approval lifecycle is append-only and preserves pending history in auditLog", async () => {
  await withTempStore(async (store, trust) => {
    const req1 = await trust.requestApproval({
      category: "comms_send",
      action: "Send follow-up email",
      target: "ivan@example.com",
      preview: "Subject: Friday sync\nTo: ivan@example.com\nConfirming 10:00.\nImpact: sends external email",
      impact: "Sends an email to Ivan",
      platform: "claude",
    });

    assert.match(
      req1.approval_id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    assert.equal(req1.status, "pending");

    const req2 = await trust.requestApproval({
      category: "file_delete",
      action: "Delete old draft",
      target: "notes/draft.md",
      preview: "Delete notes/draft.md",
    });

    let pending = await trust.listPending();
    assert.equal(pending.length, 2);
    assert.deepEqual(
      pending.map((p) => p.approval_id).sort(),
      [req1.approval_id, req2.approval_id].sort()
    );

    const executed = await trust.recordOutcome(req1.approval_id, "executed", "Approved by user");
    assert.equal(executed.approval_id, req1.approval_id);
    assert.equal(executed.status, "executed");
    assert.equal(executed.outcome_note, "Approved by user");
    assert.ok(executed.resolved_at);

    // Double-resolution is forbidden so outcomes stay auditable
    await assert.rejects(() => trust.recordOutcome(req1.approval_id, "declined"));

    // Vault history for req1 MUST keep BOTH pending and executed revisions
    const history = await store.getHistory<ApprovalRecord>("approval", req1.approval_id);
    assert.equal(history.length, 2);
    assert.equal(history[0].data.status, "pending");
    assert.equal(history[1].data.status, "executed");

    // listPending drops resolved approval
    pending = await trust.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].approval_id, req2.approval_id);

    // auditLog returns the full trail across all approvals (3 events total)
    const fullTrail = await trust.auditLog();
    assert.equal(fullTrail.length, 3);
    const req1Trail = fullTrail.filter((e) => e.approval_id === req1.approval_id);
    assert.equal(req1Trail.length, 2);
    assert.deepEqual(
      req1Trail.map((e) => e.status).sort(),
      ["executed", "pending"]
    );

    // Respects limit
    const limited = await trust.auditLog(2);
    assert.equal(limited.length, 2);
    assert.equal(limited[0].approval_id, req1.approval_id);
    assert.equal(limited[0].status, "executed");
  });
});

test("concurrent recordOutcome serializes per approvalId so exactly one outcome wins", async () => {
  await withTempStore(async (store, trust) => {
    const req = await trust.requestApproval({
      category: "comms_send",
      action: "Send invoice",
      preview: "Send invoice to client",
    });

    const results = await Promise.allSettled([
      trust.recordOutcome(req.approval_id, "executed", "first"),
      trust.recordOutcome(req.approval_id, "declined", "second"),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const history = await store.getHistory<ApprovalRecord>("approval", req.approval_id);
    assert.equal(history.length, 2);
    assert.equal(history[0].data.status, "pending");
    assert.equal(history[1].data.status, fulfilled[0].value.status);

    const trail = await trust.auditLog();
    assert.equal(trail.length, 2);
  });
});

test("auditLog handles more than one concurrency batch without losing events", async () => {
  await withTempStore(async (_store, trust) => {
    const count = 20;
    for (let i = 0; i < count; i += 1) {
      const req = await trust.requestApproval({
        category: "file_delete",
        action: `Delete temp ${i}`,
        preview: `Preview ${i}`,
      });
      if (i % 2 === 0) {
        await trust.recordOutcome(req.approval_id, "executed");
      }
    }
    const trail = await trust.auditLog();
    assert.equal(trail.length, 30);
  });
});

test("listPolicies verifies id === category and prefers newest revision; concurrent tighten serializes", async () => {
  await withTempStore(async (store, trust) => {
    await store.put("trust_policy", "comms_send", {
      category: "comms_send",
      mode: "ask",
      updated_at: "2026-12-22T01:00:00Z",
    });
    // Mismatched id vs data.category must be ignored
    await store.put("trust_policy", "spoofed-id", {
      category: "comms_send",
      mode: "auto",
      updated_at: "2026-12-22T02:00:00Z",
    });
    const policies = await trust.listPolicies();
    assert.equal(policies.comms_send, "ask");

    // Concurrent tighten calls must never downgrade deny -> ask
    const results = await Promise.allSettled([
      trust.tighten("read_only", "deny"),
      trust.tighten("read_only", "ask"),
    ]);
    assert.ok(results.some((r) => r.status === "fulfilled" && r.value === "deny"));
    assert.equal((await trust.check("read_only")).mode, "deny");
  });
});

test("recordDirectOutcome appends a single executed or failed approval record without pending", async () => {
  await withTempStore(async (store, trust) => {
    const executedAt = "2026-12-22T12:00:00.000Z";
    const ok = await trust.recordDirectOutcome({
      category: "calendar_write",
      action: "Move conflicting meeting",
      status: "executed",
      target: "calendar:primary",
      preview: "Shift standup by 30m",
      impact: "Updates calendar event",
      note: "watcher:w-1",
      platform: "codex",
      executed_at: executedAt,
    });
    assert.equal(ok.status, "executed");
    assert.equal(ok.category, "calendar_write");
    assert.equal(ok.target, "calendar:primary");
    assert.equal(ok.impact, "Updates calendar event");
    assert.equal(ok.outcome_note, "watcher:w-1");
    assert.equal(ok.platform, "codex");
    assert.equal(ok.requested_at, executedAt);
    assert.equal(ok.resolved_at, executedAt);

    const failed = await trust.recordDirectOutcome({
      category: "comms_send",
      action: "Send digest",
      status: "failed",
      preview: "Send daily digest email",
      note: "HTTP 503",
    });
    assert.equal(failed.status, "failed");
    assert.equal(failed.outcome_note, "HTTP 503");
    assert.equal(failed.requested_at, failed.resolved_at);

    assert.deepEqual(await trust.listPending(), []);

    const okHistory = await store.getHistory<ApprovalRecord>("approval", ok.approval_id);
    const failedHistory = await store.getHistory<ApprovalRecord>("approval", failed.approval_id);
    assert.equal(okHistory.length, 1);
    assert.equal(failedHistory.length, 1);

    const trail = await trust.auditLog();
    assert.equal(trail.length, 2);
    assert.deepEqual(
      trail.map((r) => r.status).sort(),
      ["executed", "failed"]
    );

    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "invalid_cat" as never,
        action: "Do thing",
        status: "executed",
        preview: "preview",
      })
    );
    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "calendar_write",
        action: "   ",
        status: "executed",
        preview: "preview",
      })
    );
    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "calendar_write",
        action: "Do thing",
        status: "executed",
        preview: "",
      })
    );
    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "calendar_write",
        action: "Do thing",
        status: "pending" as never,
        preview: "preview",
      })
    );
    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "calendar_write",
        action: "Do thing",
        status: "declined" as never,
        preview: "preview",
      })
    );
    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "calendar_write",
        action: "Do thing",
        status: "executed",
        preview: "preview",
        executed_at: "   ",
      })
    );
    await assert.rejects(() =>
      trust.recordDirectOutcome({
        category: "calendar_write",
        action: "Do thing",
        status: "executed",
        preview: "preview",
        executed_at: "not-a-timestamp",
      })
    );
  });
});
