import test from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { TrustManager } from "../../src/core/trust.js";
import {
  WATCHER_GRANT_TTL_MS,
  consumeMatchingWatcherGrant,
  issueWatcherGrant,
  resolveWatcherGrantsDir,
} from "../../src/security/watcher-grants.js";
import {
  WatcherManager,
  generateAntigravityWatchersSidecar,
  hashWatcherItemKey,
} from "../../src/core/watchers.js";
import type { WatcherStateData } from "../../src/types.js";

async function withTempWatchers(
  fn: (ctx: {
    dir: string;
    vaultDir: string;
    grantsDir: string;
    store: VaultStore;
    trust: TrustManager;
    manager: WatcherManager;
  }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-watchers-test-"));
  const vaultDir = path.join(dir, "vault");
  const grantsDir = path.join(dir, "grants");
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(vaultDir, key);
  const trust = new TrustManager(store);
  const manager = new WatcherManager(store, trust, { grantsDir });
  try {
    await fn({ dir, vaultDir, grantsDir, store, trust, manager });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function listFilesRecursive(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(cur: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        out.push(full);
      }
    }
  }
  await walk(rootDir);
  return out;
}

test("resolveWatcherGrantsDir follows per-user runtime/tmp convention", () => {
  if (process.platform === "win32") {
    assert.equal(
      resolveWatcherGrantsDir({ LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" }),
      path.join("C:\\Users\\Alice\\AppData\\Local", "perry-agent", "grants")
    );
    return;
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  assert.equal(
    resolveWatcherGrantsDir({ XDG_RUNTIME_DIR: "/run/user/1000" }),
    path.join("/run/user/1000", "perry-agent", "grants")
  );
  assert.equal(
    resolveWatcherGrantsDir({}),
    path.join(os.tmpdir(), `perry-agent-${uid}`, "grants")
  );
});

test("watcher grants: issue, single-use consume, expiry pruning, mismatch isolation, and race safety", async () => {
  await withTempWatchers(async ({ grantsDir }) => {
    const baseMs = 1_766_400_000_000;

    // payments rejected on issue & null on consume
    await assert.rejects(() =>
      issueWatcherGrant({
        watcherId: "11111111-1111-4111-8111-111111111111",
        category: "payments" as never,
        nowMs: baseMs,
        grantsDir,
      })
    );
    // wildcard / invalid tools rejected
    for (const badTool of ["*", "gcal.*", "gcal?create", "", "has space"]) {
      await assert.rejects(() =>
        issueWatcherGrant({
          watcherId: "11111111-1111-4111-8111-111111111111",
          category: "calendar_write",
          allowedTools: [badTool],
          nowMs: baseMs,
          grantsDir,
        })
      );
    }

    const grant = await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "calendar_write",
      allowedTools: ["mcp__gcal__create_event"],
      nowMs: baseMs,
      grantsDir,
    });
    assert.equal(grant.expires_at_ms - grant.issued_at_ms, WATCHER_GRANT_TTL_MS);

    // payments consume always null and leaves grant intact
    assert.equal(
      await consumeMatchingWatcherGrant("payments", "mcp__gcal__create_event", {
        nowMs: baseMs + 1000,
        grantsDir,
      }),
      null
    );
    // category mismatch leaves grant intact
    assert.equal(
      await consumeMatchingWatcherGrant("comms_send", "mcp__gcal__create_event", {
        nowMs: baseMs + 1000,
        grantsDir,
      }),
      null
    );
    // tool mismatch leaves grant intact
    assert.equal(
      await consumeMatchingWatcherGrant("calendar_write", "mcp__gcal__delete_event", {
        nowMs: baseMs + 1000,
        grantsDir,
      }),
      null
    );

    // exact match consumes atomically once; second consume returns null
    const consumed1 = await consumeMatchingWatcherGrant(
      "calendar_write",
      "mcp__gcal__create_event",
      { nowMs: baseMs + 1000, grantsDir }
    );
    assert.equal(consumed1?.grant_id, grant.grant_id);
    const consumed2 = await consumeMatchingWatcherGrant(
      "calendar_write",
      "mcp__gcal__create_event",
      { nowMs: baseMs + 1000, grantsDir }
    );
    assert.equal(consumed2, null);

    // expired grant returns null and is pruned from disk
    await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "calendar_write",
      nowMs: baseMs,
      grantsDir,
    });
    assert.equal((await readdir(grantsDir)).length, 1);
    const expired = await consumeMatchingWatcherGrant(
      "calendar_write",
      "mcp__gcal__create_event",
      { nowMs: baseMs + WATCHER_GRANT_TTL_MS + 1, grantsDir }
    );
    assert.equal(expired, null);
    assert.equal((await readdir(grantsDir)).length, 0);

    // concurrent double-consume awards grant to exactly 1 caller
    const raced = await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "comms_send",
      allowedTools: ["gmail.send_draft"],
      nowMs: baseMs,
      grantsDir,
    });
    const results = await Promise.all([
      consumeMatchingWatcherGrant("comms_send", "gmail.send_draft", {
        nowMs: baseMs + 10,
        grantsDir,
      }),
      consumeMatchingWatcherGrant("comms_send", "gmail.send_draft", {
        nowMs: baseMs + 10,
        grantsDir,
      }),
      consumeMatchingWatcherGrant("comms_send", "gmail.send_draft", {
        nowMs: baseMs + 10,
        grantsDir,
      }),
    ]);
    const winners = results.filter((r) => r !== null);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]?.grant_id, raced.grant_id);
  });
});

test("watcher grants reject unsafe permissions and symlinks on POSIX", async () => {
  if (process.platform === "win32") return;
  await withTempWatchers(async ({ dir }) => {
    const looseDir = path.join(dir, "loose-grants");
    await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "calendar_write",
      grantsDir: looseDir,
    });
    await chmod(looseDir, 0o755);
    await assert.rejects(() =>
      issueWatcherGrant({
        watcherId: "11111111-1111-4111-8111-111111111111",
        category: "calendar_write",
        grantsDir: looseDir,
      })
    );
    assert.equal(
      await consumeMatchingWatcherGrant("calendar_write", "any_tool", {
        grantsDir: looseDir,
      }),
      null
    );

    const realTarget = path.join(dir, "real-grants");
    const linkDir = path.join(dir, "link-grants");
    await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "calendar_write",
      grantsDir: realTarget,
    });
    await symlink(realTarget, linkDir);
    await assert.rejects(() =>
      issueWatcherGrant({
        watcherId: "11111111-1111-4111-8111-111111111111",
        category: "calendar_write",
        grantsDir: linkDir,
      })
    );
    assert.equal(
      await consumeMatchingWatcherGrant("calendar_write", "any_tool", {
        grantsDir: linkDir,
      }),
      null
    );
  });
});

