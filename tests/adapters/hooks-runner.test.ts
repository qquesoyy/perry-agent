import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { TrustManager } from "../../src/core/trust.js";
import { issueWatcherGrant } from "../../src/security/watcher-grants.js";
import {
  classifyToolCategory,
  evaluateGuardHook,
  handlePostToolUseHook,
} from "../../src/adapters/hooks-runner.js";

async function setupTrust(): Promise<{
  dir: string;
  trust: TrustManager;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-hooks-"));
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(path.join(dir, "vault"), key);
  await store.ensureInitialized();
  const trust = new TrustManager(store);
  return {
    dir,
    trust,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("evaluateGuardHook enforces trust policies across all tool categories", async () => {
  const { trust, cleanup } = await setupTrust();
  try {
    // Default comms_send is ask
    const askEmail = await evaluateGuardHook(
      { event: "PreToolUse", tool_name: "mcp__gmail__send_email" },
      trust
    );
    assert.equal(askEmail.decision, "ask");

    // Tightened comms_send to deny
    await trust.tighten("comms_send", "deny");
    const denyEmail = await evaluateGuardHook(
      { platform: "antigravity", toolName: "mcp__gmail__send_email" },
      trust
    );
    assert.equal(denyEmail.decision, "deny");

    // Out-of-band auto allows comms_send
    await trust.setPolicyOutOfBand("comms_send", "auto");
    const allowEmail = await evaluateGuardHook(
      { tool_name: "mcp__gmail__send_email" },
      trust
    );
    assert.equal(allowEmail.decision, "allow");

    // Payments denied by default
    for (const tool of [
      "stripe_charge",
      "pay_invoice",
      "checkout_order",
      "paypal_transfer",
      "wire_funds",
      "purchase_item",
    ]) {
      const res = await evaluateGuardHook({ tool_name: tool }, trust);
      assert.equal(res.decision, "deny", `expected deny for ${tool}`);
    }

    // Explicitly safe Perry read-only tool is allowed by default.
    const briefAllow = await evaluateGuardHook(
      { tool_name: "perry_session_briefing" },
      trust
    );
    assert.equal(briefAllow.decision, "allow");

    // Unknown third-party prefix-named tools must fail closed to "ask" (no auto read_only inference).
    for (const tool of [
      "mcp__gmail__list_messages",
      "get_calendar_event",
      "read_file",
      "search_notes",
      "find_docs",
      "fetch_page",
      "lookup_user",
      "get_payload",
    ]) {
      const res = await evaluateGuardHook({ tool_name: tool }, trust);
      assert.equal(res.decision, "ask", `expected fail-closed ask for ${tool}`);
    }

    // "display_name" must NOT false-positive as payments ("deny"),
    // and as an unclassified verb must fail closed to "ask".
    const displayRes = await evaluateGuardHook({ tool_name: "display_name" }, trust);
    assert.equal(displayRes.decision, "ask");

    // Calendar write (including delete_event) -> ask (NOT file_delete)
    await trust.tighten("file_delete", "deny");
    for (const tool of [
      "create_event",
      "update_event",
      "delete_event",
      "cancel_event",
      "reschedule_event",
    ]) {
      const res = await evaluateGuardHook({ tool_name: tool }, trust);
      assert.equal(res.decision, "ask", `expected calendar_write ask for ${tool}`);
    }

    // File delete -> deny after tightening
    for (const tool of ["delete_file", "remove_file", "trash_file", "unlink", "fs__rm"]) {
      const res = await evaluateGuardHook({ tool_name: tool }, trust);
      assert.equal(res.decision, "deny", `expected file_delete deny for ${tool}`);
    }

    // File organize & web submit -> ask
    for (const tool of [
      "move_file",
      "rename_file",
      "organize_downloads",
      "submit_form",
      "browser_submit",
      "post_form",
    ]) {
      const res = await evaluateGuardHook({ tool_name: tool }, trust);
      assert.equal(res.decision, "ask", `expected ask for ${tool}`);
    }

    // Compound names and unknown tools fail closed (never auto-allow)
    const compoundPay = await evaluateGuardHook(
      { tool_name: "get_payload_and_charge" },
      trust
    );
    assert.equal(compoundPay.decision, "deny");

    const compoundDel = await evaluateGuardHook(
      { tool_name: "read_then_delete_file" },
      trust
    );
    assert.equal(compoundDel.decision, "deny");

    for (const bypass of [
      "evil_write__perry_session_briefing",
      "exec__perry_session_briefing",
      "get_config_and_set_value",
      "read_and_overwrite",
    ]) {
      const res = await evaluateGuardHook({ tool_name: bypass }, trust);
      assert.equal(res.decision, "ask", `expected fail-closed ask for ${bypass}`);
    }

    const exactPerryMcp = await evaluateGuardHook(
      { tool_name: "mcp__perry-agent__perry_session_briefing" },
      trust
    );
    assert.equal(exactPerryMcp.decision, "allow");

    // Built-in read-only tools -> allow (exact names only)
    for (const builtin of ["Read", "Glob", "Grep", "LS", "WebSearch", "WebFetch", "ListDir", "FindByName", "GrepSearch", "ViewFile"]) {
      const res = await evaluateGuardHook({ tool_name: builtin }, trust);
      assert.equal(res.decision, "allow", `expected allow for built-in ${builtin}`);
    }

    // Exact perry_* tools with safe actions -> allow; dangerous/unknown actions -> ask
    const perryTasksList = await evaluateGuardHook(
      { tool_name: "mcp__perry-agent__perry_tasks", tool_input: { action: "list" } },
      trust
    );
    assert.equal(perryTasksList.decision, "allow");
    const perryMemoryForget = await evaluateGuardHook(
      { tool_name: "mcp__perry-agent__perry_memory", tool_input: { action: "forget" } },
      trust
    );
    assert.equal(perryMemoryForget.decision, "ask");
    const perryTrustLoosen = await evaluateGuardHook(
      { tool_name: "perry_trust", tool_input: { action: "loosen" } },
      trust
    );
    assert.equal(perryTrustLoosen.decision, "ask");

    // Privileged Perry actions fail closed to ask even when drafts_and_vault is auto
    for (const [tool, action] of [
      ["perry_schedule", "update"],
      ["perry_transcripts", "sync"],
      ["perry_approvals", "record_outcome"],
    ] as const) {
      const res = await evaluateGuardHook(
        { tool_name: tool, tool_input: { action } },
        trust
      );
      assert.equal(res.decision, "ask", `expected ask for ${tool}.${action}`);
    }

    // Prototype keys on known perry_* tools must NOT resolve to Object/Object.prototype
    for (const protoAction of ["constructor", "__proto__", "toString"]) {
      const res = await evaluateGuardHook(
        { tool_name: "perry_tasks", tool_input: { action: protoAction } },
        trust
      );
      assert.equal(res.decision, "ask", `expected ask for action=${protoAction}`);
    }

    // Unknown/spoofed perry_* tools must continue through standard risk classification
    for (const spoofedPay of [
      "perry_pay_invoice",
      "perry_stripe_charge",
      "perry_wire_transfer",
    ]) {
      assert.equal(classifyToolCategory(spoofedPay), "payments");
      const res = await evaluateGuardHook({ tool_name: spoofedPay }, trust);
      assert.equal(res.decision, "deny", `expected deny for ${spoofedPay}`);
    }
    assert.equal(classifyToolCategory("perry_send_email"), "comms_send");

    // Newly added mutating tokens must fail closed to ask (restore comms_send to ask first
    // because get_forward_email classifies as comms_send, which was set to auto above).
    await trust.setPolicyOutOfBand("comms_send", "ask");
    for (const mut of [
      "get_forward_email",
      "get_upload_file",
      "get_change_password",
      "get_revoke_token",
      "get_truncate_table",
      "get_destroy_vm",
      "get_copy_secret",
      "get_broadcast_note",
    ]) {
      const res = await evaluateGuardHook({ tool_name: mut }, trust);
      assert.equal(res.decision, "ask", `expected fail-closed ask for ${mut}`);
    }

    // Extended comms_send -> ask
    for (const comms of [
      "mcp__gmail__send",
      "mcp__slack__post_message",
      "mcp__gmail__forward_email",
      "perry_send_email",
    ]) {
      const res = await evaluateGuardHook({ tool_name: comms }, trust);
      assert.equal(res.decision, "ask", `expected comms_send ask for ${comms}`);
    }

    // Extended payments -> deny
    for (const pay of ["mcp__bank__transfer", "mcp__billing__refund"]) {
      const res = await evaluateGuardHook({ tool_name: pay }, trust);
      assert.equal(res.decision, "deny", `expected payments deny for ${pay}`);
    }

    // Extended file_delete (tightened to "deny" above)
    for (const del of ["mcp__gdrive__delete_item", "mcp__s3__delete_object"]) {
      const res = await evaluateGuardHook({ tool_name: del }, trust);
      assert.equal(res.decision, "deny", `expected file_delete deny for ${del}`);
    }

    const unknownTool = await evaluateGuardHook({ tool_name: "mystery_action" }, trust);
    assert.equal(unknownTool.decision, "ask");
  } finally {
    await cleanup();
  }
});

test("handlePostToolUseHook appends recordOutcome using approval_id or unambiguous category match", async () => {
  const { trust, cleanup } = await setupTrust();
  try {
    const a1 = await trust.requestApproval({
      category: "comms_send",
      action: "send_email",
      preview: "Send status email to Alex",
      platform: "claude",
    });

    const out1 = await handlePostToolUseHook(
      {
        event: "PostToolUse",
        tool_name: "mcp__gmail__send_email",
        approval_id: a1.approval_id,
      },
      trust
    );
    assert.equal(out1.recorded, true);
    assert.equal(out1.status, "executed");
    assert.equal(out1.approval_id, a1.approval_id);

    const a2 = await trust.requestApproval({
      category: "file_delete",
      action: "delete_file",
      preview: "Delete temp.txt",
      platform: "antigravity",
    });

    // Unambiguous single pending approval in file_delete matches without explicit approval_id
    const out2 = await handlePostToolUseHook(
      {
        platform: "antigravity",
        toolName: "delete_file",
        tool_error: "permission denied",
      },
      trust
    );
    assert.equal(out2.recorded, true);
    assert.equal(out2.approval_id, a2.approval_id);
    assert.equal(out2.status, "failed");

    // Mismatched action in the same category without approval_id must NOT close another pending approval
    const pendingEmail = await trust.requestApproval({
      category: "comms_send",
      action: "send_email",
      preview: "Email to Bob",
    });
    const mismatchOut = await handlePostToolUseHook(
      { event: "PostToolUse", tool_name: "send_message" },
      trust
    );
    assert.equal(mismatchOut.recorded, false);
    assert.ok(
      (await trust.listPending()).some((r) => r.approval_id === pendingEmail.approval_id),
      "pending send_email approval must remain pending"
    );

    // Two ambiguous pending approvals in same category -> do NOT guess!
    await trust.requestApproval({
      category: "comms_send",
      action: "send_message",
      preview: "Message 1",
    });
    await trust.requestApproval({
      category: "comms_send",
      action: "send_message",
      preview: "Message 2",
    });
    const outAmbiguous = await handlePostToolUseHook(
      { event: "PostToolUse", tool_name: "send_message" },
      trust
    );
    assert.equal(outAmbiguous.recorded, false);

    const log = await trust.auditLog();
    assert.ok(log.some((r) => r.approval_id === a1.approval_id && r.status === "executed"));
    assert.ok(log.some((r) => r.approval_id === a2.approval_id && r.status === "failed"));

    // approval_id inside tool_input / toolInput must be ignored
    const nestedTarget = await trust.requestApproval({
      category: "comms_send",
      action: "send_email",
      preview: "Nested spoofing test",
    });
    const nestedOut = await handlePostToolUseHook(
      {
        event: "PostToolUse",
        tool_name: "mcp__gmail__send_email",
        tool_input: { approval_id: nestedTarget.approval_id },
      },
      trust
    );
    assert.equal(nestedOut.recorded, false);
    assert.ok(
      (await trust.listPending()).some((r) => r.approval_id === nestedTarget.approval_id)
    );

    // Top-level approval_id with mismatched category or action must be rejected
    const wrongCatOut = await handlePostToolUseHook(
      {
        event: "PostToolUse",
        tool_name: "delete_file",
        approval_id: nestedTarget.approval_id,
      },
      trust
    );
    assert.equal(wrongCatOut.recorded, false);
    const wrongActionOut = await handlePostToolUseHook(
      {
        event: "PostToolUse",
        tool_name: "send_message",
        approval_id: nestedTarget.approval_id,
      },
      trust
    );
    assert.equal(wrongActionOut.recorded, false);
    assert.ok(
      (await trust.listPending()).some((r) => r.approval_id === nestedTarget.approval_id)
    );
  } finally {
    await cleanup();
  }
});

test("evaluateGuardHook classifies perry_watchers actions strictly", async () => {
  const { trust, cleanup } = await setupTrust();
  try {
    for (const action of ["list", "get", "due", "render_setup", "can_auto_act"]) {
      assert.equal(
        classifyToolCategory("perry_watchers", { action }),
        "read_only",
        `expected read_only for perry_watchers.${action}`
      );
      const res = await evaluateGuardHook(
        { tool_name: "mcp__perry-agent__perry_watchers", tool_input: { action } },
        trust
      );
      assert.equal(res.decision, "allow", `expected allow for perry_watchers.${action}`);
    }

    for (const action of ["record_check", "ack_deferred", "pause", "resume"]) {
      assert.equal(
        classifyToolCategory("perry_watchers", { action }),
        "drafts_and_vault",
        `expected drafts_and_vault for perry_watchers.${action}`
      );
    }

    for (const action of ["upsert", "set_mode"]) {
      assert.equal(
        classifyToolCategory("perry_watchers", { action, action_mode: "notify_only" }),
        "drafts_and_vault"
      );
      assert.equal(classifyToolCategory("perry_watchers", { action }), "drafts_and_vault");

      for (const dangerousInput of [
        { action, action_mode: "auto_act" },
        { action, action_mode: " AUTO_ACT " },
        { action, auto_action: { category: "calendar_write" } },
        { action, auto_action: null },
        { action, confirmed_auto_act: true },
        { action, confirmed_auto_act: false },
      ]) {
        assert.equal(
          classifyToolCategory("perry_watchers", dangerousInput),
          null,
          `expected fail-closed null for ${JSON.stringify(dangerousInput)}`
        );
        const res = await evaluateGuardHook(
          { tool_name: "perry_watchers", tool_input: dangerousInput },
          trust
        );
        assert.equal(res.decision, "ask");
      }
    }

    assert.equal(classifyToolCategory("perry_watchers", { action: "delete" }), null);
    const deleteRes = await evaluateGuardHook(
      { tool_name: "mcp__perry-agent__perry_watchers", tool_input: { action: "delete" } },
      trust
    );
    assert.equal(deleteRes.decision, "ask");
  } finally {
    await cleanup();
  }
});

test("evaluateGuardHook consumes single-use 120s local grant on ask, never overrides deny or payments", async () => {
  const { dir, trust, cleanup } = await setupTrust();
  const grantsDir = path.join(dir, "grants");
  const watcherId = randomUUID();
  try {
    await issueWatcherGrant({
      watcherId,
      category: "calendar_write",
      allowedTools: ["create_event"],
      grantsDir,
    });
    if (process.platform !== "win32") {
      await chmod(grantsDir, 0o700);
    }

    // Mismatched tool does not consume the grant
    const wrongTool = await evaluateGuardHook(
      { tool_name: "update_event" },
      trust,
      { grantsDir }
    );
    assert.equal(wrongTool.decision, "ask");

    // First matching call consumes the grant and allows
    const firstAllow = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(firstAllow.decision, "allow");
    assert.equal(firstAllow.reason, `watcher_auto_act:${watcherId}`);

    // Second matching call fails closed back to ask (single-use)
    const secondAsk = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(secondAsk.decision, "ask");

    // Global deny acts as kill-switch and MUST NOT consume grant
    await issueWatcherGrant({
      watcherId,
      category: "calendar_write",
      allowedTools: ["create_event"],
      grantsDir,
    });
    await trust.tighten("calendar_write", "deny");
    const denied = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(denied.decision, "deny");

    // Restoring policy to ask shows grant was not consumed during deny
    await trust.setPolicyOutOfBand("calendar_write", "ask");
    const afterRestore = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(afterRestore.decision, "allow");
    assert.equal(afterRestore.reason, `watcher_auto_act:${watcherId}`);

    // Expired grant fails closed to ask
    await issueWatcherGrant({
      watcherId,
      category: "calendar_write",
      allowedTools: ["create_event"],
      nowMs: Date.now() - 121_000,
      grantsDir,
    });
    const expired = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(expired.decision, "ask");

    // Forged payments grant is ignored even if a mock policy returns "ask"
    const forgedId = randomUUID();
    const nowMs = Date.now();
    await writeFile(
      path.join(grantsDir, `grant-${forgedId}.json`),
      JSON.stringify({
        grant_id: forgedId,
        watcher_id: watcherId,
        category: "payments",
        allowed_tools: ["pay_invoice"],
        issued_at_ms: nowMs,
        expires_at_ms: nowMs + 60_000,
      }),
      { mode: 0o600 }
    );
    const payAsk = await evaluateGuardHook(
      { tool_name: "pay_invoice" },
      { check: async () => ({ mode: "ask", allowed: false }) },
      { grantsDir }
    );
    assert.equal(payAsk.decision, "ask");

    const payDeny = await evaluateGuardHook(
      { tool_name: "pay_invoice" },
      trust,
      { grantsDir }
    );
    assert.equal(payDeny.decision, "deny");
  } finally {
    await cleanup();
  }
});

test("evaluateGuardHook never uses grants for perry_* tools, respects allowWatcherGrants: false, category mismatch, auto mode, and I/O errors", async () => {
  const { dir, trust, cleanup } = await setupTrust();
  const grantsDir = path.join(dir, "grants");
  const watcherId = randomUUID();
  try {
    // 1. drafts_and_vault grant without allowed_tools must NOT unlock perry_* tools
    await trust.setPolicyOutOfBand("drafts_and_vault", "ask");
    const vaultGrant = await issueWatcherGrant({
      watcherId,
      category: "drafts_and_vault",
      grantsDir,
    });
    if (process.platform !== "win32") {
      await chmod(grantsDir, 0o700);
    }

    for (const [toolName, toolInput] of [
      ["perry_watchers", { action: "pause" }],
      ["perry_watchers", { action: "record_check" }],
      ["perry_memory", { action: "upsert" }],
      ["perry_trust", { action: "tighten" }],
      ["mcp__perry-agent__perry_memory", { action: "upsert" }],
    ] as const) {
      const res = await evaluateGuardHook(
        { tool_name: toolName, tool_input: toolInput },
        trust,
        { grantsDir }
      );
      assert.equal(res.decision, "ask", `expected grant blocked for ${toolName}.${toolInput.action}`);
    }
    const afterPerryCalls = await readdir(grantsDir);
    assert.ok(
      afterPerryCalls.includes(`grant-${vaultGrant.grant_id}.json`),
      "drafts_and_vault grant must remain unconsumed after perry_* calls"
    );

    // 2. allowWatcherGrants: false skips grant consumption
    const calGrant = await issueWatcherGrant({
      watcherId,
      category: "calendar_write",
      allowedTools: ["create_event"],
      grantsDir,
    });
    const disabledRes = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir, allowWatcherGrants: false }
    );
    assert.equal(disabledRes.decision, "ask");

    // 3. Category mismatch leaves grant unconsumed
    const mismatchRes = await evaluateGuardHook(
      { tool_name: "send_email" },
      trust,
      { grantsDir }
    );
    assert.equal(mismatchRes.decision, "ask");

    // 4. Global "auto" returns allow without consuming the grant
    await trust.setPolicyOutOfBand("calendar_write", "auto");
    const autoRes = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(autoRes.decision, "allow");
    assert.doesNotMatch(autoRes.reason ?? "", /^watcher_auto_act:/);

    await trust.setPolicyOutOfBand("calendar_write", "ask");
    const consumedAfterChecks = await evaluateGuardHook(
      { tool_name: "create_event" },
      trust,
      { grantsDir }
    );
    assert.equal(consumedAfterChecks.decision, "allow");
    assert.equal(consumedAfterChecks.reason, `watcher_auto_act:${watcherId}`);
    assert.equal(
      (await readdir(grantsDir)).includes(`grant-${calGrant.grant_id}.json`),
      false
    );

    // 5. Unexpected I/O error while reading grant file fails closed to "ask" without throwing
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const unreadableGrant = await issueWatcherGrant({
        watcherId,
        category: "calendar_write",
        allowedTools: ["create_event"],
        grantsDir,
      });
      const unreadablePath = path.join(grantsDir, `grant-${unreadableGrant.grant_id}.json`);
      await chmod(unreadablePath, 0o000);
      try {
        const ioErrRes = await evaluateGuardHook(
          { tool_name: "create_event" },
          trust,
          { grantsDir }
        );
        assert.equal(ioErrRes.decision, "ask");
      } finally {
        await chmod(unreadablePath, 0o600);
      }
    }
  } finally {
    await cleanup();
  }
});

