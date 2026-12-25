import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { TrustManager } from "../../src/core/trust.js";
import { DEFAULT_SCHEDULE_CONFIG } from "../../src/core/briefing.js";
import { isWithinQuietHours, sendOsNotification } from "../../src/proactive/notifier.js";
import { stat } from "node:fs/promises";
import {
  SAFE_READ_ONLY_PERRY_TOOLS,
  buildHeadlessAllowlist,
  createCliHeadlessInvoker,
  extractRecentSentTimestampsMs,
  extractRecentWatcherNotificationTimestampsMs,
  flushDeferredWatcherAlerts,
  runRitual,
} from "../../src/proactive/runner.js";
import { WatcherManager } from "../../src/core/watchers.js";
import type {
  RitualRunData,
  ScheduleConfig,
  TaskData,
  VaultEventEnvelope,
  WatcherStateData,
} from "../../src/types.js";

async function withTempVault(
  fn: (ctx: { store: VaultStore; trust: TrustManager; vaultDir: string }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-proactive-test-"));
  const vaultDir = path.join(dir, "vault");
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(vaultDir, key);
  const trust = new TrustManager(store);
  try {
    await fn({ store, trust, vaultDir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedSchedule(store: VaultStore, patch: Partial<ScheduleConfig> = {}): Promise<ScheduleConfig> {
  const schedule: ScheduleConfig = {
    ...DEFAULT_SCHEDULE_CONFIG,
    timezone: "UTC",
    enabled_rituals: ["morning", "evening", "weekly", "reminders"],
    approved_background_connectors: [],
    ...patch,
  };
  await store.put("schedule", "default", schedule, { mergeFields: false });
  return schedule;
}

test("isWithinQuietHours handles overnight, same-day, equal bounds, and timezones", () => {
  // Overnight 22:00-08:00 UTC
  assert.equal(isWithinQuietHours(new Date("2026-12-22T22:00:00Z"), "22:00", "08:00", "UTC"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T23:30:00Z"), "22:00", "08:00", "UTC"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T00:00:00Z"), "22:00", "08:00", "UTC"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T07:59:00Z"), "22:00", "08:00", "UTC"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T08:00:00Z"), "22:00", "08:00", "UTC"), false);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T14:00:00Z"), "22:00", "08:00", "UTC"), false);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T21:59:00Z"), "22:00", "08:00", "UTC"), false);

  // Same-day 13:00-15:00 UTC
  assert.equal(isWithinQuietHours(new Date("2026-12-22T12:59:00Z"), "13:00", "15:00", "UTC"), false);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T13:00:00Z"), "13:00", "15:00", "UTC"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T14:59:00Z"), "13:00", "15:00", "UTC"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T15:00:00Z"), "13:00", "15:00", "UTC"), false);

  // Equal window disables quiet hours
  assert.equal(isWithinQuietHours(new Date("2026-12-22T00:00:00Z"), "00:00", "00:00", "UTC"), false);

  // Explicit timezone conversion: 14:00Z is 23:00 in Asia/Tokyo (UTC+9)
  assert.equal(isWithinQuietHours(new Date("2026-12-22T14:00:00Z"), "22:00", "08:00", "Asia/Tokyo"), true);
  assert.equal(isWithinQuietHours(new Date("2026-12-22T14:00:00Z"), "22:00", "08:00", "UTC"), false);
});

test("sendOsNotification enforces quiet hours, rate limit, and sanitization", async () => {
  const schedule: ScheduleConfig = {
    ...DEFAULT_SCHEDULE_CONFIG,
    timezone: "UTC",
    quiet_hours_start: "22:00",
    quiet_hours_end: "08:00",
    max_notifications_per_hour: 2,
  };

  const delivered: Array<{ title: string; body: string }> = [];
  const transport = async (title: string, body: string): Promise<void> => {
    delivered.push({ title, body });
  };

  // Quiet hours blocks push
  const quietRes = await sendOsNotification("Morning", "Plan ready", {
    schedule,
    now: new Date("2026-12-22T23:15:00Z"),
    transport,
  });
  assert.deepEqual(quietRes, { sent: false, reason: "quiet_hours" });
  assert.equal(delivered.length, 0);

  // Rate limit blocks push when recentSentTimestampsMs hits cap within 1h
  const now = new Date("2026-12-22T10:00:00Z");
  const recentFull = [now.getTime() - 10 * 60_000, now.getTime() - 59 * 60_000];
  const rateRes = await sendOsNotification("Morning", "Plan ready", {
    schedule,
    now,
    transport,
    recentSentTimestampsMs: recentFull,
  });
  assert.deepEqual(rateRes, { sent: false, reason: "rate_limited" });
  assert.equal(delivered.length, 0);
  assert.equal(recentFull.length, 2);

  // Entries older than 1h and future entries do not count toward limit
  const recentAllowed = [now.getTime() - 61 * 60_000, now.getTime() - 5 * 60_000, now.getTime() + 60_000];
  const dirtyTitle = `Perry\u0000\n\tPlan ${"A".repeat(200)}`;
  const dirtyBody = `Line1\u0007\nLine2 ${"B".repeat(700)}`;
  const okRes = await sendOsNotification(dirtyTitle, dirtyBody, {
    schedule,
    now,
    transport,
    recentSentTimestampsMs: recentAllowed,
  });
  assert.deepEqual(okRes, { sent: true });
  assert.equal(delivered.length, 1);
  assert.equal(recentAllowed.length, 3);
  assert.equal(/[\u0000-\u001F\u007F]/.test(delivered[0].title), false);
  assert.ok(delivered[0].title.length <= 120);
  assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(delivered[0].body), false);
  assert.ok(delivered[0].body.length <= 500);

  // max_notifications_per_hour === 0 or NaN blocks immediately
  const zeroCapRes = await sendOsNotification("Hi", "Body", {
    schedule: { ...schedule, max_notifications_per_hour: 0 },
    now,
    transport,
  });
  assert.deepEqual(zeroCapRes, { sent: false, reason: "rate_limited" });
  const nanCapRes = await sendOsNotification("Hi", "Body", {
    schedule: { ...schedule, max_notifications_per_hour: Number.NaN },
    now,
    transport,
  });
  assert.deepEqual(nanCapRes, { sent: false, reason: "rate_limited" });
  assert.equal(delivered.length, 1);
});