test("WatcherManager.upsert validates fields and hashes seed_seen_keys without plaintext leak", async () => {
  await withTempWatchers(async ({ vaultDir, manager }) => {
    // invalid UUID, interval, max_actions_per_hour, payments, wildcard, active_hours
    await assert.rejects(() =>
      manager.upsert({
        id: "not-a-uuid",
        title: "Bad id",
        source_kind: "calendar",
        condition: "new booking",
      })
    );
    for (const badInterval of [0, 4, 1441, 15.5]) {
      await assert.rejects(() =>
        manager.upsert({
          title: "Bad interval",
          source_kind: "calendar",
          condition: "new booking",
          interval_minutes: badInterval,
        })
      );
    }
    for (const badMax of [0, 21, 2.5]) {
      await assert.rejects(() =>
        manager.upsert({
          title: "Bad max",
          source_kind: "calendar",
          condition: "new booking",
          action_mode: "auto_act",
          confirmed_auto_act: true,
          auto_action: {
            category: "calendar_write",
            instruction: "copy",
            target_scope: "Stability only",
            max_actions_per_hour: badMax,
          },
        })
      );
    }
    await assert.rejects(() =>
      manager.upsert({
        title: "Payments banned",
        source_kind: "email",
        condition: "invoice",
        action_mode: "auto_act",
        confirmed_auto_act: true,
        auto_action: {
          category: "payments" as never,
          instruction: "pay invoice",
          target_scope: "bank",
        },
      })
    );
    await assert.rejects(() =>
      manager.upsert({
        title: "Wildcard banned",
        source_kind: "calendar",
        condition: "new booking",
        action_mode: "auto_act",
        confirmed_auto_act: true,
        auto_action: {
          category: "calendar_write",
          instruction: "copy",
          target_scope: "Stability",
          allowed_tools: ["gcal_*"],
        },
      })
    );
    await assert.rejects(() =>
      manager.upsert({
        title: "Unconfirmed auto_act",
        source_kind: "calendar",
        condition: "new booking",
        action_mode: "auto_act",
        auto_action: {
          category: "calendar_write",
          instruction: "copy",
          target_scope: "Stability",
        },
      })
    );
    await assert.rejects(() =>
      manager.upsert(
        {
          title: "CLI auto_act forbidden",
          source_kind: "calendar",
          condition: "new booking",
          action_mode: "auto_act",
          confirmed_auto_act: true,
          auto_action: {
            category: "calendar_write",
            instruction: "copy",
            target_scope: "Stability",
          },
        },
        { allowAutoAct: false }
      )
    );
    await assert.rejects(() =>
      manager.upsert({
        title: "Bad hours",
        source_kind: "calendar",
        condition: "new booking",
        active_hours: { start: "25:00", end: "23:00" },
      })
    );

    const rawSecretKey = "evt-kirill-vocal-session-8floor-secret";
    const created = await manager.upsert({
      title: "Studios",
      source_kind: "calendar",
      condition: "New event matching Kirill",
      seed_seen_keys: [rawSecretKey, `  ${rawSecretKey}  `],
    });
    const expectedHash = hashWatcherItemKey("calendar", rawSecretKey);
    assert.match(expectedHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(created.state.seen_hashes, [expectedHash]);
    assert.equal(created.state.last_status, "ok_silent");
    assert.equal(created.watcher.interval_minutes, 15);
    assert.equal(created.watcher.action_mode, "notify_only");
    assert.equal(created.watcher.urgency, "normal");

    // Verify raw key never appears in encrypted .enc files
    const encFiles = (await listFilesRecursive(vaultDir)).filter((f) => f.endsWith(".enc"));
    assert.ok(encFiles.length > 0);
    for (const filePath of encFiles) {
      const content = await readFile(filePath);
      assert.equal(content.toString("latin1").includes(rawSecretKey), false);
    }
  });
});

test("partial upsert on auto_act watcher preserves benign edits and demands fresh consent on scope changes", async () => {
  await withTempWatchers(async ({ manager }) => {
    const t0 = new Date("2026-12-22T10:00:00Z");
    const t1 = new Date("2026-12-22T11:00:00Z");
    const t2 = new Date("2026-12-22T12:00:00Z");

    const created = await manager.upsert(
      {
        title: "Studios",
        source_kind: "calendar",
        condition: "8Floor booking with Kirill",
        interval_minutes: 15,
        action_mode: "auto_act",
        confirmed_auto_act: true,
        auto_action: {
          category: "calendar_write",
          instruction: "Copy booking to Stability",
          target_scope: "Stability calendar only",
          allowed_tools: ["mcp__gcal__create_event"],
          max_actions_per_hour: 5,
          notify_on_action: true,
        },
      },
      { approvedVia: "interactive_chat", now: t0 }
    );
    assert.equal(created.watcher.action_mode, "auto_act");
    assert.equal(created.watcher.auto_action?.approved_at, t0.toISOString());

    // Omitting action_mode + changing benign metadata or lowering max_actions_per_hour preserves approval
    // (even when allowAutoAct is false, like CLI metadata edit)
    const benign = await manager.upsert(
      {
        id: created.id,
        title: "Studios (renamed)",
        source_kind: "calendar",
        condition: "8Floor booking with Kirill",
        interval_minutes: 30,
        active_hours: { start: "09:00", end: "22:00" },
        urgency: "urgent",
        suggested_action: "Check Stability",
        auto_action: {
          category: "calendar_write",
          instruction: "Copy booking to Stability",
          target_scope: "Stability calendar only",
          allowed_tools: ["mcp__gcal__create_event"],
          max_actions_per_hour: 3,
          notify_on_action: false,
        },
      },
      { allowAutoAct: false, now: t1 }
    );
    assert.equal(benign.watcher.action_mode, "auto_act");
    assert.equal(benign.watcher.title, "Studios (renamed)");
    assert.equal(benign.watcher.interval_minutes, 30);
    assert.equal(benign.watcher.auto_action?.max_actions_per_hour, 3);
    assert.equal(benign.watcher.auto_action?.notify_on_action, false);
    assert.equal(benign.watcher.auto_action?.approved_at, t0.toISOString());
    assert.equal(benign.watcher.auto_action?.approved_via, "interactive_chat");

    // Scope-widening edits MUST fail without fresh confirmed_auto_act: true
    const wideningCases = [
      { condition: "ANY calendar booking" },
      { source_kind: "email" as const },
      {
        auto_action: {
          category: "comms_send" as const,
          instruction: "Copy booking to Stability",
          target_scope: "Stability calendar only",
          allowed_tools: ["mcp__gcal__create_event"],
        },
      },
      {
        auto_action: {
          category: "calendar_write" as const,
          instruction: "Delete and recreate booking",
          target_scope: "Stability calendar only",
          allowed_tools: ["mcp__gcal__create_event"],
        },
      },
      {
        auto_action: {
          category: "calendar_write" as const,
          instruction: "Copy booking to Stability",
          target_scope: "All calendars",
          allowed_tools: ["mcp__gcal__create_event"],
        },
      },
      {
        auto_action: {
          category: "calendar_write" as const,
          instruction: "Copy booking to Stability",
          target_scope: "Stability calendar only",
          allowed_tools: ["mcp__gcal__create_event", "mcp__gcal__update_event"],
        },
      },
      {
        auto_action: {
          category: "calendar_write" as const,
          instruction: "Copy booking to Stability",
          target_scope: "Stability calendar only",
          allowed_tools: ["mcp__gcal__create_event"],
          max_actions_per_hour: 4,
        },
      },
    ];

    for (const patch of wideningCases) {
      await assert.rejects(() =>
        manager.upsert({
          id: created.id,
          title: "Studios (renamed)",
          source_kind: patch.source_kind ?? "calendar",
          condition: patch.condition ?? "8Floor booking with Kirill",
          ...(patch.auto_action ? { auto_action: patch.auto_action } : {}),
        })
      );
    }

    // Fresh confirmation with allowAutoAct: false still throws
    await assert.rejects(() =>
      manager.upsert(
        {
          id: created.id,
          title: "Studios",
          source_kind: "calendar",
          condition: "Broader condition",
          confirmed_auto_act: true,
        },
        { allowAutoAct: false, now: t2 }
      )
    );

    // Fresh confirmation via interactive chat succeeds and updates approved_at
    const widened = await manager.upsert(
      {
        id: created.id,
        title: "Studios",
        source_kind: "calendar",
        condition: "Broader condition",
        confirmed_auto_act: true,
      },
      { approvedVia: "interactive_chat", now: t2 }
    );
    assert.equal(widened.watcher.condition, "Broader condition");
    assert.equal(widened.watcher.auto_action?.approved_at, t2.toISOString());

    // Downgrade to notify_only clears auto_action permanently
    const downgraded = await manager.setMode({
      id: created.id,
      action_mode: "notify_only",
    });
    assert.equal(downgraded.watcher.action_mode, "notify_only");
    assert.equal(downgraded.watcher.auto_action, undefined);

    // Re-enabling via CLI without allowAutoAct throws; with cli_tty succeeds
    await assert.rejects(() =>
      manager.setMode(
        {
          id: created.id,
          action_mode: "auto_act",
          confirmed_auto_act: true,
          auto_action: {
            category: "calendar_write",
            instruction: "Copy booking",
            target_scope: "Stability only",
          },
        },
        { allowAutoAct: false }
      )
    );
    const reenabled = await manager.setMode(
      {
        id: created.id,
        action_mode: "auto_act",
        confirmed_auto_act: true,
        auto_action: {
          category: "calendar_write",
          instruction: "Copy booking",
          target_scope: "Stability only",
        },
      },
      { allowAutoAct: true, approvedVia: "cli_tty", now: t2 }
    );
    assert.equal(reenabled.watcher.auto_action?.approved_via, "cli_tty");
  });
});

test("due() filters by platform event coverage, quiet/active hours, and interval", async () => {
  await withTempWatchers(async ({ store, manager }) => {
    await store.put("schedule", "default", {
      timezone: "UTC",
      morning_time: "08:30",
      evening_time: "20:30",
      weekly_day: 0,
      weekly_time: "18:00",
      quiet_hours_start: "22:00",
      quiet_hours_end: "08:00",
      max_notifications_per_hour: 3,
      enabled_rituals: ["morning", "evening", "weekly", "reminders"],
    });

    const emailAuto = await manager.upsert({
      title: "VIP emails",
      source_kind: "email",
      condition: "from boss",
      trigger_mode: "auto",
      active_hours: { start: "09:00", end: "20:00" },
    });
    const ghAuto = await manager.upsert({
      title: "PR reviews",
      source_kind: "github",
      condition: "review requested",
      trigger_mode: "auto",
    });
    const calNotify = await manager.upsert({
      title: "Day calendar",
      source_kind: "calendar",
      condition: "new event",
      trigger_mode: "auto",
      active_hours: { start: "09:00", end: "18:00" },
    });
    const calAutoAct = await manager.upsert({
      title: "Night copy",
      source_kind: "calendar",
      condition: "8Floor booking",
      trigger_mode: "auto",
      active_hours: { start: "09:00", end: "18:00" },
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy to Stability",
        target_scope: "Stability only",
      },
    });

    // Daytime 12:00 UTC:
    const dayNow = new Date("2026-12-22T12:00:00Z");
    const codexDue = await manager.due({ now: dayNow, platform: "codex" });
    assert.equal(codexDue.in_quiet_hours, false);
    assert.deepEqual(
      codexDue.due.map((w) => w.id).sort(),
      [calAutoAct.id, calNotify.id].sort()
    );

    const claudeDue = await manager.due({ now: dayNow, platform: "claude" });
    assert.deepEqual(
      claudeDue.due.map((w) => w.id).sort(),
      [calAutoAct.id, calNotify.id, emailAuto.id].sort()
    );

    const antiDue = await manager.due({ now: dayNow, platform: "antigravity" });
    assert.equal(antiDue.due.length, 4);

    const includeCovered = await manager.due({
      now: dayNow,
      platform: "codex",
      include_event_covered: true,
    });
    assert.equal(includeCovered.due.length, 4);

    // Nighttime 23:30 UTC (in quiet_hours and outside active_hours 09:00-18:00):
    // auto_act stays due; notify_only outside active_hours is skipped; ghAuto (no active_hours) stays due
    const nightNow = new Date("2026-12-22T23:30:00Z");
    const nightDue = await manager.due({ now: nightNow, platform: "antigravity" });
    assert.equal(nightDue.in_quiet_hours, true);
    assert.deepEqual(
      nightDue.due.map((w) => w.id).sort(),
      [calAutoAct.id, ghAuto.id].sort()
    );

    // Recent last_checked_at inside interval skips ghAuto
    await manager.recordCheck({
      id: ghAuto.id,
      status: "error",
      error: "temporary error",
      checked_at: "2026-12-22T23:25:00Z",
    });
    const afterCheck = await manager.due({ now: nightNow, platform: "antigravity" });
    assert.deepEqual(
      afterCheck.due.map((w) => w.id),
      [calAutoAct.id]
    );
  });
});

