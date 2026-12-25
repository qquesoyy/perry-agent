import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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

test("upsert merges existing optional fields and preserves status across memory, goal, research, and file_ref", async () => {
  await withTempEngine(async ({ engine }) => {
    // memory
    const mem = await engine.memory.upsert({
      topic: "Tea",
      content: "Prefers oolong",
      tags: ["drink"],
      importance: "high",
      source: "onboarding",
    });
    const memUpdated = await engine.memory.upsert({
      id: mem.id,
      topic: "Tea",
      content: "Prefers roasted oolong",
    });
    assert.deepEqual(memUpdated.data.tags, ["drink"]);
    assert.equal(memUpdated.data.importance, "high");
    assert.equal(memUpdated.data.source, "onboarding");
    assert.equal(memUpdated.data.content, "Prefers roasted oolong");

    // goal
    const goal = await engine.lifeTracker.upsert_goal({
      title: "Read 20 books",
      area: "learning",
      status: "paused",
      target_date: "2026-12-31",
      progress: 40,
      notes: "Sci-fi and history",
    });
    const goalUpdated = await engine.lifeTracker.upsert_goal({
      id: goal.id,
      title: "Read 24 books",
      area: "learning",
    });
    assert.equal(goalUpdated.data.status, "paused");
    assert.equal(goalUpdated.data.target_date, "2026-12-31");
    assert.equal(goalUpdated.data.progress, 40);
    assert.equal(goalUpdated.data.notes, "Sci-fi and history");

    // research
    const research = await engine.research.upsert({
      title: "Standing desks",
      status: "monitoring",
      query: "ergonomic desk 2026",
      findings: "Two shortlisted",
      urls: ["https://example.com/desk"],
      tags: ["office"],
    });
    const researchUpdated = await engine.research.upsert({
      id: research.id,
      title: "Standing desks comparison",
    });
    assert.equal(researchUpdated.data.status, "monitoring");
    assert.equal(researchUpdated.data.query, "ergonomic desk 2026");
    assert.equal(researchUpdated.data.findings, "Two shortlisted");
    assert.deepEqual(researchUpdated.data.urls, ["https://example.com/desk"]);
    assert.deepEqual(researchUpdated.data.tags, ["office"]);

    // file_ref
    const fileRef = await engine.filesIndex.register({
      path: "docs/lease.pdf",
      title: "Apartment lease",
      tags: ["home"],
      digest: "Signed 12-month contract",
      mime_type: "application/pdf",
      size_bytes: 2048,
      registered_at: "2026-01-15T10:00:00Z",
    });
    const fileUpdated = await engine.filesIndex.register({
      id: fileRef.id,
      path: "docs/lease-v2.pdf",
      title: "Apartment lease (updated)",
    });
    assert.deepEqual(fileUpdated.data.tags, ["home"]);
    assert.equal(fileUpdated.data.digest, "Signed 12-month contract");
    assert.equal(fileUpdated.data.mime_type, "application/pdf");
    assert.equal(fileUpdated.data.size_bytes, 2048);
    assert.equal(fileUpdated.data.registered_at, "2026-01-15T10:00:00Z");
  });
});

test("resolveRecordId strictly rejects non-UUID slugs across write ops", async () => {
  await withTempEngine(async ({ engine }) => {
    for (const badId of ["pay-rent-to-ivan", "task-1", "../escape", "not uuid"]) {
      await assert.rejects(() =>
        engine.memory.upsert({ id: badId, topic: "T", content: "C" })
      );
      await assert.rejects(() =>
        engine.tasks.upsert({ id: badId, title: "Pay rent" })
      );
      await assert.rejects(() =>
        engine.lifeTracker.upsert_goal({ id: badId, title: "Goal", area: "health" })
      );
      await assert.rejects(() =>
        engine.lifeTracker.log({ id: badId, area: "health", summary: "Run" })
      );
      await assert.rejects(() =>
        engine.research.upsert({ id: badId, title: "Research" })
      );
      await assert.rejects(() =>
        engine.filesIndex.register({ id: badId, path: "a.pdf", title: "A" })
      );
    }
  });
});

test("lifeTracker.weekly_review converts completed_at into profile timezone", async () => {
  await withTempEngine(async ({ engine }) => {
    // 2026-12-22T23:30:00Z is 2026-12-23T08:30:00+09:00 in Asia/Tokyo
    await engine.profile.patch({ timezone: "Asia/Tokyo" });
    const task = await engine.tasks.upsert({ title: "Late UTC task" });
    await engine.tasks.complete(task.id, "2026-12-22T23:30:00Z");

    const dec22 = await engine.lifeTracker.weekly_review({ weekEnding: "2026-12-22" });
    assert.equal(dec22.completed_tasks.length, 0);

    const dec23 = await engine.lifeTracker.weekly_review({ weekEnding: "2026-12-23" });
    assert.equal(dec23.completed_tasks.length, 1);
    assert.equal(dec23.completed_tasks[0].id, task.id);
  });
});