test("buildHeadlessAllowlist filters wildcards and unsafe write/send/delete/pay tools", () => {
  const allowlist = buildHeadlessAllowlist([
    "*",
    "mcp(*)",
    "gmail_list_messages",
    "list_inbox",
    "get_summary",
    "calendar_get_events",
    "mcp__google_calendar__get_events",
    "calendar_query_events",
    "web_fetch_page",
    "get_sendmail",
    "list_dropdb",
    "list_removetasks",
    "check_out",
    "issue_close",
    "issue_reopen",
    "task_complete",
    "ticket_resolve",
    "ticket_assign",
    "mail_mark_read",
    "mail_flag",
    "data_import",
    "data_export",
    "doc_sign",
    "app_deploy",
    "patch_apply",
    "git_commit",
    "text_replace",
    "db_alter",
    "db_truncate",
    "job_trigger",
    "event_dispatch",
    "fn_invoke",
    "mail_list_inbox",
    "email_get_thread",
    "get_message",
    "get_comment",
    "list_subscribe",
    "list_unsubscribe",
    "bank_withdraw",
    "stock_sell",
    "shop_order",
    "mcp__perry__trust",
    "mcp__perry_agent__transcripts",
    "mcp__perryagent__get_transcripts",
    "perryagent_get_trust",
    "mcp__perry2__list_files",
    "myperry_get_profile",
    "mcp__perry__files_index",
    "mcp__perry__profile",
    "mcp__perry__onboarding",
    "perry:trust",
    "get_and_book",
    "read_and_invite",
    "get_and_publish",
    "get_and_merge",
    "mcp__svc__reserve_get_slot",
    "calendar_cancel_event",
    "calendar_reschedule_event",
    "calendar_event",
    "gmail_deliver",
    "slack_dm",
    "paypal_invoice",
    "stripe_checkout",
    "bank_wire",
    "git_push",
    "eval_code",
    "curl_fetch",
    "spawn_process",
    "browser_click",
    "gmail_send",
    "gmailSendMessage",
    "calendar_write",
    "calendar_create_event",
    "files_delete",
    "stripe_pay",
    "cmd_execute",
    "web_submit",
    "trust_loosen",
    "perry_notify",
    "perry_transcripts",
    "perry_custom_unknown",
    "mail:remove",
    "gmail_list_messages",
    "bad tool name",
  ]);

  for (const safe of SAFE_READ_ONLY_PERRY_TOOLS) {
    assert.ok(allowlist.includes(safe), `Expected safe tool ${safe}`);
  }
  assert.ok(allowlist.includes("gmail_list_messages"));
  assert.ok(allowlist.includes("list_inbox"));
  assert.ok(allowlist.includes("get_summary"));
  assert.ok(allowlist.includes("calendar_get_events"));
  assert.ok(allowlist.includes("mcp__google_calendar__get_events"));
  assert.equal(
    allowlist.filter((t) => t === "gmail_list_messages").length,
    1
  );

  for (const forbidden of [
    "*",
    "mcp(*)",
    "calendar_query_events",
    "web_fetch_page",
    "get_sendmail",
    "list_dropdb",
    "list_removetasks",
    "check_out",
    "issue_close",
    "issue_reopen",
    "task_complete",
    "ticket_resolve",
    "ticket_assign",
    "mail_mark_read",
    "mail_flag",
    "data_import",
    "data_export",
    "doc_sign",
    "app_deploy",
    "patch_apply",
    "git_commit",
    "text_replace",
    "db_alter",
    "db_truncate",
    "job_trigger",
    "event_dispatch",
    "fn_invoke",
    "mail_list_inbox",
    "email_get_thread",
    "get_message",
    "get_comment",
    "list_subscribe",
    "list_unsubscribe",
    "bank_withdraw",
    "stock_sell",
    "shop_order",
    "mcp__perry__trust",
    "mcp__perry_agent__transcripts",
    "mcp__perryagent__get_transcripts",
    "perryagent_get_trust",
    "mcp__perry2__list_files",
    "myperry_get_profile",
    "mcp__perry__files_index",
    "mcp__perry__profile",
    "mcp__perry__onboarding",
    "perry:trust",
    "get_and_book",
    "read_and_invite",
    "get_and_publish",
    "get_and_merge",
    "mcp__svc__reserve_get_slot",
    "calendar_cancel_event",
    "calendar_reschedule_event",
    "calendar_event",
    "gmail_deliver",
    "slack_dm",
    "paypal_invoice",
    "stripe_checkout",
    "bank_wire",
    "git_push",
    "eval_code",
    "curl_fetch",
    "spawn_process",
    "browser_click",
    "gmail_send",
    "gmailSendMessage",
    "calendar_write",
    "calendar_create_event",
    "files_delete",
    "stripe_pay",
    "cmd_execute",
    "web_submit",
    "trust_loosen",
    "perry_notify",
    "perry_transcripts",
    "perry_custom_unknown",
    "mail:remove",
    "bad tool name",
  ]) {
    assert.equal(allowlist.includes(forbidden), false, `Forbidden tool leaked: ${forbidden}`);
  }
});

test("runRitual deduplicates per (ritual_type, local_date), including sidecar and deadline/reminders alias", async () => {
  await withTempVault(async ({ store, trust }) => {
    await seedSchedule(store);
    const now = new Date("2026-12-22T09:00:00Z");
    const sentMessages: Array<{ title: string; body: string }> = [];
    const notify = async (title: string, body: string) => {
      sentMessages.push({ title, body });
      return { sent: true };
    };

    const first = await runRitual(store, trust, "morning", { now, notify });
    assert.equal(first.status, "sent");
    assert.ok(first.summary && first.summary.length > 0);
    assert.equal(sentMessages.length, 1);

    const second = await runRitual(store, trust, "morning", { now, notify });
    assert.equal(second.status, "skipped_duplicate");
    assert.equal(sentMessages.length, 1);

    // Pre-existing sidecar ritual_run for evening blocks duplicate evening push
    await store.put<RitualRunData>(
      "ritual_run",
      "sidecar-evening-1",
      {
        ritual_type: "evening",
        local_date: "2026-12-22",
        status: "completed",
        summary: "Sidecar ran evening check-in",
        delivered_via: "antigravity_sidecar",
        ran_at: "2026-12-22T20:30:00Z",
      },
      { mergeFields: false }
    );
    const eveningDup = await runRitual(store, trust, "evening", {
      now: new Date("2026-12-22T20:35:00Z"),
      notify,
    });
    assert.equal(eveningDup.status, "skipped_duplicate");
    assert.equal(sentMessages.length, 1);

    // Failed run does NOT block retry
    await store.put<RitualRunData>(
      "ritual_run",
      "failed-weekly-1",
      {
        ritual_type: "weekly",
        local_date: "2026-12-22",
        status: "failed",
        ran_at: "2026-12-22T18:00:00Z",
      },
      { mergeFields: false }
    );
    const weeklyRetry = await runRitual(store, trust, "weekly", {
      now: new Date("2026-12-22T18:05:00Z"),
      notify,
    });
    assert.equal(weeklyRetry.status, "sent");
    assert.equal(sentMessages.length, 2);

    // Next local date runs cleanly again
    const nextDay = await runRitual(store, trust, "morning", {
      now: new Date("2026-12-23T09:00:00Z"),
      notify,
    });
    assert.equal(nextDay.status, "sent");
    assert.equal(sentMessages.length, 3);

    // reminders/deadline deduplicate consistently against each other
    await store.put<TaskData>(
      "task",
      "task-due-1",
      {
        title: "Pay taxes",
        status: "open",
        priority: "urgent",
        due_at: "2026-12-22T12:00:00Z",
      },
      { mergeFields: false }
    );
    const deadlineRun = await runRitual(store, trust, "deadline", { now, notify });
    assert.equal(deadlineRun.status, "sent");
    const remindersDup = await runRitual(store, trust, "reminders", { now, notify });
    assert.equal(remindersDup.status, "skipped_duplicate");
  });
});

