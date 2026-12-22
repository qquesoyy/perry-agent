import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
  extractRecentSentTimestampsMs,
  runRitual,
} from "../../src/proactive/runner.js";
import type { RitualRunData, ScheduleConfig, TaskData } from "../../src/types.js";

async function withTempVault(
  fn: (ctx: { store: VaultStore; trust: TrustManager }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-proactive-test-"));
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(path.join(dir, "vault"), key);
  const trust = new TrustManager(store);
  try {
    await fn({ store, trust });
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