test("canAutoAct enforces pause, notify_only, trust deny kill-switch, rate limit, and issues 120s grant", async () => {
  await withTempWatchers(async ({ trust, grantsDir, manager }) => {
    const now = new Date("2026-12-22T12:00:00Z");

    const notifyOnly = await manager.upsert({
      title: "Notify only",
      source_kind: "calendar",
      condition: "new event",
    });
    const blockedNotify = await manager.canAutoAct(notifyOnly.id, now);
    assert.equal(blockedNotify.allowed, false);
    assert.equal(blockedNotify.reason, "notify_only");

    const auto = await manager.upsert({
      title: "Auto copy",
      source_kind: "calendar",
      condition: "8Floor booking",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy to Stability",
        target_scope: "Stability only",
        allowed_tools: ["mcp__gcal__create_event"],
        max_actions_per_hour: 2,
      },
    });

    // Allowed: issues single-use grant with +120s TTL
    const ok = await manager.canAutoAct(auto.id, now);
    assert.equal(ok.allowed, true);
    assert.equal(ok.remaining_this_hour, 2);
    assert.equal(ok.category, "calendar_write");
    assert.equal(
      ok.grant_expires_at,
      new Date(now.getTime() + WATCHER_GRANT_TTL_MS).toISOString()
    );
    const consumed = await consumeMatchingWatcherGrant(
      "calendar_write",
      "mcp__gcal__create_event",
      { nowMs: now.getTime() + 1000, grantsDir }
    );
    assert.equal(consumed?.watcher_id, auto.id);

    // Pause blocks
    await manager.pause(auto.id, now);
    const paused = await manager.canAutoAct(auto.id, now);
    assert.equal(paused.allowed, false);
    assert.equal(paused.reason, "watcher_paused");
    await manager.resume(auto.id, now);

    // Global trust === deny kill-switch blocks
    await trust.setPolicyOutOfBand("calendar_write", "deny");
    const denied = await manager.canAutoAct(auto.id, now);
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "trust_denied");
    await trust.setPolicyOutOfBand("calendar_write", "ask");

    // Rate limit blocks once max_actions_per_hour reached
    await manager.recordCheck({
      id: auto.id,
      status: "auto_acted",
      checked_at: now.toISOString(),
      executed_actions: [
        { status: "executed", target: "Stability", preview: "Event 1" },
        { status: "executed", target: "Stability", preview: "Event 2" },
      ],
    });
    const limited = await manager.canAutoAct(auto.id, now);
    assert.equal(limited.allowed, false);
    assert.equal(limited.reason, "rate_limited");
    assert.equal(limited.remaining_this_hour, 0);
  });
});