test("autoCommit validates repoDir, serializes concurrent writes, and skips commit on idempotent tighten", async () => {
  await withTempEngine(async ({ store, trust }) => {
    assert.throws(() => new PerryEngine(store, trust, { autoCommit: true }));
    assert.throws(
      () => new PerryEngine(store, trust, { autoCommit: true, repoDir: "   " })
    );
  });

  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-concurrent-commit-"));
  try {
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });

    const vaultDir = path.join(dir, "vault");
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const trust = new TrustManager(store);
    const engine = new PerryEngine(store, trust, { autoCommit: true, repoDir: dir });

    // Parallel writes must not fail with .git/index.lock contention
    await Promise.all([
      engine.tasks.upsert({ title: "Concurrent 1" }),
      engine.tasks.upsert({ title: "Concurrent 2" }),
      engine.tasks.upsert({ title: "Concurrent 3" }),
      engine.tasks.upsert({ title: "Concurrent 4" }),
    ]);

    const { stdout: beforeLog } = await execFileAsync(
      "git",
      ["rev-list", "--count", "HEAD"],
      { cwd: dir }
    );
    const countBefore = Number(beforeLog.trim());
    assert.ok(countBefore >= 1);

    // Idempotent tighten must NOT create an extra commit
    assert.equal(await engine.trust.tighten("comms_send", "ask"), "ask");
    const { stdout: afterLog } = await execFileAsync(
      "git",
      ["rev-list", "--count", "HEAD"],
      { cwd: dir }
    );
    assert.equal(Number(afterLog.trim()), countBefore);
    assert.equal((await engine.tasks.list()).length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tasks.upsert validates due_at, schedule.update validates fields/wildcards, and notify passes default schedule", async () => {
  let receivedSchedule: unknown;
  await withTempEngine(
    async ({ engine }) => {
      await assert.rejects(() =>
        engine.tasks.upsert({ title: "Bad due", due_at: "not-a-date" })
      );

      await assert.rejects(() => engine.schedule.update({ morning_time: "25:00" }));
      await assert.rejects(() => engine.schedule.update({ weekly_day: 7 }));
      await assert.rejects(() =>
        engine.schedule.update({ max_notifications_per_hour: -1 })
      );
      await assert.rejects(() =>
        engine.schedule.update({ enabled_rituals: "morning" as never })
      );
      await assert.rejects(() =>
        engine.schedule.update({ enabled_rituals: ["bogus" as never] })
      );
      await assert.rejects(() =>
        engine.schedule.update({ approved_background_connectors: "gmail" as never })
      );
      await assert.rejects(() =>
        engine.schedule.update({ approved_background_connectors: ["mcp(*)"] })
      );
      await assert.rejects(() =>
        engine.schedule.update({ approved_background_connectors: ["*"] })
      );

      const updated = await engine.schedule.update({
        morning_time: "09:15",
        approved_background_connectors: ["gmail.read_inbox"],
        ...({ unexpected_extra: "drop-me" } as Record<string, unknown>),
      });
      assert.equal(updated.morning_time, "09:15");
      assert.deepEqual(updated.approved_background_connectors, ["gmail.read_inbox"]);
      assert.equal("unexpected_extra" in updated, false);

      await engine.notify({ title: "Check", body: "Hello" });
      assert.equal((receivedSchedule as { morning_time?: string })?.morning_time, "09:15");
    },
    {
      sendNotification: async (input) => {
        receivedSchedule = input.schedule;
        return { sent: true };
      },
    }
  );
});