test("runRitual enforces silence rule for empty reminders and fires when due items or approvals appear", async () => {
  await withTempVault(async ({ store, trust }) => {
    await seedSchedule(store);
    // Add a non-urgent future task and a completed task — neither should trigger reminders
    await store.put<TaskData>(
      "task",
      "task-future",
      {
        title: "Buy summer tickets",
        status: "open",
        priority: "normal",
        due_at: "2027-06-01T10:00:00Z",
      },
      { mergeFields: false }
    );
    await store.put<TaskData>(
      "task",
      "task-done",
      {
        title: "Old urgent task",
        status: "completed",
        priority: "urgent",
        due_at: "2026-12-20T10:00:00Z",
        completed_at: "2026-12-20T11:00:00Z",
      },
      { mergeFields: false }
    );

    const sent: string[] = [];
    let headlessCalled = false;
    const now = new Date("2026-12-22T11:00:00Z");

    const emptyRes = await runRitual(store, trust, "reminders", {
      now,
      activeEngine: "claude",
      invokeHeadless: async () => {
        headlessCalled = true;
        return "should not run";
      },
      notify: async (_t, body) => {
        sent.push(body);
        return { sent: true };
      },
    });
    assert.deepEqual(emptyRes, { status: "skipped_empty" });
    assert.equal(sent.length, 0);
    assert.equal(headlessCalled, false);

    // Adding a pending approval later the same day triggers reminders
    await trust.requestApproval({
      category: "comms_send",
      action: "send_email",
      preview: "Send status update to Alice",
    });

    const reminderRes = await runRitual(store, trust, "reminders", {
      now: new Date("2026-12-22T12:00:00Z"),
      notify: async (_t, body) => {
        sent.push(body);
        return { sent: true };
      },
    });
    assert.equal(reminderRes.status, "sent");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /pending approval/i);
  });
});

test("runRitual passes only read-only allowlist to invokeHeadless and falls back deterministically on quota error", async () => {
  await withTempVault(async ({ store, trust }) => {
    await seedSchedule(store, {
      approved_background_connectors: [
        "mcp(*)",
        "gmail_send",
        "calendar_list_events",
      ],
    });
    await store.put<TaskData>(
      "task",
      "task-urgent-1",
      {
        title: "Renew passport",
        status: "open",
        priority: "urgent",
        due_at: "2026-12-22T10:00:00Z",
      },
      { mergeFields: false }
    );

    const now = new Date("2026-12-22T09:00:00Z");
    let receivedAllowlist: string[] = [];
    const sent: Array<{ title: string; body: string }> = [];

    // Fallback on quota exceeded
    const fallbackRes = await runRitual(store, trust, "morning", {
      now,
      activeEngine: "claude",
      invokeHeadless: async ({ allowlist }) => {
        receivedAllowlist = allowlist;
        throw new Error("quota exceeded");
      },
      notify: async (title, body) => {
        sent.push({ title, body });
        return { sent: true };
      },
    });

    assert.equal(fallbackRes.status, "fallback_sent");
    assert.ok(fallbackRes.summary);
    assert.match(fallbackRes.summary, /Renew passport/);
    assert.match(fallbackRes.summary, /Antigravity|Codex|Claude/i);
    assert.equal(sent.length, 1);
    assert.equal(receivedAllowlist.includes("calendar_list_events"), true);
    assert.equal(receivedAllowlist.includes("mcp(*)"), false);
    assert.equal(receivedAllowlist.includes("gmail_send"), false);
    assert.equal(receivedAllowlist.includes("perry_notify"), false);
    for (const safe of SAFE_READ_ONLY_PERRY_TOOLS) {
      assert.equal(receivedAllowlist.includes(safe), true);
    }

    const runs = await store.list<RitualRunData>("ritual_run");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].data.fallback_used, true);
    assert.equal(runs[0].data.status, "completed");

    // Successful headless invocation next day
    const okRes = await runRitual(store, trust, "morning", {
      now: new Date("2026-12-23T09:00:00Z"),
      activeEngine: "codex",
      approvedReadOnlyTools: ["*", "outlook_read_inbox", "outlook_delete_mail"],
      invokeHeadless: async ({ allowlist }) => {
        receivedAllowlist = allowlist;
        return "Morning AI plan: focus on Renew passport.";
      },
      notify: async (title, body) => {
        sent.push({ title, body });
        return { sent: true };
      },
    });
    assert.equal(okRes.status, "sent");
    assert.equal(okRes.summary, "Morning AI plan: focus on Renew passport.");
    assert.equal(receivedAllowlist.includes("outlook_read_inbox"), true);
    assert.equal(receivedAllowlist.includes("*"), false);
    assert.equal(receivedAllowlist.includes("outlook_delete_mail"), false);

    // activeEngine: "deterministic" skips invokeHeadless even if passed
    let skippedCall = false;
    const detRes = await runRitual(store, trust, "evening", {
      now: new Date("2026-12-23T20:30:00Z"),
      activeEngine: "deterministic",
      invokeHeadless: async () => {
        skippedCall = true;
        return "never";
      },
      notify: async () => ({ sent: true }),
    });
    assert.equal(detRes.status, "sent");
    assert.equal(skippedCall, false);
  });
});