test("recordCheck enforces Silence-on-Git, error recovery, secret redaction, audit trail on race, and ackDeferred preserves metadata", async () => {
  await withTempWatchers(async ({ vaultDir, store, trust, manager }) => {
    const created = await manager.upsert({
      title: "Studios",
      source_kind: "calendar",
      condition: "8Floor",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy",
        target_scope: "Stability",
        max_actions_per_hour: 1,
      },
    });
    const stateDir = path.join(vaultDir, "events", "watcher_state", created.id);
    const countStateFiles = async () => (await readdir(stateDir)).filter((f) => f.endsWith(".enc")).length;

    const initialFiles = await countStateFiles();
    // Repeated ok_silent with no delta writes 0 new .enc files
    const s1 = await manager.recordCheck({ id: created.id, status: "ok_silent" });
    assert.equal(s1.written, false);
    assert.equal(await countStateFiles(), initialFiles);

    // error writes & redacts perry_v1_* and caps at 300 chars
    const longErr = `failed token perry_v1_secretABC123xyz ${"x".repeat(400)}`;
    const e1 = await manager.recordCheck({
      id: created.id,
      status: "error",
      error: longErr,
      checked_at: "2026-12-22T10:00:00Z",
    });
    assert.equal(e1.written, true);
    assert.equal(e1.state.last_error?.includes("perry_v1_"), false);
    assert.ok((e1.state.last_error?.length ?? 0) <= 300);

    // error -> ok_silent writes 1 file and clears last_error
    const recovered = await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      checked_at: "2026-12-22T10:15:00Z",
    });
    assert.equal(recovered.written, true);
    assert.equal(recovered.state.last_status, "ok_silent");
    assert.equal(recovered.state.last_error, undefined);

    // Deferred alert + ackDeferred preserves last_checked_at and last_status
    const withAlert = await manager.recordCheck({
      id: created.id,
      status: "deferred_quiet",
      new_seen_keys: ["evt-night-1"],
      deferred_alerts: [
        {
          item_key: "evt-night-1",
          title: "Night booking",
          summary: "Kirill 23:00",
        },
      ],
      checked_at: "2026-12-22T23:00:00Z",
    });
    assert.equal(withAlert.written, true);
    assert.equal(withAlert.state.deferred_alerts.length, 1);

    // Duplicate ok_silent with already-seen key writes 0 files
    const dupSilent = await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      new_seen_keys: ["evt-night-1"],
      checked_at: "2026-12-22T23:15:00Z",
    });
    assert.equal(dupSilent.written, false);

    // ackDeferred preserves last_checked_at and last_status
    const acked = await manager.ackDeferred(created.id);
    assert.equal(acked.written, true);
    assert.equal(acked.remaining, 0);
    const afterAck = await manager.get(created.id);
    assert.equal(afterAck.state.last_checked_at, "2026-12-22T23:00:00.000Z");
    assert.equal(afterAck.state.last_status, "deferred_quiet");
    assert.equal(afterAck.state.deferred_alerts.length, 0);
    assert.equal(afterAck.state.acked_deferred_hashes.length, 1);

    // Re-acking empty queue is silent
    const ackedAgain = await manager.ackDeferred(created.id);
    assert.equal(ackedAgain.written, false);

    // Concurrently pause watcher, then report executed_actions -> STILL audited with audit_warnings!
    await manager.pause(created.id);
    const raced = await manager.recordCheck({
      id: created.id,
      status: "auto_acted",
      notified_count: 2,
      checked_at: "2026-12-22T23:30:00Z",
      executed_actions: [
        {
          status: "executed",
          target: "Stability",
          preview: "Copied event A",
          item_key: "evt-a",
          executed_at: "2026-12-22T23:29:00Z",
        },
        {
          status: "failed",
          target: "Stability",
          preview: "Failed event B",
          item_key: "evt-b",
          executed_at: "2026-12-22T23:29:30Z",
        },
      ],
    });
    assert.equal(raced.written, true);
    assert.ok(raced.audit_warnings && raced.audit_warnings.length > 0);
    assert.equal(raced.state.recent_action_timestamps_ms.length, 2);
    assert.equal(raced.state.recent_notification_timestamps_ms.length, 2);

    const audit = await trust.auditLog();
    assert.equal(audit.length, 2);
    assert.ok(audit.every((a) => a.action === `watcher_auto_act:${created.id}`));

    // Delete tombstones both watcher and watcher_state with mergeFields: false
    const del = await manager.delete(created.id);
    assert.deepEqual(del, { deleted: true, id: created.id });
    assert.equal(await store.get("watcher", created.id), null);
    assert.equal(await store.get<WatcherStateData>("watcher_state", created.id), null);
    const watcherHist = await store.getHistory("watcher", created.id);
    const stateHist = await store.getHistory("watcher_state", created.id);
    assert.equal(watcherHist[watcherHist.length - 1]?.tombstone, true);
    assert.equal(stateHist[stateHist.length - 1]?.tombstone, true);
  });
});

test("recordCheck caps seen_hashes at 500 FIFO and deferred_alerts at 50 newest", async () => {
  await withTempWatchers(async ({ manager }) => {
    const w = await manager.upsert({
      title: "High volume",
      source_kind: "web",
      condition: "price drop",
    });

    const seenKeys = Array.from({ length: 520 }, (_, i) => `item-${i}`);
    const alerts = Array.from({ length: 60 }, (_, i) => ({
      item_key: `alert-${i}`,
      title: `Alert ${i}`,
      summary: `Summary ${i}`,
      detected_at: new Date(Date.parse("2026-12-22T00:00:00Z") + i * 60_000).toISOString(),
    }));

    const res = await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      new_seen_keys: seenKeys,
      deferred_alerts: alerts,
      checked_at: "2026-12-22T02:00:00Z",
    });

    assert.equal(res.state.seen_hashes.length, 500);
    assert.equal(res.state.seen_hashes[0], hashWatcherItemKey("web", "item-20"));
    assert.equal(res.state.seen_hashes[499], hashWatcherItemKey("web", "item-519"));
    assert.equal(res.state.deferred_alerts.length, 50);
    assert.equal(res.state.deferred_alerts[0].title, "Alert 10");
    assert.equal(res.state.deferred_alerts[49].title, "Alert 59");
  });
});

test("renderSetup covers antigravity sidecar, claude hybrid, and codex split + native email tip", async () => {
  await withTempWatchers(async ({ store, manager }) => {
    await store.put("schedule", "default", {
      timezone: "Europe/Moscow",
      morning_time: "08:30",
      evening_time: "20:30",
      weekly_day: 0,
      weekly_time: "18:00",
      quiet_hours_start: "22:00",
      quiet_hours_end: "08:00",
      max_notifications_per_hour: 3,
      enabled_rituals: ["morning", "evening", "weekly", "reminders"],
      approved_background_connectors: ["gcal.list_events"],
    });

    await manager.upsert({
      title: "GitHub PRs",
      source_kind: "github",
      condition: "review requested",
      trigger_mode: "auto",
      interval_minutes: 15,
    });
    const autoCal = await manager.upsert({
      title: "Studios",
      source_kind: "calendar",
      condition: "8Floor booking",
      trigger_mode: "auto",
      interval_minutes: 20,
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy to Stability",
        target_scope: "Stability only",
        allowed_tools: ["mcp__gcal__create_event"],
      },
    });
    const paused = await manager.upsert({
      title: "Paused watcher",
      source_kind: "calendar",
      condition: "old rule",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Do not grant",
        target_scope: "None",
        allowed_tools: ["mcp__gcal__forbidden_paused"],
      },
    });
    await manager.pause(paused.id);

    const workspaceDir = path.join(os.tmpdir(), "my-perry-demo");
    const anti = await manager.renderSetup("antigravity", undefined, { workspaceDir });
    assert.equal(anti.strategy, "schedule");
    assert.equal(anti.recommended_interval_minutes, 15);
    assert.ok(anti.sidecar);
    const sidecar = anti.sidecar as {
      display_name?: string;
      args?: string[];
      agent_permissions?: { workspace_uris?: string[]; access_grants?: string[] };
    };
    assert.ok(sidecar.display_name);
    assert.ok(sidecar.args?.[0]?.startsWith("CRON_TZ=Europe/Moscow "));
    assert.ok(
      sidecar.agent_permissions?.workspace_uris?.some((u) => u.startsWith("file://"))
    );
    assert.ok(
      sidecar.agent_permissions?.access_grants?.includes("mcp(gcal/create_event)")
    );
    assert.ok(
      sidecar.agent_permissions?.access_grants?.includes("mcp(gcal/list_events)")
    );
    assert.ok(
      sidecar.agent_permissions?.access_grants?.includes("mcp(perry-agent/perry_watchers)")
    );
    assert.equal(
      sidecar.agent_permissions?.access_grants?.includes("mcp(gcal/forbidden_paused)"),
      false
    );
    assert.match(anti.instructions, /cloud/i);
    assert.match(anti.instructions, /desktop/i);
    assert.match(anti.instructions, /15/);
    assert.doesNotMatch(anti.prompt, /perry mcp --watcher-mode/);

    // Bare external tool remains valid in upsert/setMode, is omitted from Antigravity access_grants, and triggers warnings
    const bareWatcher = await manager.upsert({
      title: "Bare tool watcher",
      source_kind: "calendar",
      condition: "bare tool booking",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Mirror event",
        target_scope: "Mirror calendar",
        allowed_tools: ["calendar_list_events"],
      },
    });
    const antiBare = await manager.renderSetup("antigravity", bareWatcher.id, {
      workspaceDir,
    });
    const bareGrants =
      (
        antiBare.sidecar as {
          agent_permissions?: { access_grants?: string[] };
        }
      ).agent_permissions?.access_grants ?? [];
    assert.equal(bareGrants.includes("calendar_list_events"), false);
    assert.ok(
      antiBare.warnings?.some((w) => w.includes("calendar_list_events")),
      `Expected warning mentioning calendar_list_events, got: ${JSON.stringify(antiBare.warnings)}`
    );

    const claude = await manager.renderSetup("claude");
    assert.equal(claude.strategy, "hybrid");
    assert.match(claude.instructions, /github/i);
    assert.match(claude.instructions, /routine|schedule/i);

    const codex = await manager.renderSetup("codex");
    assert.equal(codex.strategy, "hybrid");
    assert.match(codex.instructions, /event-triggered/i);
    assert.match(codex.instructions, /scheduled/i);
    assert.match(codex.instructions, /gmail|email/i);
    assert.doesNotMatch(codex.instructions, /use google apps script/i);

    const single = await manager.renderSetup("codex", autoCal.id);
    assert.equal(single.strategy, "schedule");
    assert.equal(single.recommended_interval_minutes, 20);

    await assert.rejects(() => manager.renderSetup("codex", ""), /UUID/i);
  });
});