test("buildSessionBriefing covers sorting with invalid due_at, disabled/failed rituals, and 24h comms freshness", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    await engine.profile.patch({ timezone: "UTC" });

    // Persist an invalid due_at directly in VaultStore to verify NaN-safe sorting
    await store.put("task", "00000000-0000-4000-8000-000000000001", {
      title: "High invalid due",
      status: "open",
      priority: "high",
      due_at: "not-a-valid-date",
    });
    await engine.tasks.upsert({
      title: "High valid early due",
      priority: "high",
      due_at: "2026-12-22T09:00:00Z",
    });
    await engine.tasks.upsert({
      title: "Urgent task",
      priority: "urgent",
      due_at: "2026-12-22T11:00:00Z",
    });

    // Failed morning run still counts as missed
    await engine.schedule.record_run({
      ritual_type: "morning",
      local_date: "2026-12-22",
      status: "failed",
    });

    // Comms snapshot without fresh_until -> fresh within 24h, stale after 24h
    await engine.commsSnapshot.save({
      captured_at: "2026-12-22T00:00:00Z",
      inbox_summary: "Fallback window check",
    });

    const at23h = await buildSessionBriefing(store, trust, new Date("2026-12-22T23:00:00Z"));
    assert.equal(at23h.missedMorningRitual, true);
    assert.equal(at23h.comms_snapshot?.inbox_summary, "Fallback window check");
    assert.deepEqual(
      at23h.urgent_tasks.map((t) => t.title),
      ["Urgent task", "High valid early due", "High invalid due"]
    );

    const at25h = await buildSessionBriefing(store, trust, new Date("2026-12-23T01:00:00Z"));
    assert.equal(at25h.comms_snapshot, null);

    // Morning ritual disabled -> not missed
    await engine.schedule.update({ enabled_rituals: ["evening"] });
    const disabledMorning = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-22T12:00:00Z")
    );
    assert.equal(disabledMorning.missedMorningRitual, false);
    assert.deepEqual(disabledMorning.missed_rituals, []);
  });
});

test("transcripts.search handles non-positive/NaN limit and get_digest returns null when missing", async () => {
  await withTempEngine(async ({ store, engine }) => {
    await store.putTranscriptChunk("claude", "sess-x", {
      schema_ver: 1,
      source_platform: "claude",
      session_id: "sess-x",
      started_at: "2026-12-22T07:00:00Z",
      messages: [{ role: "user", text: "Hello Perry" }],
      digest: "Greeting",
      is_perry_session: true,
    });

    assert.deepEqual(await engine.transcripts.search("Hello", { limit: 0 }), []);
    assert.deepEqual(await engine.transcripts.search("Hello", { limit: -1 }), []);
    assert.deepEqual(await engine.transcripts.search("Hello", { limit: Number.NaN }), []);
    assert.equal(await engine.transcripts.get_digest("does-not-exist"), null);
  });
});

test("engine validates enum fields at runtime and get_digest returns latest chunk", async () => {
  await withTempEngine(async ({ store, engine }) => {
    await assert.rejects(() =>
      engine.tasks.upsert({ title: "Bad status", status: "bogus" as never })
    );
    await assert.rejects(() =>
      engine.tasks.upsert({ title: "Bad priority", priority: "critical" as never })
    );
    await assert.rejects(() =>
      engine.tasks.list({ status: "bogus" as never })
    );
    await assert.rejects(() =>
      engine.lifeTracker.log({ area: "bogus" as never, summary: "x" })
    );
    await assert.rejects(() =>
      engine.lifeTracker.summary({ area: "bogus" as never })
    );
    await assert.rejects(() =>
      engine.lifeTracker.upsert_goal({
        title: "g",
        area: "bogus" as never,
      })
    );
    await assert.rejects(() =>
      engine.lifeTracker.upsert_goal({
        title: "g",
        area: "health",
        status: "bogus" as never,
      })
    );
    await assert.rejects(() =>
      engine.research.upsert({ title: "r", status: "bogus" as never })
    );
    await assert.rejects(() =>
      engine.research.list({ status: "bogus" as never })
    );
    await assert.rejects(() =>
      engine.schedule.list_runs({ ritual_type: "bogus" as never })
    );
    await assert.rejects(() =>
      engine.schedule.record_run({
        ritual_type: "morning",
        local_date: "2026-12-22",
        status: "bogus" as never,
      })
    );

    // get_digest returns latest chunk by ended_at ?? started_at, not oldest
    await store.putTranscriptChunk("claude", "sess-multi", {
      schema_ver: 1,
      source_platform: "claude",
      session_id: "sess-multi",
      started_at: "2026-12-22T07:00:00Z",
      ended_at: "2026-12-22T07:05:00Z",
      messages: [{ role: "user", text: "Older" }],
      digest: "Older digest",
    });
    await store.putTranscriptChunk("claude", "sess-multi", {
      schema_ver: 1,
      source_platform: "claude",
      session_id: "sess-multi",
      started_at: "2026-12-22T08:00:00Z",
      ended_at: "2026-12-22T08:10:00Z",
      messages: [{ role: "user", text: "Newer" }],
      digest: "Newer digest",
    });
    const latest = await engine.transcripts.get_digest("sess-multi", "claude");
    assert.equal(latest?.digest, "Newer digest");
  });
});