test("runRitual enforces max_notifications_per_hour across rituals, respects quiet hours before AI/notify, and writes started marker before notify", async () => {
  await withTempVault(async ({ store, trust }) => {
    await seedSchedule(store, { max_notifications_per_hour: 1 });
    await store.put<TaskData>(
      "task",
      "task-due-rate",
      {
        title: "Submit quarterly report",
        status: "open",
        priority: "urgent",
        due_at: "2026-12-22T10:00:00Z",
      },
      { mergeFields: false }
    );

    // 1. Quiet hours prevents invokeHeadless/notify, does not return "sent", and allows retry later
    let quietHeadlessCalled = false;
    let quietNotifyCalled = false;
    const quietRes = await runRitual(store, trust, "morning", {
      now: new Date("2026-12-22T07:00:00Z"),
      activeEngine: "claude",
      invokeHeadless: async () => {
        quietHeadlessCalled = true;
        return "should not run";
      },
      notify: async () => {
        quietNotifyCalled = true;
        return { sent: true };
      },
    });
    assert.equal(quietRes.status, "skipped_empty");
    assert.equal(quietRes.reason, "quiet_hours");
    assert.equal(quietHeadlessCalled, false);
    assert.equal(quietNotifyCalled, false);
    assert.equal((await store.list<RitualRunData>("ritual_run")).length, 0);

    // 2. Retry after quiet hours succeeds, and "started" marker exists in VaultStore during notifyFn
    let sawStartedDuringNotify = false;
    let startedRunId = "";
    let seenRecentTimestamps: number[] | undefined;
    const morningRes = await runRitual(store, trust, "morning", {
      now: new Date("2026-12-22T09:00:00Z"),
      notify: async (_title, _body, notifyOpts) => {
        seenRecentTimestamps = notifyOpts?.recentSentTimestampsMs;
        const inFlight = await store.list<RitualRunData>("ritual_run");
        const started = inFlight.find(
          (r) =>
            r.data.ritual_type === "morning" &&
            r.data.local_date === "2026-12-22" &&
            r.data.status === "started"
        );
        if (started) {
          sawStartedDuringNotify = true;
          startedRunId = started.id;
        }
        return { sent: true };
      },
    });
    assert.equal(morningRes.status, "sent");
    assert.equal(sawStartedDuringNotify, true);
    assert.deepEqual(seenRecentTimestamps, []);
    const completed = await store.get<RitualRunData>("ritual_run", startedRunId);
    assert.equal(completed?.data.status, "completed");

    // 3. Cross-ritual rate limit blocks reminders within 1h of morning
    let rateNotifyCalled = false;
    const rateRes = await runRitual(store, trust, "reminders", {
      now: new Date("2026-12-22T09:30:00Z"),
      notify: async () => {
        rateNotifyCalled = true;
        return { sent: true };
      },
    });
    assert.equal(rateRes.status, "skipped_empty");
    assert.equal(rateRes.reason, "rate_limited");
    assert.equal(rateNotifyCalled, false);

    // 4. Custom notify returning { sent: false, reason: "quiet_hours" } marks run failed so retry works
    const suppressedRes = await runRitual(store, trust, "reminders", {
      now: new Date("2026-12-22T10:30:00Z"),
      notify: async () => ({ sent: false, reason: "quiet_hours" }),
    });
    assert.equal(suppressedRes.status, "skipped_empty");
    assert.equal(suppressedRes.reason, "quiet_hours");

    const retryRes = await runRitual(store, trust, "reminders", {
      now: new Date("2026-12-22T10:35:00Z"),
      notify: async () => ({ sent: true }),
    });
    assert.equal(retryRes.status, "sent");
  });
});

test("runRitual serializes concurrent invocations so exactly one notification is sent", async () => {
  await withTempVault(async ({ store, trust }) => {
    await seedSchedule(store);
    const now = new Date("2026-12-22T09:00:00Z");
    let notifyCount = 0;
    const notify = async () => {
      notifyCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { sent: true };
    };

    const [a, b] = await Promise.all([
      runRitual(store, trust, "morning", { now, notify }),
      runRitual(store, trust, "morning", { now, notify }),
    ]);

    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, ["sent", "skipped_duplicate"]);
    assert.equal(notifyCount, 1);
  });
});

test("extractRecentSentTimestampsMs counts started runs, runRitual skips unknown ritual_type, and uses 0700 per-user lock dir", async () => {
  await withTempVault(async ({ store, trust }) => {
    await seedSchedule(store, { max_notifications_per_hour: 1 });
    const now = new Date("2026-12-22T09:00:00Z");

    // Unknown ritual_type record must be skipped instead of throwing
    await store.put(
      "ritual_run",
      "legacy-unknown-1",
      {
        ritual_type: "legacy_custom",
        local_date: "2026-12-22",
        status: "failed",
        ran_at: "2026-12-22T08:00:00Z",
      },
      { mergeFields: false }
    );

    // Recent "started" run counts toward hourly rate limit
    await store.put<RitualRunData>(
      "ritual_run",
      "in-flight-evening",
      {
        ritual_type: "evening",
        local_date: "2026-12-22",
        status: "started",
        ran_at: "2026-12-22T08:45:00Z",
      },
      { mergeFields: false }
    );

    const runs = await store.list<RitualRunData>("ritual_run");
    const timestamps = extractRecentSentTimestampsMs(runs, now.getTime());
    assert.equal(timestamps.length, 1);

    const blocked = await runRitual(store, trust, "morning", {
      now,
      notify: async () => ({ sent: true }),
    });
    assert.deepEqual(blocked, { status: "skipped_empty", reason: "rate_limited" });

    // Lock dir uses per-user 0700 directory (never world-readable os.tmpdir root)
    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
      const origXdg = process.env.XDG_RUNTIME_DIR;
      delete process.env.XDG_RUNTIME_DIR;
      try {
        await runRitual(store, trust, "weekly", {
          now: new Date("2026-12-22T12:00:00Z"),
          notify: async () => ({ sent: true }),
        });
        const lockDir = path.join(os.tmpdir(), `perry-agent-${uid}`);
        const st = await stat(lockDir);
        assert.equal(st.mode & 0o077, 0);
      } finally {
        if (origXdg !== undefined) process.env.XDG_RUNTIME_DIR = origXdg;
      }
    }
  });
});

test("extractRecentWatcherNotificationTimestampsMs filters to last hour and keeps cross-watcher sends", () => {
  const nowMs = Date.parse("2026-12-22T12:00:00Z");
  const makeEnv = (
    id: string,
    timestamps: number[]
  ): VaultEventEnvelope<WatcherStateData> => ({
    schema_ver: 1,
    kind: "watcher_state",
    id,
    timestamp_ms: nowMs,
    data: {
      watcher_id: id,
      last_status: "notified",
      seen_hashes: [],
      acked_deferred_hashes: [],
      deferred_alerts: [],
      recent_action_timestamps_ms: [],
      recent_notification_timestamps_ms: timestamps,
    },
  });

  const ts = extractRecentWatcherNotificationTimestampsMs(
    [
      makeEnv("w1", [
        nowMs - 60 * 60_000, // exact 1h boundary -> excluded
        nowMs - 5 * 60_000,
        nowMs - 5 * 60_000, // duplicate within same watcher -> deduped
        nowMs + 1000, // future -> excluded
        Number.NaN,
        -10,
      ]),
      makeEnv("w2", [nowMs - 5 * 60_000, nowMs - 10 * 60_000]),
    ],
    nowMs
  );
  assert.deepEqual(
    ts.sort((a, b) => a - b),
    [nowMs - 10 * 60_000, nowMs - 5 * 60_000, nowMs - 5 * 60_000]
  );
});