// Keep writeFile import check clean: verify corrupt grant file is ignored safely
test("consumeMatchingWatcherGrant ignores corrupt grant JSON without crashing", async () => {
  await withTempWatchers(async ({ grantsDir }) => {
    const valid = await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "calendar_write",
      grantsDir,
    });
    await writeFile(
      path.join(grantsDir, "grant-00000000-0000-4000-8000-000000000000.json"),
      "{not-json",
      "utf8"
    );
    const consumed = await consumeMatchingWatcherGrant("calendar_write", "any_tool", {
      grantsDir,
    });
    assert.equal(consumed?.grant_id, valid.grant_id);
  });
});

test("fix round 1 regressions: ackDeferred hash check, allowlist filter, seed validation order, last_error preserve, forged grant TTL", async () => {
  await withTempWatchers(async ({ store, grantsDir, manager }) => {
    // 1. ackDeferred rejects non-SHA256 strings (raw text, uppercase hex, short hex)
    const w = await manager.upsert({
      title: "Hash validation",
      source_kind: "calendar",
      condition: "new event",
    });
    for (const badHash of [
      "raw event title with secret",
      "A".repeat(64),
      "0123abcd",
    ]) {
      await assert.rejects(
        () => manager.ackDeferred(w.id, [badHash]),
        /SHA-256|item_hash/i
      );
    }

    // 2. renderSetup("antigravity") filters approved_background_connectors via buildHeadlessAllowlist
    await store.put("schedule", "default", {
      timezone: "UTC",
      morning_time: "08:30",
      evening_time: "20:30",
      weekly_day: 0,
      weekly_time: "18:00",
      quiet_hours_start: "22:00",
      quiet_hours_end: "08:00",
      max_notifications_per_hour: 3,
      enabled_rituals: ["morning", "evening", "weekly", "reminders"],
      approved_background_connectors: [
        "gcal.list_events",
        "shell.exec",
        "gmail.send_email",
        "payments.charge",
      ],
    });
    const autoW = await manager.upsert({
      title: "Scoped auto",
      source_kind: "calendar",
      condition: "8Floor",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy",
        target_scope: "Stability",
        allowed_tools: ["mcp__gcal__create_event"],
      },
    });
    const anti = await manager.renderSetup("antigravity", autoW.id);
    const grants =
      (
        anti.sidecar as {
          agent_permissions?: { access_grants?: string[] };
        }
      ).agent_permissions?.access_grants ?? [];
    assert.ok(grants.includes("mcp(gcal/list_events)"));
    assert.ok(grants.includes("mcp(gcal/create_event)"));
    assert.equal(grants.includes("shell.exec"), false);
    assert.equal(grants.includes("gmail.send_email"), false);
    assert.equal(grants.includes("payments.charge"), false);

    // 3. upsert rejects invalid seed_seen_keys BEFORE creating orphaned watcher record
    const nonArrayId = "22222222-2222-4222-8222-222222222222";
    await assert.rejects(() =>
      manager.upsert({
        id: nonArrayId,
        title: "Orphan non-array",
        source_kind: "calendar",
        condition: "x",
        seed_seen_keys: "not-an-array" as never,
      })
    );
    assert.equal(await store.get("watcher", nonArrayId), null);

    const emptyElemId = "33333333-3333-4333-8333-333333333333";
    await assert.rejects(() =>
      manager.upsert({
        id: emptyElemId,
        title: "Orphan empty seed",
        source_kind: "calendar",
        condition: "x",
        seed_seen_keys: ["valid-key", "   "],
      })
    );
    assert.equal(await store.get("watcher", emptyElemId), null);

    // 4. recordCheck with status: "error" and omitted error preserves previous last_error
    await manager.recordCheck({
      id: w.id,
      status: "error",
      error: "initial failure",
      checked_at: "2026-12-22T10:00:00Z",
    });
    const stillErr = await manager.recordCheck({
      id: w.id,
      status: "error",
      checked_at: "2026-12-22T10:15:00Z",
    });
    assert.equal(stillErr.state.last_error, "initial failure");
    const cleared = await manager.recordCheck({
      id: w.id,
      status: "ok_silent",
      checked_at: "2026-12-22T10:30:00Z",
    });
    assert.equal(cleared.state.last_error, undefined);

    // 5. consumeMatchingWatcherGrant rejects forged grant with TTL > WATCHER_GRANT_TTL_MS
    const nowMs = 1_766_400_000_000;
    const legit = await issueWatcherGrant({
      watcherId: w.id,
      category: "calendar_write",
      nowMs,
      grantsDir,
    });
    const forgedPath = path.join(
      grantsDir,
      "grant-99999999-9999-4999-8999-999999999999.json"
    );
    await writeFile(
      forgedPath,
      JSON.stringify({
        grant_id: "99999999-9999-4999-8999-999999999999",
        watcher_id: w.id,
        category: "calendar_write",
        issued_at_ms: nowMs - 10_000,
        expires_at_ms: nowMs - 10_000 + WATCHER_GRANT_TTL_MS + 60_000,
      }),
      "utf8"
    );
    const consumed = await consumeMatchingWatcherGrant(
      "calendar_write",
      "any_tool",
      { nowMs: nowMs + 1000, grantsDir }
    );
    assert.equal(consumed?.grant_id, legit.grant_id);
  });
});