test("security fix wave: compact payment tokens classify as payments and perry-prefixed variants never consume grants", async () => {
  const { dir, trust, cleanup } = await setupTrust();
  const grantsDir = path.join(dir, "grants");
  const watcherId = randomUUID();
  try {
    await trust.setPolicyOutOfBand("comms_send", "ask");
    const commsGrant = await issueWatcherGrant({
      watcherId,
      category: "comms_send",
      grantsDir,
    });
    if (process.platform !== "win32") {
      await chmod(grantsDir, 0o700);
    }

    for (const paymentTool of [
      "send_email_and_withdraw",
      "gmail_send_createpayment",
      "slack_post_wiretransfer",
    ]) {
      assert.equal(classifyToolCategory(paymentTool), "payments", paymentTool);
      const res = await evaluateGuardHook(
        { tool_name: paymentTool },
        trust,
        { grantsDir }
      );
      assert.equal(res.decision, "deny", `expected deny for ${paymentTool}`);
    }

    for (const perryVariant of [
      "mcp__perry__perry_trust",
      "perry.approvals",
      "mcp__my-perry__send_email",
    ]) {
      const res = await evaluateGuardHook(
        { tool_name: perryVariant },
        trust,
        { grantsDir }
      );
      assert.equal(res.decision, "ask", `expected ask for ${perryVariant}`);
      assert.doesNotMatch(res.reason ?? "", /^watcher_auto_act:/);
    }

    const remaining = await readdir(grantsDir);
    assert.ok(
      remaining.includes(`grant-${commsGrant.grant_id}.json`),
      "comms_send grant must remain unconsumed"
    );
  } finally {
    await cleanup();
  }
});