test("PerryEngine.watchers Silence-on-Git controls autoCommit and sessionBriefing surfaces deferred alerts within <= 7 bullets", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-watcher-engine-test-"));
  try {
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });

    const vaultDir = path.join(dir, "vault");
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(vaultDir, key);
    const trust = new TrustManager(store);
    const engine = new PerryEngine(store, trust, { autoCommit: true, repoDir: dir });

    const countCommits = async (): Promise<number> => {
      const { stdout } = await execFileAsync("git", ["rev-list", "--count", "HEAD"], {
        cwd: dir,
      });
      return Number(stdout.trim());
    };

    const created = await engine.watchers.upsert({
      title: "Studios",
      source_kind: "calendar",
      condition: "8Floor booking with Kirill",
    });
    const commitsAfterCreate = await countCommits();
    assert.ok(commitsAfterCreate >= 1);

    // Silent ok_silent check must return committed: false and create 0 git commits
    const silent = await engine.watchers.record_check({
      id: created.id,
      status: "ok_silent",
    });
    assert.equal(silent.written, false);
    assert.equal(silent.committed, false);
    assert.equal(await countCommits(), commitsAfterCreate);

    // New deferred alert must write, commit, and return committed: true
    const deferred = await engine.watchers.record_check({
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
    assert.equal(deferred.written, true);
    assert.equal(deferred.committed, true);
    assert.equal(await countCommits(), commitsAfterCreate + 1);

    // Add 10 urgent tasks + paused watcher to confirm briefing stays <= 7 bullets and excludes paused watchers
    for (let i = 1; i <= 10; i += 1) {
      await engine.tasks.upsert({ title: `Urgent ${i}`, priority: "urgent" });
    }
    const paused = await engine.watchers.upsert({
      title: "Paused",
      source_kind: "email",
      condition: "ignored",
    });
    await engine.watchers.record_check({
      id: paused.id,
      status: "deferred_quiet",
      deferred_alerts: [
        { item_key: "mail-1", title: "Should hide", summary: "Paused" },
      ],
    });
    await engine.watchers.pause(paused.id);

    const briefing = await engine.sessionBriefing(new Date("2026-12-23T09:00:00Z"));
    assert.equal(briefing.active_watchers_count, 1);
    assert.equal(briefing.deferred_watcher_alerts?.length, 1);
    assert.equal(briefing.deferred_watcher_alerts?.[0].watcher_title, "Studios");
    assert.ok(briefing.bullets.length <= 7);
    assert.ok(briefing.bullets.some((b) => /watcher/i.test(b)));

    // Acking deferred alert commits once and clears briefing alert list
    const acked = await engine.watchers.ack_deferred(created.id);
    assert.equal(acked.written, true);
    assert.equal(acked.remaining, 0);
    const afterAckBriefing = await engine.sessionBriefing(new Date("2026-12-23T09:05:00Z"));
    assert.equal(afterAckBriefing.deferred_watcher_alerts?.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildSessionBriefing returns living context, task pattern signals, and caps/truncations", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    const now = new Date("2026-12-22T10:00:00Z"); // Tuesday, localDate = 2026-12-22

    // Empty profile projection fields and empty onboarding summary must be omitted
    const emptyBriefing = await buildSessionBriefing(store, trust, now);
    assert.equal("user_profile" in emptyBriefing, false);
    assert.equal("onboarding_summary" in emptyBriefing, false);
    assert.deepEqual(emptyBriefing.key_memories, []);
    assert.deepEqual(emptyBriefing.active_goals, []);
    assert.deepEqual(emptyBriefing.active_habits, []);
    assert.deepEqual(emptyBriefing.recent_life_logs, []);

    // Even with only empty roles / whitespace strings, user_profile & onboarding_summary stay omitted
    await engine.profile.patch({
      assistant_name: "Perry",
      roles: [],
      notes: "   ",
    });
    await engine.onboarding.pause({ summary: "   " });
    const blankProfileBriefing = await buildSessionBriefing(store, trust, now);
    assert.equal("user_profile" in blankProfileBriefing, false);
    assert.equal("onboarding_summary" in blankProfileBriefing, false);

    // Seed living profile and onboarding summary
    await engine.profile.patch({
      user_name: "Kirill",
      roles: ["founder", "father"],
      daily_rhythm: "Deep work mornings, calls after 14:00",
      timezone: "UTC",
      notes: "Prefers direct, warm check-ins",
    });
    await engine.onboarding.complete({
      summary: "Focused on shipping v0.2 and protecting family evenings",
    });

    // Seed 10 memories (mix of high, normal, low/unset, one > 200 chars)
    const longMemoryText = `High detail ${"a".repeat(240)}`;
    const memIds: Record<string, string> = {};
    for (let i = 1; i <= 4; i += 1) {
      const m = await store.put(
        "memory",
        `00000000-0000-4000-8000-00000000010${i}`,
        {
          topic: `Low ${i}`,
          content: `Low memory ${i}`,
          importance: i === 4 ? undefined : "low",
        }
      );
      memIds[`low${i}`] = m.id;
    }
    for (let i = 1; i <= 3; i += 1) {
      const m = await store.put(
        "memory",
        `00000000-0000-4000-8000-00000000020${i}`,
        {
          topic: `Normal ${i}`,
          content: `Normal memory ${i}`,
          importance: "normal",
        }
      );
      memIds[`normal${i}`] = m.id;
    }
    for (let i = 1; i <= 3; i += 1) {
      const m = await store.put(
        "memory",
        `00000000-0000-4000-8000-00000000030${i}`,
        {
          topic: `High ${i}`,
          content: i === 3 ? longMemoryText : `High memory ${i}`,
          importance: "high",
          tags: ["core"],
        }
      );
      memIds[`high${i}`] = m.id;
    }

    // Seed 6 active + 1 completed goal
    for (let i = 1; i <= 6; i += 1) {
      await store.put(
        "goal",
        `00000000-0000-4000-8000-00000000040${i}`,
        {
          title: `Active goal ${i}`,
          area: "health",
          status: "active",
          progress: i * 10,
        }
      );
    }
    await store.put(
      "goal",
      "00000000-0000-4000-8000-000000000499",
      {
        title: "Completed goal",
        area: "career",
        status: "completed",
      }
    );

    // Seed 6 active + 1 inactive habit
    for (let i = 1; i <= 6; i += 1) {
      await store.put(
        "habit",
        `00000000-0000-4000-8000-00000000050${i}`,
        {
          title: `Active habit ${i}`,
          cadence: "daily",
          target_per_period: 1,
          active: true,
        }
      );
    }
    await store.put(
      "habit",
      "00000000-0000-4000-8000-000000000599",
      {
        title: "Inactive habit",
        cadence: "daily",
        active: false,
      }
    );

    // Seed 6 life logs within 7 days (one > 160 chars) + 1 older than 7 days
    const longLogSummary = `Energy check ${"b".repeat(200)}`;
    const recentDates = [
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
      "2026-12-22",
    ];
    for (let i = 0; i < recentDates.length; i += 1) {
      await store.put(
        "life_log",
        `00000000-0000-4000-8000-00000000060${i + 1}`,
        {
          area: "journal",
          date: recentDates[i],
          summary: i === recentDates.length - 1 ? longLogSummary : `Log ${i + 1}`,
          value: i + 1,
          unit: "pts",
        }
      );
    }
    await store.put(
      "life_log",
      "00000000-0000-4000-8000-000000000699",
      {
        area: "health",
        date: "2026-12-14",
        summary: "Too old log (8 days ago)",
      }
    );

    // Overdue task (due 2 days before localDate)
    const overdue = await engine.tasks.upsert({
      title: "Overdue invoice",
      priority: "urgent",
      due_at: "2026-12-20T09:00:00Z",
    });

    // Stale waiting task (created_at 4 days ago)
    const stale = await store.put(
      "task",
      "00000000-0000-4000-8000-000000000701",
      {
        title: "Waiting on vendor",
        status: "waiting",
        waiting_on: "Vendor",
        priority: "high",
        created_at: "2026-12-18T08:00:00Z",
      }
    );

    // Snooze twice and verify snooze_count persists across subsequent upsert
    const snoozable = await engine.tasks.upsert({
      title: "Dentist booking",
      priority: "high",
      due_at: "2026-12-21T10:00:00Z",
    });
    const firstSnooze = await engine.tasks.snooze(
      snoozable.id,
      "2026-12-22T09:00:00Z"
    );
    assert.equal(firstSnooze.data.snooze_count, 1);
    const secondSnooze = await engine.tasks.snooze(
      snoozable.id,
      "2026-12-22T09:30:00Z"
    );
    assert.equal(secondSnooze.data.snooze_count, 2);
    const renamed = await engine.tasks.upsert({
      id: snoozable.id,
      title: "Dentist booking (confirmed clinic)",
    });
    assert.equal(renamed.data.snooze_count, 2);
    assert.ok(renamed.data.created_at);

    const briefing = await buildSessionBriefing(store, trust, now);

    assert.deepEqual(briefing.user_profile, {
      user_name: "Kirill",
      roles: ["founder", "father"],
      daily_rhythm: "Deep work mornings, calls after 14:00",
      timezone: "UTC",
      notes: "Prefers direct, warm check-ins",
    });
    assert.equal(
      briefing.onboarding_summary,
      "Focused on shipping v0.2 and protecting family evenings"
    );

    assert.equal(briefing.key_memories.length, 8);
    assert.deepEqual(
      briefing.key_memories.map((m) => m.id),
      [
        memIds.high3,
        memIds.high2,
        memIds.high1,
        memIds.normal3,
        memIds.normal2,
        memIds.normal1,
        memIds.low4,
        memIds.low3,
      ]
    );
    assert.ok(briefing.key_memories[0].content.length <= 200);
    assert.ok(briefing.key_memories[0].content.endsWith("…"));
    assert.deepEqual(briefing.key_memories[0].tags, ["core"]);

    assert.equal(briefing.active_goals.length, 5);
    assert.equal(briefing.active_goals[0].title, "Active goal 6");
    assert.equal(
      briefing.active_goals.some((g) => g.title === "Completed goal"),
      false
    );

    assert.equal(briefing.active_habits.length, 5);
    assert.equal(briefing.active_habits[0].title, "Active habit 6");
    assert.equal(
      briefing.active_habits.some((h) => h.title === "Inactive habit"),
      false
    );

    assert.equal(briefing.recent_life_logs.length, 5);
    assert.equal(briefing.recent_life_logs[0].date, "2026-12-22");
    assert.ok(briefing.recent_life_logs[0].summary.length <= 160);
    assert.ok(briefing.recent_life_logs[0].summary.endsWith("…"));
    assert.equal(
      briefing.recent_life_logs.some((l) => l.date === "2026-12-14"),
      false
    );
    assert.equal(
      briefing.recent_life_logs.some((l) => l.date === "2026-12-16"),
      false
    );

    const byId = new Map(briefing.urgent_tasks.map((t) => [t.id, t]));
    assert.equal(byId.get(overdue.id)?.overdue_days, 2);
    assert.equal(byId.get(stale.id)?.stale_days, 4);
    assert.equal(byId.get(snoozable.id)?.snooze_count, 2);
    assert.equal(byId.get(snoozable.id)?.overdue_days, 1);
  });
});

