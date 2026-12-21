import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { TrustEscalationForbiddenError, TrustManager } from "../../src/core/trust.js";
import { buildSessionBriefing } from "../../src/core/briefing.js";
import { ONBOARDING_MODULES, PerryEngine } from "../../src/core/engine.js";
import type { TranscriptV1 } from "../../src/types.js";

const execFileAsync = promisify(execFile);

async function withTempEngine(
  fn: (ctx: {
    dir: string;
    vaultDir: string;
    store: VaultStore;
    trust: TrustManager;
    engine: PerryEngine;
  }) => Promise<void>,
  deps?: ConstructorParameters<typeof PerryEngine>[2]
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-engine-test-"));
  const vaultDir = path.join(dir, "vault");
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(vaultDir, key);
  const trust = new TrustManager(store);
  const engine = new PerryEngine(store, trust, deps);
  try {
    await fn({ dir, vaultDir, store, trust, engine });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function listAllFilenames(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      results.push(full);
      if (entry.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(rootDir);
  return results;
}

test("PerryEngine covers all 15 domain operations end-to-end", async () => {
  const sampleTranscript: TranscriptV1 = {
    schema_ver: 1,
    source_platform: "claude",
    session_id: "sess-1",
    workspace: "my-perry",
    started_at: "2026-12-22T07:00:00Z",
    messages: [
      { role: "user", text: "Plan my Lisbon trip flights" },
      { role: "assistant", text: "Found direct morning flights for April." },
    ],
    digest: "Discussed Lisbon trip flights in April.",
    is_perry_session: true,
  };

  await withTempEngine(
    async ({ store, engine, vaultDir }) => {
      // 1 & 2. profile (get, patch merges fields without losing existing ones)
      const initialProfile = await engine.profile.get();
      assert.equal(initialProfile.assistant_name, "Perry");
      await engine.profile.patch({
        assistant_name: "Atlas",
        user_name: "Kirill",
        timezone: "UTC",
        language: "ru",
      });
      await engine.profile.patch({ tone: "warm and concise" });
      const profile = await engine.profile.get();
      assert.equal(profile.assistant_name, "Atlas");
      assert.equal(profile.user_name, "Kirill");
      assert.equal(profile.timezone, "UTC");
      assert.equal(profile.tone, "warm and concise");

      // 3. onboarding across all 8 modules (status, record_turn, pause, complete)
      assert.equal(ONBOARDING_MODULES.length, 8);
      let obStatus = await engine.onboarding.status();
      assert.equal(obStatus.state, "not_started");
      assert.equal(obStatus.total_modules, 8);
      assert.equal(obStatus.remaining_modules.length, 8);

      await engine.onboarding.record_turn({
        module: ONBOARDING_MODULES[0],
        question: "Briefly tell me about yourself",
        answer: "Building software products from UTC",
        open_branches: ["deep_work_hours"],
      });
      obStatus = await engine.onboarding.status();
      assert.equal(obStatus.state, "in_progress");
      assert.equal(obStatus.covered_modules.length, 1);
      assert.equal(obStatus.remaining_modules.length, 7);
      assert.equal(obStatus.turns?.length, 1);

      await engine.onboarding.pause({ summary: "Covered intro, resume with work projects" });
      obStatus = await engine.onboarding.status();
      assert.equal(obStatus.state, "paused");
      assert.ok(obStatus.paused_at);

      for (let i = 1; i < ONBOARDING_MODULES.length; i += 1) {
        await engine.onboarding.record_turn({
          module: ONBOARDING_MODULES[i],
          question: `Question for ${ONBOARDING_MODULES[i]}`,
          answer: `Answer ${i}`,
        });
      }
      await engine.onboarding.complete({ summary: "All 8 modules covered" });
      obStatus = await engine.onboarding.status();
      assert.equal(obStatus.state, "completed");
      assert.equal(obStatus.covered_modules.length, 8);
      assert.equal(obStatus.remaining_modules.length, 0);
      assert.equal(obStatus.progress_ratio, 1);
      assert.ok(obStatus.completed_at);

      // 4. memory (upsert, search, forget)
      const mem = await engine.memory.upsert({
        topic: "Coffee preference",
        content: "Prefers flat white without sugar",
        tags: ["food", "morning"],
        importance: "normal",
      });
      const memHits = await engine.memory.search("flat white", { tag: "food" });
      assert.equal(memHits.length, 1);
      assert.equal(memHits[0].id, mem.id);
      const forgotten = await engine.memory.forget(mem.id);
      assert.equal(forgotten.forgotten, true);
      assert.equal((await engine.memory.search("flat white")).length, 0);

      // 5. tasks (upsert, list, snooze, complete)
      const task1 = await engine.tasks.upsert({
        title: "Reply to Ivan about contract",
        priority: "urgent",
        status: "waiting",
        waiting_on: "Ivan",
        due_at: "2026-12-22T12:00:00Z",
        project: "acme",
      });
      const task2 = await engine.tasks.upsert({
        title: "Renew passport",
        priority: "normal",
        due_at: "2027-01-10T00:00:00Z",
      });
      assert.equal((await engine.tasks.list()).length, 2);
      assert.equal((await engine.tasks.list({ project: "acme" })).length, 1);

      const snoozed = await engine.tasks.snooze(task2.id, "2026-12-25T09:00:00Z");
      assert.equal(snoozed.data.status, "snoozed");
      assert.equal(snoozed.data.snoozed_until, "2026-12-25T09:00:00Z");

      const completed = await engine.tasks.complete(task1.id, "2026-12-22T10:00:00Z");
      assert.equal(completed.data.status, "completed");
      assert.ok(completed.data.completed_at);
      assert.equal((await engine.tasks.list()).length, 1);
      assert.equal((await engine.tasks.list({ includeCompleted: true })).length, 2);

      // 6. lifeTracker (upsert_goal, log, summary, weekly_review)
      const goal = await engine.lifeTracker.upsert_goal({
        title: "Run 100km this month",
        area: "health",
        target_date: "2026-12-31",
        progress: 60,
      });
      await engine.lifeTracker.log({
        area: "health",
        date: "2026-12-21",
        summary: "Morning 7km jog",
        value: 7,
        unit: "km",
        goal_id: goal.id,
      });
      await engine.lifeTracker.log({
        area: "finance",
        date: "2026-12-10",
        summary: "Old expense outside weekly window",
        value: 50,
        unit: "USD",
      });
      const lifeSummary = await engine.lifeTracker.summary({ area: "health" });
      assert.equal(lifeSummary.entries.length, 1);
      assert.equal(lifeSummary.active_goals.length, 1);
      assert.equal(lifeSummary.total_by_area.health, 1);

      const review = await engine.lifeTracker.weekly_review({
        weekEnding: "2026-12-22",
      });
      assert.equal(review.logs_in_window.length, 1);
      assert.equal(review.active_goals.length, 1);
      assert.equal(review.completed_tasks.length, 1);

      // 7. research (upsert, list, archive)
      const res = await engine.research.upsert({
        title: "Lisbon boutique hotels",
        query: "quiet hotels Chiado Lisbon",
        tags: ["travel"],
      });
      assert.equal((await engine.research.list({ status: "active" })).length, 1);
      const archived = await engine.research.archive(res.id);
      assert.equal(archived.data.status, "archived");
      assert.equal((await engine.research.list({ status: "active" })).length, 0);
      assert.equal((await engine.research.list({ status: "archived" })).length, 1);

      // 8. filesIndex (register, search, remove)
      const fileRef = await engine.filesIndex.register({
        path: "docs/insurance-2026.pdf",
        title: "Travel Insurance Policy 2026",
        tags: ["travel", "insurance"],
        digest: "Worldwide medical coverage up to 100k EUR",
      });
      const fileHits = await engine.filesIndex.search("medical coverage");
      assert.equal(fileHits.length, 1);
      assert.equal(fileHits[0].id, fileRef.id);
      const removed = await engine.filesIndex.remove(fileRef.id);
      assert.equal(removed.removed, true);
      assert.equal((await engine.filesIndex.search("medical coverage")).length, 0);

      // 9. commsSnapshot (save, get freshness)
      await engine.commsSnapshot.save({
        captured_at: "2026-12-22T08:00:00Z",
        fresh_until: "2026-12-22T12:00:00Z",
        source: "google-workspace",
        meetings: [{ title: "Design sync", start_at: "2026-12-22T11:00:00Z" }],
        inbox_summary: "2 urgent emails waiting",
      });
      const freshSnap = await engine.commsSnapshot.get(new Date("2026-12-22T09:00:00Z"));
      assert.equal(freshSnap.fresh, true);
      assert.equal(freshSnap.snapshot?.meetings?.length, 1);

      const staleSnap = await engine.commsSnapshot.get(new Date("2026-12-22T13:00:00Z"));
      assert.equal(staleSnap.fresh, false);
      assert.ok(staleSnap.stale_reason);

      // 10. trust (ONLY check, list_policies, tighten — never loosen/setPolicy)
      assert.equal("setPolicyOutOfBand" in engine.trust, false);
      assert.equal("loosen" in engine.trust, false);
      assert.equal((await engine.trust.check("read_only")).mode, "auto");
      assert.equal(await engine.trust.tighten("read_only", "ask"), "ask");
      await assert.rejects(
        () => engine.trust.tighten("read_only", "auto"),
        TrustEscalationForbiddenError
      );
      assert.equal((await engine.trust.list_policies()).read_only, "ask");

      // 11. approvals (request, list_pending, record_outcome, audit_log)
      const approval = await engine.approvals.request({
        category: "comms_send",
        action: "Send draft reply",
        preview: "Reply to Ivan confirming meeting",
      });
      assert.equal((await engine.approvals.list_pending()).length, 1);
      await engine.approvals.record_outcome(approval.approval_id, "declined", "Not today");
      assert.equal((await engine.approvals.list_pending()).length, 0);
      assert.equal((await engine.approvals.audit_log()).length, 2);

      // 12. handoff (save, latest)
      await engine.handoff.save({
        summary: "Finished onboarding and drafted Lisbon shortlist",
        platform: "antigravity",
        next_steps: ["Review top 3 hotels"],
      });
      const latestHandoff = await engine.handoff.latest();
      assert.equal(latestHandoff?.platform, "antigravity");
      assert.equal(latestHandoff?.summary, "Finished onboarding and drafted Lisbon shortlist");

      // 13. transcripts (default fallback + vault search + get_digest)
      await store.putTranscriptChunk("claude", "sess-1", sampleTranscript);
      const syncDefault = await engine.transcripts.sync();
      assert.equal(syncDefault.synced, 0);
      assert.equal(syncDefault.status, "sync_not_configured");
      const foundTranscripts = await engine.transcripts.search("Lisbon", { platform: "claude" });
      assert.equal(foundTranscripts.length, 1);
      assert.equal(foundTranscripts[0].session_id, "sess-1");
      const digest = await engine.transcripts.get_digest("sess-1", "claude");
      assert.equal(digest?.digest, "Discussed Lisbon trip flights in April.");

      // 14. notify (default fallback when notifier not injected)
      const notifyDefault = await engine.notify({
        title: "Reminder",
        body: "Check flights",
      });
      assert.deepEqual(notifyDefault, { sent: false, reason: "notifier_not_configured" });

      // 15. schedule (get, update, record_run, list_runs)
      const defaultSchedule = await engine.schedule.get();
      assert.equal(defaultSchedule.morning_time, "08:30");
      const updatedSchedule = await engine.schedule.update({
        timezone: "UTC",
        morning_time: "09:00",
        quiet_hours_start: "23:00",
      });
      assert.equal(updatedSchedule.morning_time, "09:00");
      assert.equal(updatedSchedule.quiet_hours_start, "23:00");
      await engine.schedule.record_run({
        ritual_type: "morning",
        local_date: "2026-12-22",
        status: "completed",
        summary: "Morning plan delivered",
      });
      const runs = await engine.schedule.list_runs({
        ritual_type: "morning",
        local_date: "2026-12-22",
      });
      assert.equal(runs.length, 1);
      assert.equal(runs[0].data.status, "completed");

      // Zero plaintext in vault filenames
      const allPaths = await listAllFilenames(vaultDir);
      const joined = allPaths.join("\n").toLowerCase();
      for (const secretText of ["ivan", "lisbon", "flat white", "insurance", "passport", "atlas"]) {
        assert.equal(
          joined.includes(secretText),
          false,
          `Vault path leaked plaintext token "${secretText}"`
        );
      }

      // 1 (sessionBriefing) returns cohesive snapshot
      const briefing = await engine.sessionBriefing(new Date("2026-12-22T10:00:00Z"));
      assert.equal(briefing.assistant_name, "Atlas");
      assert.equal(briefing.onboarding_state, "completed");
      assert.equal(briefing.missedMorningRitual, false);
      assert.deepEqual(briefing.missed_rituals, []);
      assert.equal(briefing.latest_handoff?.platform, "antigravity");
      assert.ok(briefing.bullets.length <= 7);
    }
  );
});

test("buildSessionBriefing caps bullets at <= 7, detects missed morning ritual, and includes handoff/fresh comms", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    await engine.profile.patch({
      assistant_name: "Perry",
      timezone: "UTC",
    });

    // Add 10 urgent tasks to force mobile-first bullet cap
    for (let i = 1; i <= 10; i += 1) {
      await engine.tasks.upsert({
        title: `Urgent item ${i}`,
        priority: "urgent",
        due_at: "2026-12-22T12:00:00Z",
      });
    }

    await engine.approvals.request({
      category: "comms_send",
      action: "Send email",
      preview: "Draft ready",
    });

    await engine.commsSnapshot.save({
      captured_at: "2026-12-22T07:30:00Z",
      fresh_until: "2026-12-22T12:00:00Z",
      meetings: [{ title: "Standup", start_at: "2026-12-22T10:00:00Z" }],
      inbox_summary: "1 important email",
    });

    await engine.handoff.save({
      summary: "Picked up from mobile chat",
      platform: "codex",
    });

    // Before default morning time 08:30 -> NOT missed
    const early = await buildSessionBriefing(store, trust, new Date("2026-12-22T08:00:00Z"));
    assert.equal(early.missedMorningRitual, false);
    assert.deepEqual(early.missed_rituals, []);
    assert.ok(early.bullets.length <= 7);
    assert.equal(early.comms_snapshot?.inbox_summary, "1 important email");

    // Past default morning time 08:30 with no ritual_run -> MISSED
    const late = await buildSessionBriefing(store, trust, new Date("2026-12-22T09:15:00Z"));
    assert.equal(late.missedMorningRitual, true);
    assert.deepEqual(late.missed_rituals, ["morning"]);
    assert.ok(late.bullets.length <= 7);
    assert.equal(late.latest_handoff?.platform, "codex");
    assert.equal(late.pending_approvals.length, 1);

    // Stale comms_snapshot excluded from briefing
    const staleBriefing = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-22T15:00:00Z")
    );
    assert.equal(staleBriefing.comms_snapshot, null);
    assert.ok(staleBriefing.bullets.length <= 7);

    // Recording today's morning ritual_run clears missed flag
    await engine.schedule.record_run({
      ritual_type: "morning",
      local_date: "2026-12-22",
      status: "completed",
      summary: "Done",
    });
    const afterRun = await buildSessionBriefing(store, trust, new Date("2026-12-22T09:30:00Z"));
    assert.equal(afterRun.missedMorningRitual, false);
    assert.deepEqual(afterRun.missed_rituals, []);
  });
});