test("evaluateGuardHook and handlePostToolUseHook support Antigravity toolCall envelope and namespaced prefixes", async () => {
  const { dir, trust, cleanup } = await setupTrust();
  const grantsDir = path.join(dir, "grants");
  const watcherId = randomUUID();
  try {
    await trust.setPolicyOutOfBand("comms_send", "ask");
    const commsGrant = await issueWatcherGrant({
      watcherId,
      category: "comms_send",
      grantsDir,
    });
    if (process.platform !== "win32") {
      await chmod(grantsDir, 0o700);
    }

    // Valid Antigravity toolCall payloads and namespaced Perry prefixes
    const allowTasks = await evaluateGuardHook(
      {
        platform: "antigravity",
        toolCall: {
          id: "t1",
          name: "mcp_perry-agent_perry_tasks",
          args: { action: "list" },
        },
      },
      trust,
      { grantsDir }
    );
    assert.equal(allowTasks.decision, "allow");

    const allowUnderscorePrefix = await evaluateGuardHook(
      {
        platform: "antigravity",
        toolCall: {
          id: "t1b",
          name: "mcp_perry_agent_perry_tasks",
          args: { action: "list" },
        },
      },
      trust,
      { grantsDir }
    );
    assert.equal(allowUnderscorePrefix.decision, "allow");

    const askWatchersAutoAct = await evaluateGuardHook(
      {
        platform: "antigravity",
        toolCall: {
          id: "t2",
          name: "perry-agent/perry_watchers",
          args: { action: "upsert", action_mode: "auto_act" },
        },
      },
      trust,
      { grantsDir }
    );
    assert.equal(askWatchersAutoAct.decision, "ask");

    const askComms = await evaluateGuardHook(
      {
        platform: "antigravity",
        toolCall: { id: "t3", name: "mcp__gmail__send_email", args: {} },
      },
      trust,
      { grantsDir, allowWatcherGrants: false }
    );
    assert.equal(askComms.decision, "ask");
    assert.match(askComms.reason ?? "", /comms_send/);

    const denyPayment = await evaluateGuardHook(
      {
        platform: "antigravity",
        toolCall: { id: "t4", name: "stripe_charge", args: {} },
      },
      trust,
      { grantsDir }
    );
    assert.equal(denyPayment.decision, "deny");
    assert.match(denyPayment.reason ?? "", /payments/);

    // Empty/malformed toolCall payloads fail closed to ask
    for (const badPayload of [
      { toolCall: {} },
      { toolCall: { name: "" } },
      { toolCall: { name: "", args: {} }, tool_name: "Read" },
      { toolCall: { name: 123 as unknown as string } },
      { toolCall: "bad" as unknown as { name: string } },
      { toolCall: [] as unknown as { name: string } },
      {
        toolCall: {
          name: "mcp_perry-agent_perry_watchers",
          args: [] as unknown as Record<string, unknown>,
        },
      },
      {
        toolCall: {
          name: "mcp_perry-agent_perry_watchers",
          args: null as unknown as Record<string, unknown>,
        },
        tool_input: { action: "list" },
      },
    ]) {
      const res = await evaluateGuardHook(badPayload, trust, { grantsDir });
      assert.equal(res.decision, "ask", `expected ask for ${JSON.stringify(badPayload)}`);
    }

    // Spoofed Antigravity tool prefixes fail closed and never consume grants
    for (const spoofed of ["mcp_evil_perry_trust", "mcp_my-perry_send_email"]) {
      const res = await evaluateGuardHook(
        {
          platform: "antigravity",
          toolCall: { name: spoofed, args: {} },
        },
        trust,
        { grantsDir }
      );
      assert.equal(res.decision, "ask", `expected ask for spoofed ${spoofed}`);
      assert.doesNotMatch(res.reason ?? "", /^watcher_auto_act:/);
    }
    const remaining = await readdir(grantsDir);
    assert.ok(
      remaining.includes(`grant-${commsGrant.grant_id}.json`),
      "comms_send grant must remain unconsumed after spoofed Antigravity prefixes"
    );

    // PostToolUse resolves pending approval from toolCall envelope and error field
    const pendingDelete = await trust.requestApproval({
      category: "file_delete",
      action: "delete_file",
      preview: "Delete old.log",
      platform: "antigravity",
    });
    const postRes = await handlePostToolUseHook(
      {
        platform: "antigravity",
        toolCall: { name: "delete_file", args: {} },
        error: "denied",
      },
      trust
    );
    assert.equal(postRes.recorded, true);
    assert.equal(postRes.approval_id, pendingDelete.approval_id);
    assert.equal(postRes.status, "failed");

    // Nested approval_id inside toolCall.args must be ignored (cannot disambiguate two pending approvals)
    await trust.requestApproval({
      category: "comms_send",
      action: "send_email",
      preview: "Competing send_email approval",
      platform: "antigravity",
    });
    const nestedTarget = await trust.requestApproval({
      category: "comms_send",
      action: "send_email",
      preview: "Nested toolCall.args spoofing test",
      platform: "antigravity",
    });
    const nestedPost = await handlePostToolUseHook(
      {
        platform: "antigravity",
        toolCall: {
          name: "mcp__gmail__send_email",
          args: { approval_id: nestedTarget.approval_id },
        },
      },
      trust
    );
    assert.equal(nestedPost.recorded, false);
    assert.ok(
      (await trust.listPending()).some((r) => r.approval_id === nestedTarget.approval_id)
    );
  } finally {
    await cleanup();
  }
});