test("buildSessionBriefing detects missed morning, evening, and weekly rituals in local timezone", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    await engine.profile.patch({ timezone: "Asia/Tokyo" }); // UTC+9
    await engine.schedule.update({
      timezone: "Asia/Tokyo",
      morning_time: "08:30",
      evening_time: "20:30",
      weekly_day: 0, // Sunday
      weekly_time: "18:00",
      enabled_rituals: ["morning", "evening", "weekly"],
    });

    // 2026-12-22 (Tue) 12:00Z == 21:00 JST -> morning & evening missed, weekly NOT missed (wrong weekday)
    const tueEvening = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-22T12:00:00Z")
    );
    assert.deepEqual(tueEvening.missed_rituals, ["morning", "evening"]);
    assert.equal(tueEvening.missedMorningRitual, true);
    assert.ok(tueEvening.bullets.some((b) => /evening/i.test(b)));

    // 2026-12-27 (Sun) 09:30Z == 18:30 JST -> morning & weekly missed, evening not yet due
    const sunBeforeEvening = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-27T09:30:00Z")
    );
    assert.deepEqual(sunBeforeEvening.missed_rituals, ["morning", "weekly"]);
    assert.equal(sunBeforeEvening.missedMorningRitual, true);
    assert.ok(sunBeforeEvening.bullets.some((b) => /weekly/i.test(b)));

    // 2026-12-27 (Sun) 12:00Z == 21:00 JST -> all three missed
    const sunLate = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-27T12:00:00Z")
    );
    assert.deepEqual(sunLate.missed_rituals, ["morning", "evening", "weekly"]);
    assert.equal(sunLate.missedMorningRitual, true);

    // Failed run does NOT clear missed ritual
    await engine.schedule.record_run({
      ritual_type: "evening",
      local_date: "2026-12-27",
      status: "failed",
    });
    const afterFailedEvening = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-27T12:00:00Z")
    );
    assert.deepEqual(afterFailedEvening.missed_rituals, ["morning", "evening", "weekly"]);

    // Non-failed runs clear each corresponding ritual for localDate
    await engine.schedule.record_run({
      ritual_type: "morning",
      local_date: "2026-12-27",
      status: "completed",
    });
    const afterMorning = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-27T12:00:00Z")
    );
    assert.deepEqual(afterMorning.missed_rituals, ["evening", "weekly"]);
    assert.equal(afterMorning.missedMorningRitual, false);

    await engine.schedule.record_run({
      ritual_type: "evening",
      local_date: "2026-12-27",
      status: "skipped",
    });
    await engine.schedule.record_run({
      ritual_type: "weekly",
      local_date: "2026-12-27",
      status: "completed",
    });
    const afterAll = await buildSessionBriefing(
      store,
      trust,
      new Date("2026-12-27T12:00:00Z")
    );
    assert.deepEqual(afterAll.missed_rituals, []);
    assert.equal(afterAll.missedMorningRitual, false);
  });
});