test("buildSessionBriefing respects profile timezone for local date/time cutoff", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    // At 2026-12-22T07:00:00Z, Asia/Tokyo is 16:00 (past 08:30), UTC is 07:00 (before 08:30)
    await engine.profile.patch({ timezone: "Asia/Tokyo" });
    const briefing = await buildSessionBriefing(store, trust, new Date("2026-12-22T07:00:00Z"));
    assert.equal(briefing.missedMorningRitual, true);
    assert.deepEqual(briefing.missed_rituals, ["morning"]);
  });
});

test("PerryEngine autoCommit writes opaque vault commits on write ops and uses injected deps", async () => {
  let notified = false;
  let synced = false;
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-autocommit-test-"));
  try {
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });

    const vaultDir = path.join(dir, "vault");
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const trust = new TrustManager(store);
    const engine = new PerryEngine(store, trust, {
      autoCommit: true,
      repoDir: dir,
      syncTranscripts: async () => {
        synced = true;
        return { synced: 1, skippedWorkSessions: 2, purged: 0 };
      },
      sendNotification: async () => {
        notified = true;
        return { sent: true };
      },
    });

    await engine.tasks.upsert({ title: "Top secret medical appointment" });
    const { stdout: logMsg } = await execFileAsync(
      "git",
      ["log", "-n", "1", "--format=%s"],
      { cwd: dir }
    );
    const commitMsg = logMsg.trim();
    assert.match(commitMsg, /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(commitMsg.toLowerCase().includes("medical"), false);

    const syncRes = await engine.transcripts.sync();
    assert.equal(synced, true);
    assert.equal(syncRes.synced, 1);

    const notifyRes = await engine.notify({ title: "Hi", body: "Ping" });
    assert.equal(notified, true);
    assert.deepEqual(notifyRes, { sent: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