test("flushDeferredWatcherAlerts delivers outside quiet hours, bypasses quiet hours for urgent, preserves metadata, and enforces combined rate limit", async () => {
  await withTempVault(async ({ store, trust }) => {
    // Anchor all timestamps strictly inside [Date.now() - 24h, Date.now()] so
    // VaultStore's watcher_state 24h rolling window never prunes them on any date.
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const quietNow = new Date(Date.now() - 12 * 60 * 60_000);
    quietNow.setUTCSeconds(0, 0);
    const qStartHour = quietNow.getUTCHours();
    const qEndHour = (qStartHour + 2) % 24;
    const quietStart = `${pad2(qStartHour)}:00`;
    const quietEnd = `${pad2(qEndHour)}:00`;
    const checkedAt = new Date(quietNow.getTime() - 10 * 60_000);
    const urgentAt = new Date(quietNow.getTime() - 5 * 60_000);
    const quietSecondNow = new Date(quietNow.getTime() + 10 * 60_000);
    const morningNow = new Date(quietNow.getTime() + 3 * 60 * 60_000);
    const ritualAt = new Date(morningNow.getTime() - 30 * 60_000);
    const watcherNotifAt = new Date(morningNow.getTime() - 20 * 60_000);
    const laterNow = new Date(morningNow.getTime() + 2 * 60 * 60_000);
    const secondLaterNow = new Date(laterNow.getTime() + 5 * 60_000);

    await seedSchedule(store, {
      quiet_hours_start: quietStart,
      quiet_hours_end: quietEnd,
      max_notifications_per_hour: 2,
    });
    const manager = new WatcherManager(store, trust);

    // Empty queue -> silent noop
    const emptyRes = await flushDeferredWatcherAlerts(store, trust, {
      now: morningNow,
      notify: async () => {
        throw new Error("Should not notify empty queue");
      },
    });
    assert.deepEqual(emptyRes, {
      flushed: 0,
      skipped_reason: "empty",
      written: false,
    });

    const normalWatcher = await manager.upsert({
      title: "Studio watcher",
      source_kind: "calendar",
      condition: "New booking",
    });
    await manager.recordCheck({
      id: normalWatcher.id,
      status: "deferred_quiet",
      checked_at: checkedAt.toISOString(),
      deferred_alerts: [
        {
          item_key: "evt-normal-1",
          title: "Normal booking",
          summary: "Room A at 14:00",
          suggested_action: "Confirm slot",
          detected_at: checkedAt.toISOString(),
        },
        {
          item_key: "evt-urgent-1",
          title: "Urgent cancellation",
          summary: "Client canceled tomorrow",
          urgency: "urgent",
          detected_at: urgentAt.toISOString(),
        },
      ],
    });

    // During quiet hours, ONLY urgent alert delivers — even through real sendOsNotification!
    const deliveredQuiet: Array<{ title: string; body: string }> = [];
    const quietFlush = await flushDeferredWatcherAlerts(store, trust, {
      now: quietNow,
      notify: (title, body, notifyOpts) =>
        sendOsNotification(title, body, {
          ...notifyOpts,
          transport: async (t, b) => {
            deliveredQuiet.push({ title: t, body: b });
          },
        }),
    });
    assert.deepEqual(quietFlush, { flushed: 1, written: true });
    assert.equal(deliveredQuiet.length, 1);
    assert.match(deliveredQuiet[0].body, /Client canceled tomorrow/);

    // Metadata preserved and notification timestamp recorded
    const afterUrgent = await manager.get(normalWatcher.id);
    assert.equal(afterUrgent.state.last_checked_at, checkedAt.toISOString());
    assert.equal(afterUrgent.state.last_status, "deferred_quiet");
    assert.equal(afterUrgent.state.deferred_alerts.length, 1);
    assert.equal(afterUrgent.state.acked_deferred_hashes.length, 1);
    assert.equal(afterUrgent.state.recent_notification_timestamps_ms.length, 1);

    // Remaining normal alert is skipped during quiet hours
    const quietSecond = await flushDeferredWatcherAlerts(store, trust, {
      now: quietSecondNow,
      notify: async () => {
        throw new Error("Normal alert must not fire during quiet hours");
      },
    });
    assert.deepEqual(quietSecond, {
      flushed: 0,
      skipped_reason: "quiet_hours",
      written: false,
    });

    // Outside quiet hours: recent watcher notification (1) + recent ritual_run (1) hits cap (2)
    await store.put<RitualRunData>(
      "ritual_run",
      "ritual-morning-cap",
      {
        ritual_type: "morning",
        local_date: ritualAt.toISOString().slice(0, 10),
        status: "completed",
        delivered_via: "os_notification",
        ran_at: ritualAt.toISOString(),
      },
      { mergeFields: false }
    );
    await manager.recordCheck({
      id: normalWatcher.id,
      status: "notified",
      notified_count: 1,
      checked_at: watcherNotifAt.toISOString(),
    });

    const capped = await flushDeferredWatcherAlerts(store, trust, {
      now: morningNow,
      notify: async () => {
        throw new Error("Must be blocked by combined ritual + watcher cap");
      },
    });
    assert.deepEqual(capped, {
      flushed: 0,
      skipped_reason: "rate_limited",
      written: false,
    });

    // After the window passes, remaining normal alert delivers and second run is empty
    const deliveredLater: Array<{ title: string; body: string }> = [];
    const flushedLater = await flushDeferredWatcherAlerts(store, trust, {
      now: laterNow,
      notify: async (title, body) => {
        deliveredLater.push({ title, body });
        return { sent: true };
      },
    });
    assert.deepEqual(flushedLater, { flushed: 1, written: true });
    assert.equal(deliveredLater.length, 1);
    assert.match(deliveredLater[0].body, /Room A at 14:00/);
    assert.match(deliveredLater[0].body, /Confirm slot/);

    const secondLater = await flushDeferredWatcherAlerts(store, trust, {
      now: secondLaterNow,
      notify: async () => ({ sent: true }),
    });
    assert.deepEqual(secondLater, {
      flushed: 0,
      skipped_reason: "empty",
      written: false,
    });
  });
});

test("flushDeferredWatcherAlerts acks delivered alert before notify throw and respects notify false return", async () => {
  await withTempVault(async ({ store, trust }) => {
    const baseMs = Math.floor(Date.now() / 60_000) * 60_000 - 3 * 60 * 60_000;
    const t0 = new Date(baseMs);
    const t1 = new Date(baseMs + 60_000);
    const refusedAt = new Date(baseMs + 60 * 60_000);
    const partialAt = new Date(baseMs + 65 * 60_000);

    await seedSchedule(store, {
      quiet_hours_start: "00:00",
      quiet_hours_end: "00:00",
      max_notifications_per_hour: 5,
    });
    const manager = new WatcherManager(store, trust);
    const w = await manager.upsert({
      title: "Alerts",
      source_kind: "web",
      condition: "price drop",
    });
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: t0.toISOString(),
      deferred_alerts: [
        { item_key: "a1", title: "A1", summary: "First", detected_at: t0.toISOString() },
        { item_key: "a2", title: "A2", summary: "Second", detected_at: t1.toISOString() },
      ],
    });

    // notify returning { sent: false, reason: "rate_limited" } leaves queue untouched
    const refused = await flushDeferredWatcherAlerts(store, trust, {
      now: refusedAt,
      notify: async () => ({ sent: false, reason: "rate_limited" }),
    });
    assert.deepEqual(refused, {
      flushed: 0,
      skipped_reason: "rate_limited",
      written: false,
    });
    assert.equal((await manager.get(w.id)).state.deferred_alerts.length, 2);

    // 1st succeeds, 2nd throws -> 1st is still acked & timestamped, 2nd stays queued
    let calls = 0;
    await assert.rejects(() =>
      flushDeferredWatcherAlerts(store, trust, {
        now: partialAt,
        notify: async () => {
          calls += 1;
          if (calls === 2) throw new Error("osascript crashed");
          return { sent: true };
        },
      })
    );
    const afterPartial = await manager.get(w.id);
    assert.equal(afterPartial.state.deferred_alerts.length, 1);
    assert.equal(afterPartial.state.deferred_alerts[0].title, "A2");
    assert.equal(afterPartial.state.recent_notification_timestamps_ms.length, 1);
  });
});