test("tasks.upsert preserves legacy timestamp_ms as created_at and stale_days on edit", async (t) => {
  await withTempEngine(async ({ store, trust, engine }) => {
    await engine.profile.patch({ timezone: "UTC" });

    // Seed a legacy task stored without created_at
    const legacy = await store.put("task", "00000000-0000-4000-8000-000000000801", {
      title: "Legacy waiting task",
      status: "waiting",
      waiting_on: "Alex",
      priority: "high",
    });
    const laterMs = legacy.timestamp_ms + 4 * 86_400_000;
    const expectedCreatedAt = new Date(legacy.timestamp_ms).toISOString();

    t.mock.timers.enable({ apis: ["Date"], now: laterMs });
    try {
      const updated = await engine.tasks.upsert({
        id: legacy.id,
        title: "Legacy waiting task (edited)",
      });
      assert.equal(updated.data.created_at, expectedCreatedAt);

      const briefing = await buildSessionBriefing(store, trust, new Date(laterMs));
      const found = briefing.urgent_tasks.find((task) => task.id === legacy.id);
      assert.equal(found?.stale_days, 4);
    } finally {
      t.mock.timers.reset();
    }
  });
});

test("buildSessionBriefing filters recent_life_logs by 7-day window independently of cap", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    await engine.profile.patch({ timezone: "UTC" });
    const now = new Date("2026-12-22T10:00:00Z");

    // 4 total entries (< 5): 2 on inclusive lower bound (2026-12-16) with distinct timestamp_ms,
    // 1 at localDate - 7d (2026-12-15, excluded), and 1 future date (2026-12-23, excluded).
    const sameDayOlder = await store.put(
      "life_log",
      "00000000-0000-4000-8000-000000000901",
      {
        area: "journal",
        date: "2026-12-16",
        summary: "Earlier note on boundary day",
      }
    );
    const sameDayNewer = await store.put(
      "life_log",
      "00000000-0000-4000-8000-000000000902",
      {
        area: "journal",
        date: "2026-12-16",
        summary: "Later note on boundary day",
      }
    );
    await store.put("life_log", "00000000-0000-4000-8000-000000000903", {
      area: "health",
      date: "2026-12-15",
      summary: "Seven days ago — outside window",
    });
    await store.put("life_log", "00000000-0000-4000-8000-000000000904", {
      area: "journal",
      date: "2026-12-23",
      summary: "Future entry — outside window",
    });

    const briefing = await buildSessionBriefing(store, trust, now);
    assert.deepEqual(
      briefing.recent_life_logs.map((l) => l.id),
      [sameDayNewer.id, sameDayOlder.id]
    );
  });
});