test("fix round 2 regressions: perry_ isolation, atomic executed_actions, future grant, 51st older alert, whitespace error", async () => {
  await withTempWatchers(async ({ store, trust, grantsDir, manager }) => {
    // 1. renderSetup("antigravity") includes perry_watchers, excludes other SAFE_READ_ONLY_PERRY_TOOLS,
    //    keeps vetted external read-only connectors, and rejects perry_* / payment tools in allowed_tools
    await store.put("schedule", "default", {
      timezone: "UTC",
      morning_time: "08:30",
      evening_time: "20:30",
      weekly_day: 0,
      weekly_time: "18:00",
      quiet_hours_start: "22:00",
      quiet_hours_end: "08:00",
      max_notifications_per_hour: 3,
      enabled_rituals: ["morning", "evening", "weekly", "reminders"],
      approved_background_connectors: ["gcal.list_events"],
    });
    for (const forbiddenTool of [
      "perry_trust",
      "perry_memory",
      "perry_schedule",
      "perry_watchers",
      "stripe.create_payment",
      "bank_pay_bill",
    ]) {
      await assert.rejects(() =>
        manager.upsert({
          title: `Bad tool ${forbiddenTool}`,
          source_kind: "calendar",
          condition: "x",
          action_mode: "auto_act",
          confirmed_auto_act: true,
          auto_action: {
            category: "calendar_write",
            instruction: "Do x",
            target_scope: "Scope",
            allowed_tools: [forbiddenTool],
          },
        })
      );
    }

    const autoW = await manager.upsert({
      title: "External auto",
      source_kind: "calendar",
      condition: "8Floor",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy",
        target_scope: "Stability",
        allowed_tools: ["mcp__gcal__create_event"],
      },
    });
    const anti = await manager.renderSetup("antigravity", autoW.id);
    const grants =
      (
        anti.sidecar as {
          agent_permissions?: { access_grants?: string[] };
        }
      ).agent_permissions?.access_grants ?? [];
    assert.ok(grants.includes("mcp(perry-agent/perry_watchers)"));
    assert.ok(grants.includes("mcp(gcal/list_events)"));
    assert.ok(grants.includes("mcp(gcal/create_event)"));
    for (const otherPerryTool of [
      "perry_session_briefing",
      "perry_tasks",
      "perry_life_tracker",
      "perry_research",
      "perry_memory",
      "perry_comms_snapshot",
      "perry_approvals",
      "perry_handoff",
      "perry_schedule",
    ]) {
      assert.equal(grants.includes(otherPerryTool), false);
      assert.equal(grants.includes(`mcp(perry-agent/${otherPerryTool})`), false);
    }

    // 2. recordCheck validates all executed_actions before writing ANY audit entry
    await assert.rejects(() =>
      manager.recordCheck({
        id: autoW.id,
        status: "auto_acted",
        executed_actions: [
          { status: "executed", target: "Stability", preview: "Event 1" },
          { status: "executed", target: "   ", preview: "Invalid target" },
        ],
      })
    );
    assert.equal((await trust.auditLog()).length, 0);

    // 3. consumeMatchingWatcherGrant ignores future-dated grant (issued_at_ms > nowMs)
    const nowMs = 1_766_400_000_000;
    const futurePath = path.join(
      grantsDir,
      "grant-88888888-8888-4888-8888-888888888888.json"
    );
    const legit = await issueWatcherGrant({
      watcherId: autoW.id,
      category: "calendar_write",
      nowMs,
      grantsDir,
    });
    await writeFile(
      futurePath,
      JSON.stringify({
        grant_id: "88888888-8888-4888-8888-888888888888",
        watcher_id: autoW.id,
        category: "calendar_write",
        issued_at_ms: nowMs + 60_000,
        expires_at_ms: nowMs + 60_000 + WATCHER_GRANT_TTL_MS,
      }),
      "utf8"
    );
    const futureConsumed = await consumeMatchingWatcherGrant(
      "calendar_write",
      "any_tool",
      { nowMs: nowMs + 1000, grantsDir }
    );
    assert.equal(futureConsumed?.grant_id, legit.grant_id);
    const secondTry = await consumeMatchingWatcherGrant(
      "calendar_write",
      "any_tool",
      { nowMs: nowMs + 1000, grantsDir }
    );
    assert.equal(secondTry, null);

    // 4. 51st alert older than all 50 existing deferred_alerts on ok_silent returns written: false
    const vol = await manager.upsert({
      title: "Deferred cap",
      source_kind: "web",
      condition: "price",
    });
    const baseMs = Date.parse("2026-12-22T10:00:00Z");
    const fifty = Array.from({ length: 50 }, (_, i) => ({
      item_key: `new-${i}`,
      title: `New ${i}`,
      summary: `Summary ${i}`,
      detected_at: new Date(baseMs + (i + 1) * 60_000).toISOString(),
    }));
    await manager.recordCheck({
      id: vol.id,
      status: "ok_silent",
      deferred_alerts: fifty,
      checked_at: new Date(baseMs + 60 * 60_000).toISOString(),
    });
    const older51st = await manager.recordCheck({
      id: vol.id,
      status: "ok_silent",
      deferred_alerts: [
        {
          item_key: "ancient-item",
          title: "Ancient",
          summary: "Too old to keep",
          detected_at: new Date(baseMs - 60_000).toISOString(),
        },
      ],
      checked_at: new Date(baseMs + 61 * 60_000).toISOString(),
    });
    assert.equal(older51st.written, false);

    // 5. status: "error" with whitespace-only error preserves previous last_error
    await manager.recordCheck({
      id: vol.id,
      status: "error",
      error: "network timeout",
      checked_at: new Date(baseMs + 62 * 60_000).toISOString(),
    });
    const wsErr = await manager.recordCheck({
      id: vol.id,
      status: "error",
      error: "   ",
      checked_at: new Date(baseMs + 63 * 60_000).toISOString(),
    });
    assert.equal(wsErr.state.last_error, "network timeout");
  });
});

test("ackDeferred persists notificationTimestampsMs atomically in one write even when hash is already acked", async () => {
  await withTempWatchers(async ({ vaultDir, manager }) => {
    const nowMs = Math.floor(Date.now() / 60_000) * 60_000 - 10 * 60_000;
    const w = await manager.upsert({
      title: "Atomic ack",
      source_kind: "calendar",
      condition: "booking",
    });
    const checkedIso = new Date(nowMs - 5 * 60_000).toISOString();
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: checkedIso,
      deferred_alerts: [
        {
          item_key: "evt-atomic",
          title: "Atomic",
          summary: "One write",
          detected_at: checkedIso,
        },
      ],
    });
    const stateDir = path.join(vaultDir, "events", "watcher_state", w.id);
    const before = (await readdir(stateDir)).filter((f) => f.endsWith(".enc")).length;
    const hash = hashWatcherItemKey("calendar", "evt-atomic");

    const first = await manager.ackDeferred(w.id, [hash], {
      notificationTimestampsMs: [nowMs],
      refMs: nowMs,
    });
    assert.deepEqual(first, { remaining: 0, written: true });
    assert.equal((await readdir(stateDir)).filter((f) => f.endsWith(".enc")).length, before + 1);
    const afterFirst = await manager.get(w.id);
    assert.equal(afterFirst.state.last_checked_at, checkedIso);
    assert.equal(afterFirst.state.last_status, "deferred_quiet");
    assert.deepEqual(afterFirst.state.recent_notification_timestamps_ms, [nowMs]);

    // Already-acked hash with a new timestamp still writes; same timestamp is silent
    const second = await manager.ackDeferred(w.id, [hash], {
      notificationTimestampsMs: [nowMs + 1000],
      refMs: nowMs + 1000,
    });
    assert.deepEqual(second, { remaining: 0, written: true });
    const noop = await manager.ackDeferred(w.id, [hash], {
      notificationTimestampsMs: [nowMs + 1000],
      refMs: nowMs + 1000,
    });
    assert.deepEqual(noop, { remaining: 0, written: false });
  });
});