test("runRitual('reminders') flushes deferred watcher alerts even with zero urgent tasks/approvals and counts watcher sends in rate limit", async () => {
  await withTempVault(async ({ store, trust }) => {
    const baseMs = Math.floor(Date.now() / 60_000) * 60_000 - 8 * 60 * 60_000;
    const queuedAt = new Date(baseMs);
    const firstRunAt = new Date(baseMs + 2 * 60 * 60_000);
    const blockedAt = new Date(baseMs + 2 * 60 * 60_000 + 30 * 60_000);
    const taskRunAt = new Date(baseMs + 4 * 60 * 60_000);
    const afterDupQueueAt = new Date(baseMs + 5 * 60 * 60_000);
    const afterDupRunAt = new Date(baseMs + 5 * 60 * 60_000 + 5 * 60_000);

    await seedSchedule(store, {
      quiet_hours_start: "00:00",
      quiet_hours_end: "00:00",
      max_notifications_per_hour: 1,
    });
    const manager = new WatcherManager(store, trust);
    const w = await manager.upsert({
      title: "Calendar watch",
      source_kind: "calendar",
      condition: "New booking",
    });
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: queuedAt.toISOString(),
      deferred_alerts: [
        {
          item_key: "evt-empty-reminders",
          title: "Early booking",
          summary: "Booked at 07:00",
          detected_at: queuedAt.toISOString(),
        },
      ],
    });

    const delivered: Array<{ title: string; body: string }> = [];
    const res = await runRitual(store, trust, "reminders", {
      now: firstRunAt,
      notify: async (title, body) => {
        delivered.push({ title, body });
        return { sent: true };
      },
    });
    assert.equal(res.status, "sent");
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].body, /Booked at 07:00/);

    // Flush did NOT write a reminders ritual_run record that would suppress real tasks later today
    assert.equal((await store.list<RitualRunData>("ritual_run")).length, 0);

    // Watcher notification counts toward runRitual rate limit within the same hour
    await store.put<TaskData>(
      "task",
      "task-after-flush",
      {
        title: "Call studio",
        status: "open",
        priority: "urgent",
        due_at: blockedAt.toISOString(),
      },
      { mergeFields: false }
    );
    const blocked = await runRitual(store, trust, "reminders", {
      now: blockedAt,
      notify: async () => {
        throw new Error("Should be rate-limited by watcher send");
      },
    });
    assert.deepEqual(blocked, { status: "skipped_empty", reason: "rate_limited" });

    // Once the hour passes, real reminders run fires cleanly
    const sentTask = await runRitual(store, trust, "reminders", {
      now: taskRunAt,
      notify: async (title, body) => {
        delivered.push({ title, body });
        return { sent: true };
      },
    });
    assert.equal(sentTask.status, "sent");
    assert.equal(delivered.length, 2);

    // Even when reminders is skipped_duplicate later today, a newly queued watcher alert still flushes
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: afterDupQueueAt.toISOString(),
      deferred_alerts: [
        {
          item_key: "evt-after-dup",
          title: "Afternoon booking",
          summary: "Booked at 12:00",
          detected_at: afterDupQueueAt.toISOString(),
        },
      ],
    });
    const flushedAfterDup = await runRitual(store, trust, "reminders", {
      now: afterDupRunAt,
      notify: async (title, body) => {
        delivered.push({ title, body });
        return { sent: true };
      },
    });
    assert.equal(flushedAfterDup.status, "sent");
    assert.equal(delivered.length, 3);
    assert.match(delivered[2].body, /Booked at 12:00/);
  });
});

test("flushDeferredWatcherAlerts writes one watcher_state revision per watcher, ignores paused watchers, stops at rate limit, and isolates persist errors", async () => {
  await withTempVault(async ({ store, trust, vaultDir }) => {
    const baseMs = Math.floor(Date.now() / 60_000) * 60_000 - 4 * 60 * 60_000;
    const t0 = new Date(baseMs);
    const t1 = new Date(baseMs + 60_000);
    const t2 = new Date(baseMs + 2 * 60_000);
    const firstFlushAt = new Date(baseMs + 30 * 60_000);
    const secondFlushAt = new Date(baseMs + 2 * 60 * 60_000);

    await seedSchedule(store, {
      quiet_hours_start: "00:00",
      quiet_hours_end: "00:00",
      max_notifications_per_hour: 1,
    });
    const manager = new WatcherManager(store, trust);

    const w1 = await manager.upsert({ title: "W1", source_kind: "calendar", condition: "c1" });
    const w2 = await manager.upsert({ title: "W2", source_kind: "email", condition: "c2" });
    const wPaused = await manager.upsert({ title: "WPaused", source_kind: "web", condition: "c3" });

    await manager.recordCheck({
      id: w1.id,
      status: "deferred_quiet",
      checked_at: t0.toISOString(),
      deferred_alerts: [{ item_key: "k1", title: "First", summary: "Alert 1", detected_at: t0.toISOString() }],
    });
    await manager.recordCheck({
      id: w2.id,
      status: "deferred_quiet",
      checked_at: t1.toISOString(),
      deferred_alerts: [{ item_key: "k2", title: "Second", summary: "Alert 2", detected_at: t1.toISOString() }],
    });
    await manager.recordCheck({
      id: wPaused.id,
      status: "deferred_quiet",
      checked_at: t2.toISOString(),
      deferred_alerts: [{ item_key: "kp", title: "Paused", summary: "Should not send", detected_at: t2.toISOString() }],
    });
    await manager.pause(wPaused.id);

    const countEnc = async (watcherId: string) =>
      (await readdir(path.join(vaultDir, "events", "watcher_state", watcherId))).filter((f) =>
        f.endsWith(".enc")
      ).length;
    const w1Before = await countEnc(w1.id);

    // Rate limit 1 -> W1 sends with exactly ONE new .enc file; W2 stays queued; WPaused never sent
    const deliveredTitles: string[] = [];
    const limitedFlush = await flushDeferredWatcherAlerts(store, trust, {
      now: firstFlushAt,
      notify: async (title) => {
        deliveredTitles.push(title);
        return { sent: true };
      },
    });
    assert.deepEqual(limitedFlush, { flushed: 1, written: true });
    assert.equal(deliveredTitles.length, 1);
    assert.match(deliveredTitles[0], /^W1:/);
    assert.equal(await countEnc(w1.id), w1Before + 1);
    assert.equal((await manager.get(w1.id)).state.deferred_alerts.length, 0);
    assert.equal((await manager.get(w1.id)).state.recent_notification_timestamps_ms.length, 1);
    assert.equal((await manager.get(w2.id)).state.deferred_alerts.length, 1);
    assert.equal((await manager.get(wPaused.id)).state.deferred_alerts.length, 1);

    // Partial persist error on W2 (first in deliveredByWatcher order) must NOT drop W1's ack & notification timestamp
    await seedSchedule(store, {
      quiet_hours_start: "00:00",
      quiet_hours_end: "00:00",
      max_notifications_per_hour: 5,
    });
    await manager.recordCheck({
      id: w1.id,
      status: "deferred_quiet",
      checked_at: new Date(secondFlushAt.getTime() - 10 * 60_000).toISOString(),
      deferred_alerts: [
        {
          item_key: "k1b",
          title: "First B",
          summary: "Alert 1B",
          detected_at: new Date(secondFlushAt.getTime() - 10 * 60_000).toISOString(),
        },
      ],
    });
    const origPut = store.put.bind(store);
    const attemptedWatcherIds: string[] = [];
    let injectedFailure = false;
    store.put = (async (kind: Parameters<VaultStore["put"]>[0], id: string, data: unknown, opts?: Parameters<VaultStore["put"]>[3]) => {
      if (kind === "watcher_state") {
        attemptedWatcherIds.push(id);
        if (id === w2.id && !injectedFailure) {
          injectedFailure = true;
          throw new Error("disk full on w2");
        }
      }
      return origPut(kind, id, data as never, opts);
    }) as VaultStore["put"];
    try {
      await assert.rejects(
        () =>
          flushDeferredWatcherAlerts(store, trust, {
            now: secondFlushAt,
            notify: async (title) => {
              deliveredTitles.push(title);
              return { sent: true };
            },
          }),
        /disk full on w2/
      );
    } finally {
      store.put = origPut;
    }
    assert.equal(injectedFailure, true);
    assert.deepEqual(attemptedWatcherIds, [w2.id, w1.id]);
    const w2AfterFailure = await manager.get(w2.id);
    const w1AfterFailure = await manager.get(w1.id);
    assert.equal(w2AfterFailure.state.deferred_alerts.length, 1);
    assert.equal(w2AfterFailure.state.acked_deferred_hashes.length, 0);
    assert.equal(w2AfterFailure.state.recent_notification_timestamps_ms.length, 0);
    assert.equal(w1AfterFailure.state.deferred_alerts.length, 0);
    assert.equal(w1AfterFailure.state.recent_notification_timestamps_ms.length, 2);
    assert.equal((await manager.get(wPaused.id)).state.deferred_alerts.length, 1);
    assert.equal(deliveredTitles.some((t) => t.startsWith("WPaused:")), false);
  });
});