test("afterWrite is best-effort on index.lock and autoCommit='auto' skips non-git dirs and read-only calls", async () => {
  const gitDir = await mkdtemp(path.join(os.tmpdir(), "perry-best-effort-git-"));
  const plainDir = await mkdtemp(path.join(os.tmpdir(), "perry-auto-plain-"));
  const secretToken = generateMasterKey();
  try {
    // 1. index.lock blocks commit -> write still persists, redacted warning logged, never throws
    await execFileAsync("git", ["init", "-b", "main"], { cwd: gitDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: gitDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: gitDir });

    const lockPath = path.join(gitDir, ".git", "index.lock");
    await writeFile(lockPath, "locked\n", "utf8");

    const warnings: string[] = [];
    const store = new VaultStore(path.join(gitDir, "vault"), parseMasterKey(secretToken));
    const trust = new TrustManager(store);
    const engine = new PerryEngine(store, trust, {
      autoCommit: "auto",
      repoDir: gitDir,
      onWarning: (msg) => warnings.push(msg),
    });

    const savedTask = await engine.tasks.upsert({ title: "Must persist despite index.lock" });
    assert.equal(savedTask.data.title, "Must persist despite index.lock");
    assert.equal((await engine.tasks.list()).length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /auto-commit|index\.lock/i);
    assert.equal(warnings[0].includes(secretToken), false);

    // Removing index.lock allows subsequent watcher write to commit cleanly
    await rm(lockPath);
    const watcher = await engine.watchers.upsert({
      title: "Recovered",
      source_kind: "tasks",
      condition: "Any overdue task",
    });
    const checked = await engine.watchers.record_check({
      id: watcher.id,
      status: "deferred_quiet",
      deferred_alerts: [{ item_key: "k1", title: "A", summary: "B" }],
    });
    assert.equal(checked.written, true);
    assert.equal(checked.committed, true);

    const { stdout: logMsg } = await execFileAsync(
      "git",
      ["log", "-1", "--format=%s"],
      { cwd: gitDir }
    );
    assert.match(logMsg.trim(), /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    // 2. autoCommit: "auto" rejects missing/blank repoDir
    assert.throws(() => new PerryEngine(store, trust, { autoCommit: "auto" }));
    assert.throws(
      () => new PerryEngine(store, trust, { autoCommit: "auto", repoDir: "   " })
    );

    // 3. autoCommit: "auto" skips git completely in non-git dir and on read-only calls
    const origPath = process.env.PATH;
    const plainStore = new VaultStore(path.join(plainDir, "vault"), parseMasterKey(secretToken));
    const plainTrust = new TrustManager(plainStore);
    const plainWarnings: string[] = [];
    const plainEngine = new PerryEngine(plainStore, plainTrust, {
      autoCommit: "auto",
      repoDir: plainDir,
      onWarning: (msg) => plainWarnings.push(msg),
    });

    process.env.PATH = "";
    try {
      // Read-only briefing must NOT touch git even when PATH is empty
      const briefing = await plainEngine.sessionBriefing();
      assert.equal(briefing.assistant_name, "Perry");
      assert.equal(plainWarnings.length, 0);
    } finally {
      process.env.PATH = origPath;
    }

    // Write in plain dir silently skips commit without warning
    await plainEngine.tasks.upsert({ title: "No git repo here" });
    assert.equal((await plainEngine.tasks.list()).length, 1);
    assert.equal(plainWarnings.length, 0);

    // 4. Read-only calls in a git repo also skip git even with PATH=""
    const roEngine = new PerryEngine(store, trust, {
      autoCommit: "auto",
      repoDir: gitDir,
      onWarning: (msg) => warnings.push(msg),
    });
    process.env.PATH = "";
    try {
      const briefing = await roEngine.sessionBriefing();
      assert.ok(briefing);
      assert.equal(warnings.length, 1);
    } finally {
      process.env.PATH = origPath;
    }
  } finally {
    await rm(gitDir, { recursive: true, force: true });
    await rm(plainDir, { recursive: true, force: true });
  }
});

test("buildSessionBriefing ranks omitted/corrupt memory importance as normal and treats date-only due_at as local date", async () => {
  await withTempEngine(async ({ store, trust, engine }) => {
    await engine.profile.patch({ timezone: "America/New_York" });

    // Omitted and corrupt importance should rank as "normal" (1), ahead of newer explicit "low" (2)
    const omitted = await store.put("memory", "00000000-0000-4000-8000-000000000901", {
      topic: "Omitted importance",
      content: "Should rank as normal",
    });
    const corrupt = await store.put("memory", "00000000-0000-4000-8000-000000000902", {
      topic: "Corrupt importance",
      content: "Should fall back to normal",
      importance: "bogus" as unknown as "normal",
    });
    const explicitNormals: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const m = await store.put("memory", `00000000-0000-4000-8000-00000000091${i}`, {
        topic: `Normal ${i}`,
        content: `Normal content ${i}`,
        importance: "normal",
      });
      explicitNormals.push(m.id);
    }
    const newerLow = await store.put("memory", "00000000-0000-4000-8000-000000000999", {
      topic: "Newer low",
      content: "Should be pushed out by cap of 8",
      importance: "low",
    });

    // Afternoon in America/New_York (EST = UTC-5): 2026-12-22 14:00 local time
    const now = new Date("2026-12-22T19:00:00Z");
    const dueToday = await engine.tasks.upsert({
      title: "Date-only due today",
      priority: "normal",
      due_at: "2026-12-22",
    });
    const dueYesterday = await engine.tasks.upsert({
      title: "Date-only due yesterday",
      priority: "normal",
      due_at: "2026-12-21",
    });

    const briefing = await buildSessionBriefing(store, trust, now);

    assert.equal(briefing.key_memories.length, 8);
    const memoryIds = briefing.key_memories.map((m) => m.id);
    assert.ok(memoryIds.includes(omitted.id), "omitted importance should be kept in top 8");
    assert.ok(memoryIds.includes(corrupt.id), "corrupt importance should fall back to normal");
    assert.equal(memoryIds.includes(newerLow.id), false, "newer low should not displace omitted/corrupt");
    assert.equal(memoryIds[0], explicitNormals[5]);

    const taskById = new Map(briefing.urgent_tasks.map((t) => [t.id, t]));
    assert.ok(taskById.has(dueToday.id), "date-only task due today should be urgent");
    assert.equal(taskById.get(dueToday.id)?.overdue_days, undefined);
    assert.equal(taskById.get(dueYesterday.id)?.overdue_days, 1);
  });
});