test("security fix wave: unified payment/perry guards, empty allowed_tools rejected, and active grants bound canAutoAct", async () => {
  await withTempWatchers(async ({ trust, grantsDir, manager }) => {
    const now = new Date("2026-12-22T15:00:00Z");
    const forbiddenTools = [
      "createpayment",
      "checkoutcart",
      "withdrawfunds",
      "stripe_charge",
      "paypal_send",
      "mcp__perry__perry_trust",
      "mcp__my-perry__perry_watchers",
      "perry.vault_write",
    ];

    // 1. upsert rejects every forbidden payment/perry tool and explicit allowed_tools: []
    for (const tool of forbiddenTools) {
      await assert.rejects(
        () =>
          manager.upsert({
            title: `Forbidden ${tool}`,
            source_kind: "calendar",
            condition: "x",
            action_mode: "auto_act",
            confirmed_auto_act: true,
            auto_action: {
              category: "calendar_write",
              instruction: "Do x",
              target_scope: "Scope",
              allowed_tools: [tool],
            },
          }),
        /forbidden/i,
        `upsert should reject ${tool}`
      );
      await assert.rejects(
        () =>
          issueWatcherGrant({
            watcherId: "11111111-1111-4111-8111-111111111111",
            category: "calendar_write",
            allowedTools: [tool],
            nowMs: now.getTime(),
            grantsDir,
          }),
        /forbidden/i,
        `issueWatcherGrant should reject ${tool}`
      );
    }

    await assert.rejects(
      () =>
        manager.upsert({
          title: "Empty allowed_tools",
          source_kind: "calendar",
          condition: "x",
          action_mode: "auto_act",
          confirmed_auto_act: true,
          auto_action: {
            category: "calendar_write",
            instruction: "Do x",
            target_scope: "Scope",
            allowed_tools: [],
          },
        }),
      /empty/i
    );
    await assert.rejects(
      () =>
        issueWatcherGrant({
          watcherId: "11111111-1111-4111-8111-111111111111",
          category: "calendar_write",
          allowedTools: [],
          nowMs: now.getTime(),
          grantsDir,
        }),
      /empty/i
    );

    // Harmless names remain allowed
    for (const safeTool of [
      "display_name",
      "google_calendar_create_event",
      "github_list_issues",
      "gmail_send_message",
      "slack_post_message",
      "read_file",
    ]) {
      const ok = await manager.upsert({
        title: `Safe ${safeTool}`,
        source_kind: "calendar",
        condition: "new event",
        action_mode: "auto_act",
        confirmed_auto_act: true,
        auto_action: {
          category: "calendar_write",
          instruction: "Do x",
          target_scope: "Scope",
          allowed_tools: [safeTool],
        },
      });
      assert.deepEqual(ok.watcher.auto_action?.allowed_tools, [safeTool]);
    }

    // 2. generateAntigravityWatchersSidecar strips all forbidden tools even if injected directly
    const sidecar = generateAntigravityWatchersSidecar(
      [
        {
          id: "22222222-2222-4222-8222-222222222222",
          watcher: {
            title: "Injected",
            enabled: true,
            source_kind: "calendar",
            condition: "x",
            trigger_mode: "auto",
            interval_minutes: 15,
            urgency: "normal",
            action_mode: "auto_act",
            auto_action: {
              category: "calendar_write",
              instruction: "Do x",
              target_scope: "Scope",
              allowed_tools: [...forbiddenTools, "google_calendar_create_event"],
              max_actions_per_hour: 1,
              notify_on_action: true,
              approved_at: now.toISOString(),
              approved_via: "interactive_chat",
            },
            created_at: now.toISOString(),
            updated_at: now.toISOString(),
          },
          state: {
            watcher_id: "22222222-2222-4222-8222-222222222222",
            last_status: "ok_silent",
            seen_hashes: [],
            acked_deferred_hashes: [],
            deferred_alerts: [],
            recent_action_timestamps_ms: [],
            recent_notification_timestamps_ms: [],
          },
        },
      ],
      {
        timezone: "UTC",
        morning_time: "08:30",
        evening_time: "20:30",
        weekly_day: 0,
        weekly_time: "18:00",
        quiet_hours_start: "22:00",
        quiet_hours_end: "08:00",
        max_notifications_per_hour: 3,
        enabled_rituals: ["morning", "evening", "weekly", "reminders"],
      },
      "UTC"
    );
    const sidecarGrants =
      (sidecar.agent_permissions as { access_grants?: string[] }).access_grants ?? [];
    for (const tool of forbiddenTools) {
      assert.equal(
        sidecarGrants.includes(tool),
        false,
        `sidecar must exclude forbidden tool ${tool}`
      );
    }
    assert.ok(sidecarGrants.includes("mcp(perry-agent/perry_watchers)"));
    assert.equal(sidecarGrants.includes("google_calendar_create_event"), false);

    // 3. Defense-in-depth: forged category-wide grant and forged empty allowed_tools grant cannot match forbidden tools
    const legit = await issueWatcherGrant({
      watcherId: "11111111-1111-4111-8111-111111111111",
      category: "calendar_write",
      nowMs: now.getTime(),
      grantsDir,
    });
    for (const tool of forbiddenTools) {
      assert.equal(
        await consumeMatchingWatcherGrant("calendar_write", tool, {
          nowMs: now.getTime() + 1000,
          grantsDir,
        }),
        null
      );
    }
    const forgedEmptyId = "99999999-9999-4999-8999-999999999999";
    await writeFile(
      path.join(grantsDir, `grant-${forgedEmptyId}.json`),
      JSON.stringify({
        grant_id: forgedEmptyId,
        watcher_id: "11111111-1111-4111-8111-111111111111",
        category: "comms_send",
        allowed_tools: [],
        issued_at_ms: now.getTime(),
        expires_at_ms: now.getTime() + 60_000,
      }),
      { mode: 0o600 }
    );
    assert.equal(
      await consumeMatchingWatcherGrant("comms_send", "gmail_send_message", {
        nowMs: now.getTime() + 1000,
        grantsDir,
      }),
      null
    );
    // Clean up legit grant so later checks start clean
    const consumedLegit = await consumeMatchingWatcherGrant(
      "calendar_write",
      "google_calendar_create_event",
      { nowMs: now.getTime() + 1000, grantsDir }
    );
    assert.equal(consumedLegit?.grant_id, legit.grant_id);

    // 4. canAutoAct bounds concurrent unrecorded grants against max_actions_per_hour
    const single = await manager.upsert({
      title: "Single per hour",
      source_kind: "calendar",
      condition: "booking",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Copy",
        target_scope: "Stability",
        allowed_tools: ["google_calendar_create_event"],
        max_actions_per_hour: 1,
      },
    });
    const firstGrant = await manager.canAutoAct(single.id, now);
    assert.equal(firstGrant.allowed, true);
    assert.equal(firstGrant.remaining_this_hour, 1);

    const secondUnrecorded = await manager.canAutoAct(single.id, new Date(now.getTime() + 1000));
    assert.equal(secondUnrecorded.allowed, false);
    assert.equal(secondUnrecorded.reason, "rate_limited");
    assert.equal(secondUnrecorded.remaining_this_hour, 0);

    // Once consumed, activeGrants drops to 0 and issuing works again until recorded
    const used = await consumeMatchingWatcherGrant(
      "calendar_write",
      "google_calendar_create_event",
      { nowMs: now.getTime() + 2000, grantsDir }
    );
    assert.equal(used?.watcher_id, single.id);
    const afterConsume = await manager.canAutoAct(single.id, new Date(now.getTime() + 3000));
    assert.equal(afterConsume.allowed, true);
    assert.equal(afterConsume.remaining_this_hour, 1);

    // Once expired, activeGrants drops to 0 as well
    const afterExpiry = await manager.canAutoAct(
      single.id,
      new Date(now.getTime() + 3000 + WATCHER_GRANT_TTL_MS + 1000)
    );
    assert.equal(afterExpiry.allowed, true);
    assert.equal(afterExpiry.remaining_this_hour, 1);

    // After recording execution, usedThisHour hits max_actions_per_hour
    await trust.setPolicyOutOfBand("calendar_write", "ask");
    await manager.recordCheck({
      id: single.id,
      status: "auto_acted",
      checked_at: new Date(now.getTime() + 3000 + WATCHER_GRANT_TTL_MS + 2000).toISOString(),
      executed_actions: [
        { status: "executed", target: "Stability", preview: "Mirror 1" },
      ],
    });
    const afterRecord = await manager.canAutoAct(
      single.id,
      new Date(now.getTime() + 3000 + WATCHER_GRANT_TTL_MS + 3000)
    );
    assert.equal(afterRecord.allowed, false);
    assert.equal(afterRecord.reason, "rate_limited");
  });
});