test("runRitual('reminders') covers skipped_empty reason enrichment, !notifyResult.sent flush, completed+flush, and post-completed flush error isolation", async () => {
  await withTempVault(async ({ store, trust }) => {
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const quietNow = new Date(Date.now() - 8 * 60 * 60_000);
    quietNow.setUTCSeconds(0, 0);
    const qStart = `${pad2(quietNow.getUTCHours())}:00`;
    const qEnd = `${pad2((quietNow.getUTCHours() + 2) % 24)}:00`;
    const queuedAt = new Date(quietNow.getTime() - 15 * 60_000);
    const dayNow = new Date(quietNow.getTime() + 3 * 60 * 60_000);
    const nextDay = new Date(dayNow.getTime() + 60 * 60_000);

    await seedSchedule(store, {
      quiet_hours_start: qStart,
      quiet_hours_end: qEnd,
      max_notifications_per_hour: 2,
    });
    const manager = new WatcherManager(store, trust);
    const w = await manager.upsert({
      title: "Watch",
      source_kind: "calendar",
      condition: "New event",
    });
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: queuedAt.toISOString(),
      deferred_alerts: [
        { item_key: "normal-q", title: "Normal", summary: "Wait for morning", detected_at: queuedAt.toISOString() },
      ],
    });

    // 1. skipped_empty enriched with quiet_hours when only deferred normal alert exists
    const quietRes = await runRitual(store, trust, "reminders", {
      now: quietNow,
      notify: async () => {
        throw new Error("Should not notify during quiet hours");
      },
    });
    assert.deepEqual(quietRes, { status: "skipped_empty", reason: "quiet_hours" });

    // 2. skipped_empty enriched with rate_limited when hourly cap is already full
    await store.put<RitualRunData>(
      "ritual_run",
      "other-1",
      {
        ritual_type: "morning",
        local_date: dayNow.toISOString().slice(0, 10),
        status: "completed",
        delivered_via: "os_notification",
        ran_at: new Date(dayNow.getTime() - 10 * 60_000).toISOString(),
      },
      { mergeFields: false }
    );
    await store.put<RitualRunData>(
      "ritual_run",
      "other-2",
      {
        ritual_type: "weekly",
        local_date: dayNow.toISOString().slice(0, 10),
        status: "completed",
        delivered_via: "os_notification",
        ran_at: new Date(dayNow.getTime() - 5 * 60_000).toISOString(),
      },
      { mergeFields: false }
    );
    const rateRes = await runRitual(store, trust, "reminders", {
      now: dayNow,
      notify: async () => {
        throw new Error("Should be rate-limited");
      },
    });
    assert.deepEqual(rateRes, { status: "skipped_empty", reason: "rate_limited" });

    // 3. !notifyResult.sent path still calls flushDeferredWatcherAlerts
    await store.put<TaskData>(
      "task",
      "urgent-task-1",
      {
        title: "Urgent task",
        status: "open",
        priority: "urgent",
        due_at: nextDay.toISOString(),
      },
      { mergeFields: false }
    );
    const seenCalls: string[] = [];
    const fallbackFlush = await runRitual(store, trust, "reminders", {
      now: nextDay,
      notify: async (title) => {
        seenCalls.push(title);
        if (title.includes("Reminders")) {
          return { sent: false, reason: "quiet_hours" };
        }
        return { sent: true };
      },
    });
    assert.equal(fallbackFlush.status, "sent");
    assert.match(fallbackFlush.summary ?? "", /Flushed 1 deferred watcher alert/);
    assert.equal(seenCalls.length, 2);
    assert.equal((await manager.get(w.id)).state.deferred_alerts.length, 0);

    // 4. completed + flushDeferredWatcherAlerts in a single call at max_notifications_per_hour >= 2
    const comboAt = new Date(nextDay.getTime() + 90 * 60_000);
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: comboAt.toISOString(),
      deferred_alerts: [
        { item_key: "combo-1", title: "Combo", summary: "Combo alert", detected_at: comboAt.toISOString() },
      ],
    });
    const comboDelivered: string[] = [];
    const comboRes = await runRitual(store, trust, "reminders", {
      now: comboAt,
      notify: async (title) => {
        comboDelivered.push(title);
        return { sent: true };
      },
    });
    assert.equal(comboRes.status, "sent");
    assert.match(comboRes.summary ?? "", /Urgent task/);
    assert.equal(comboDelivered.length, 2);
    assert.equal((await manager.get(w.id)).state.deferred_alerts.length, 0);
  });

  // 5. Post-completed flush error must NOT fail the already-completed reminders ritual
  await withTempVault(async ({ store, trust }) => {
    const errDay = new Date(Date.now() - 20 * 60_000);
    const errQueueAt = new Date(errDay.getTime() - 5 * 60_000);
    await seedSchedule(store, {
      quiet_hours_start: "00:00",
      quiet_hours_end: "00:00",
      max_notifications_per_hour: 5,
    });
    await store.put<TaskData>(
      "task",
      "urgent-task-post-err",
      {
        title: "Urgent task",
        status: "open",
        priority: "urgent",
        due_at: errDay.toISOString(),
      },
      { mergeFields: false }
    );
    const manager = new WatcherManager(store, trust);
    const w = await manager.upsert({
      title: "Watch",
      source_kind: "calendar",
      condition: "New event",
    });
    await manager.recordCheck({
      id: w.id,
      status: "deferred_quiet",
      checked_at: errQueueAt.toISOString(),
      deferred_alerts: [
        { item_key: "post-err", title: "PostErr", summary: "Stays queued", detected_at: errQueueAt.toISOString() },
      ],
    });
    let watcherNotifyCalled = false;
    const isolatedRes = await runRitual(store, trust, "reminders", {
      now: errDay,
      notify: async (title) => {
        if (title.includes("Watch:")) {
          watcherNotifyCalled = true;
          throw new Error("watcher notification boom");
        }
        return { sent: true };
      },
    });
    assert.equal(watcherNotifyCalled, true);
    assert.equal(isolatedRes.status, "sent");
    assert.match(isolatedRes.summary ?? "", /Urgent task/);
    const runs = await store.list<RitualRunData>("ritual_run");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].data.status, "completed");
    assert.equal((await manager.get(w.id)).state.deferred_alerts.length, 1);
  });
});

test("createCliHeadlessInvoker handles claude MCP config lifecycle, codex sandbox args, and runRitual fallback", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "perry-invoker-ws-"));
  try {
    // 1. Claude: maps SAFE_READ_ONLY_PERRY_TOOLS, keeps external tools, creates 0600 temp config, cleans up
    let capturedFile = "";
    let capturedArgs: string[] = [];
    let capturedMcpPath = "";
    let capturedMcpContent = "";
    let capturedMcpMode = 0;

    const claudeInvoker = createCliHeadlessInvoker({
      workspaceDir,
      execImpl: async (file, args, opts) => {
        capturedFile = file;
        capturedArgs = args;
        assert.equal(opts.timeout, 60_000);
        assert.equal(opts.maxBuffer, 2 * 1024 * 1024);
        assert.equal(opts.windowsHide, true);
        assert.equal(opts.cwd, path.resolve(workspaceDir));
        const cfgIdx = args.indexOf("--mcp-config");
        assert.ok(cfgIdx !== -1);
        capturedMcpPath = args[cfgIdx + 1];
        const st = await stat(capturedMcpPath);
        if (process.platform !== "win32") {
          capturedMcpMode = st.mode & 0o777;
        }
        capturedMcpContent = await readFile(capturedMcpPath, "utf8");
        return { stdout: "  Claude summary ready  \n", stderr: "" };
      },
    });

    const claudeAllowlist = [...SAFE_READ_ONLY_PERRY_TOOLS, "calendar_list_events"];
    const claudeOut = await claudeInvoker({
      ritual: "morning",
      prompt: "Morning ritual prompt",
      allowlist: claudeAllowlist,
      activeEngine: "claude",
      localDate: "2026-12-25",
    });
    assert.equal(claudeOut, "Claude summary ready");
    assert.equal(capturedFile, "claude");
    assert.equal(capturedArgs[0], "-p");
    assert.equal(capturedArgs[1], "Morning ritual prompt");
    assert.equal(capturedArgs[2], "--mcp-config");
    assert.equal(capturedArgs[3], capturedMcpPath);
    assert.equal(capturedArgs[4], "--allowedTools");
    const allowedTokens = capturedArgs[5].split(",");
    for (const tool of SAFE_READ_ONLY_PERRY_TOOLS) {
      assert.ok(allowedTokens.includes(`mcp__perry-agent__${tool}`), tool);
      assert.equal(allowedTokens.includes(tool), false, tool);
    }
    assert.ok(allowedTokens.includes("calendar_list_events"));
    assert.equal(capturedArgs[6], "--output-format");
    assert.equal(capturedArgs[7], "text");

    if (process.platform !== "win32") {
      assert.equal(capturedMcpMode, 0o600);
    }
    const mcpJson = JSON.parse(capturedMcpContent) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.deepEqual(mcpJson.mcpServers["perry-agent"], {
      command: "perry",
      args: ["mcp", "--read-only", "--workspace", path.resolve(workspaceDir)],
    });
    // Temp dir must be deleted after completion
    await assert.rejects(() => stat(path.dirname(capturedMcpPath)));

    // 2. Claude cleans up temp dir even on exec error
    let errorTmpPath = "";
    const failingClaude = createCliHeadlessInvoker({
      workspaceDir,
      execImpl: async (_file, args) => {
        errorTmpPath = args[args.indexOf("--mcp-config") + 1];
        throw new Error("claude exited 1");
      },
    });
    await assert.rejects(
      () =>
        failingClaude({
          ritual: "evening",
          prompt: "Evening prompt",
          allowlist: [...SAFE_READ_ONLY_PERRY_TOOLS],
          activeEngine: "claude",
          localDate: "2026-12-25",
        }),
      /claude exited 1/
    );
    await assert.rejects(() => stat(path.dirname(errorTmpPath)));

    // 3. Codex: passes ["exec", "--sandbox", "read-only", prompt]
    let codexFile = "";
    let codexArgs: string[] = [];
    let codexCwd: string | undefined;
    let codexPromptSeen = "";
    const codexInvoker = createCliHeadlessInvoker({
      workspaceDir,
      execImpl: async (file, args, opts) => {
        codexFile = file;
        codexArgs = args;
        codexCwd = opts.cwd;
        return { stdout: "Codex summary ready\n", stderr: "" };
      },
    });
    const codexOut = await codexInvoker({
      ritual: "weekly",
      prompt: "Weekly prompt",
      allowlist: [...SAFE_READ_ONLY_PERRY_TOOLS],
      activeEngine: "codex",
      localDate: "2026-12-25",
    });
    assert.equal(codexOut, "Codex summary ready");
    assert.equal(codexFile, "codex");
    assert.equal(codexCwd, path.resolve(workspaceDir));
    assert.deepEqual(codexArgs, ["exec", "--sandbox", "read-only", "Weekly prompt"]);

    // 4. Empty stdout throws so runRitual falls back deterministically
    await withTempVault(async ({ store, trust }) => {
      await seedSchedule(store);
      const emptyInvoker = createCliHeadlessInvoker({
        workspaceDir,
        execImpl: async (_file, args) => {
          codexPromptSeen = args[3];
          return { stdout: "   \n", stderr: "" };
        },
      });
      const fallbackRes = await runRitual(store, trust, "morning", {
        now: new Date("2026-12-25T09:00:00Z"),
        activeEngine: "codex",
        invokeHeadless: emptyInvoker,
        notify: async () => ({ sent: true }),
      });
      assert.equal(fallbackRes.status, "fallback_sent");
      assert.match(codexPromptSeen, /codex.*mcp-config|preconfigured/i);
    });
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});