test("local check-clock enforces interval_minutes across ok_silent with zero vault writes and clears on resume/delete/interval edit", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-clock-test-"));
  try {
    const vaultDir = path.join(dir, "vault");
    const grantsDir = path.join(dir, "grants");
    const checkClockPath = path.join(dir, "watcher-checks.json");
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const trust = new TrustManager(store);
    const manager = new WatcherManager(store, trust, { grantsDir, checkClockPath });

    const created = await manager.upsert({
      title: "Hourly check",
      source_kind: "web",
      condition: "price drop",
      interval_minutes: 15,
    });

    const stateDir = path.join(vaultDir, "events", "watcher_state", created.id);
    const countStateFiles = async () =>
      (await readdir(stateDir)).filter((f) => f.endsWith(".enc")).length;
    const initialFiles = await countStateFiles();

    const t0 = Date.parse("2026-12-25T10:00:00.000Z");
    const silent = await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      checked_at: new Date(t0).toISOString(),
    });
    assert.equal(silent.written, false);
    assert.equal(await countStateFiles(), initialFiles);

    const at5m = await manager.due({ now: new Date(t0 + 5 * 60_000) });
    assert.equal(at5m.due.some((w) => w.id === created.id), false);

    const at16m = await manager.due({ now: new Date(t0 + 16 * 60_000) });
    assert.equal(at16m.due.some((w) => w.id === created.id), true);

    // resume() clears the clock entry so watcher is due immediately
    await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      checked_at: new Date(t0 + 16 * 60_000).toISOString(),
    });
    assert.equal(
      (await manager.due({ now: new Date(t0 + 17 * 60_000) })).due.some((w) => w.id === created.id),
      false
    );
    await manager.pause(created.id, new Date(t0 + 17 * 60_000));
    await manager.resume(created.id, new Date(t0 + 17 * 60_000));
    assert.equal(
      (await manager.due({ now: new Date(t0 + 17 * 60_000) })).due.some((w) => w.id === created.id),
      true
    );

    // upsert() changing enabled false -> true clears the clock entry
    await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      checked_at: new Date(t0 + 17 * 60_000).toISOString(),
    });
    await manager.pause(created.id, new Date(t0 + 18 * 60_000));
    await manager.upsert({
      id: created.id,
      title: "Hourly check",
      source_kind: "web",
      condition: "price drop",
      interval_minutes: 15,
      enabled: true,
    });
    assert.equal(
      (await manager.due({ now: new Date(t0 + 18 * 60_000) })).due.some((w) => w.id === created.id),
      true
    );

    // upsert() changing interval_minutes clears the clock entry
    await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      checked_at: new Date(t0 + 18 * 60_000).toISOString(),
    });
    assert.equal(
      (await manager.due({ now: new Date(t0 + 19 * 60_000) })).due.some((w) => w.id === created.id),
      false
    );
    await manager.upsert({
      id: created.id,
      title: "Hourly check",
      source_kind: "web",
      condition: "price drop",
      interval_minutes: 30,
    });
    assert.equal(
      (await manager.due({ now: new Date(t0 + 19 * 60_000) })).due.some((w) => w.id === created.id),
      true
    );

    // delete() removes the clock entry from disk
    await manager.recordCheck({
      id: created.id,
      status: "ok_silent",
      checked_at: new Date(t0 + 19 * 60_000).toISOString(),
    });
    const beforeDelete = JSON.parse(await readFile(checkClockPath, "utf8")) as Record<string, number>;
    assert.equal(beforeDelete[created.id], t0 + 19 * 60_000);
    await manager.delete(created.id);
    const afterDelete = JSON.parse(await readFile(checkClockPath, "utf8")) as Record<string, number>;
    assert.equal(Object.hasOwn(afterDelete, created.id), false);
    assert.equal(await countStateFiles(), initialFiles + 1); // only tombstone added
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local check-clock degrades safely on corrupt JSON, symlinked file, unwritable dir, and future clock skew", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-clock-bad-"));
  try {
    const vaultDir = path.join(dir, "vault");
    const grantsDir = path.join(dir, "grants");
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const trust = new TrustManager(store);

    const setupWatcher = async (checkClockPath: string) => {
      const manager = new WatcherManager(store, trust, { grantsDir, checkClockPath });
      const created = await manager.upsert({
        title: "Safe check",
        source_kind: "web",
        condition: "status change",
        interval_minutes: 15,
      });
      const stateDir = path.join(vaultDir, "events", "watcher_state", created.id);
      const countStateFiles = async () =>
        (await readdir(stateDir)).filter((f) => f.endsWith(".enc")).length;
      return { manager, id: created.id, countStateFiles };
    };

    const t0 = new Date("2026-12-25T10:00:00.000Z");

    // 1. Corrupt JSON
    const corruptPath = path.join(dir, "corrupt.json");
    await writeFile(corruptPath, "{bad", "utf8");
    const c1 = await setupWatcher(corruptPath);
    const c1Initial = await c1.countStateFiles();
    const d1 = await c1.manager.due({ now: t0 });
    assert.equal(d1.due.some((w) => w.id === c1.id), true);
    const r1 = await c1.manager.recordCheck({
      id: c1.id,
      status: "ok_silent",
      checked_at: t0.toISOString(),
    });
    assert.equal(r1.written, false);
    assert.equal(await c1.countStateFiles(), c1Initial);

    // 2. Symlinked clock file must never be followed or overwritten
    const decoyTarget = path.join(dir, "decoy.txt");
    await writeFile(decoyTarget, "untouched-secret", "utf8");
    const linkPath = path.join(dir, "linked-checks.json");
    await symlink(decoyTarget, linkPath);
    const c2 = await setupWatcher(linkPath);
    const c2Initial = await c2.countStateFiles();
    const d2 = await c2.manager.due({ now: t0 });
    assert.equal(d2.due.some((w) => w.id === c2.id), true);
    const r2 = await c2.manager.recordCheck({
      id: c2.id,
      status: "ok_silent",
      checked_at: t0.toISOString(),
    });
    assert.equal(r2.written, false);
    assert.equal(await c2.countStateFiles(), c2Initial);
    assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
    assert.equal(await readFile(decoyTarget, "utf8"), "untouched-secret");

    // 3. Unwritable parent (regular file used as parent dir)
    const fileAsParent = path.join(dir, "not-a-dir");
    await writeFile(fileAsParent, "x", "utf8");
    const badParentClock = path.join(fileAsParent, "watcher-checks.json");
    const c3 = await setupWatcher(badParentClock);
    const c3Initial = await c3.countStateFiles();
    const d3 = await c3.manager.due({ now: t0 });
    assert.equal(d3.due.some((w) => w.id === c3.id), true);
    const r3 = await c3.manager.recordCheck({
      id: c3.id,
      status: "ok_silent",
      checked_at: t0.toISOString(),
    });
    assert.equal(r3.written, false);
    assert.equal(await c3.countStateFiles(), c3Initial);

    // 4. Future clock skew must not mask a valid vault last_checked_at and self-heals on ok_silent
    const skewedPath = path.join(dir, "skewed.json");
    const c4 = await setupWatcher(skewedPath);
    await c4.manager.recordCheck({
      id: c4.id,
      status: "ok_silent",
      checked_at: new Date(t0.getTime() - 5 * 60_000).toISOString(),
      force_touch_checked_at: true,
    });
    await writeFile(
      skewedPath,
      JSON.stringify({ [c4.id]: t0.getTime() + 60 * 60 * 1000 }),
      { encoding: "utf8", mode: 0o600 }
    );
    const d4 = await c4.manager.due({ now: t0 });
    assert.equal(d4.due.some((w) => w.id === c4.id), false);

    // Self-heal: ok_silent at t0 overwrites the skewed entry; at t0+11m (16m after vault check)
    // the healed clock suppresses due(), and at t0+16m it becomes due again.
    const r4 = await c4.manager.recordCheck({
      id: c4.id,
      status: "ok_silent",
      checked_at: t0.toISOString(),
    });
    assert.equal(r4.written, false);
    assert.equal(
      (await c4.manager.due({ now: new Date(t0.getTime() + 11 * 60_000) })).due.some(
        (w) => w.id === c4.id
      ),
      false
    );
    assert.equal(
      (await c4.manager.due({ now: new Date(t0.getTime() + 16 * 60_000) })).due.some(
        (w) => w.id === c4.id
      ),
      true
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
