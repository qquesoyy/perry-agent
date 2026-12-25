import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { DEFAULT_SCHEDULE_CONFIG } from "../../src/core/briefing.js";
import { TrustManager } from "../../src/core/trust.js";
import { WatcherManager } from "../../src/core/watchers.js";
import { formatAntigravityAccessGrant } from "../../src/proactive/allowlist.js";
import {
  applyLocalSchedules,
  generateAntigravitySidecar,
  generateAntigravityWatchersSidecar,
  generateLaunchdPlist,
  generateSystemdUnits,
  generateWindowsSchtasksArgs,
  removeLocalSchedules,
} from "../../src/proactive/scheduler.js";
import type { ScheduleConfig } from "../../src/types.js";

const SAMPLE_SCHEDULE: ScheduleConfig = {
  ...DEFAULT_SCHEDULE_CONFIG,
  timezone: "Europe/Moscow",
  morning_time: "08:30",
  evening_time: "20:45",
  weekly_day: 0,
  weekly_time: "18:15",
  quiet_hours_start: "22:00",
  quiet_hours_end: "08:00",
  max_notifications_per_hour: 3,
  enabled_rituals: ["morning", "evening", "weekly", "reminders", "deadline"],
  approved_background_connectors: [
    "mcp(*)",
    "*",
    "gmail_send",
    "calendar_list_events",
    "files_delete",
    "stripe_pay",
  ],
  sidecar_enabled: false,
};

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("generateLaunchdPlist outputs valid XML-escaped plist for daily, weekly, and hourly rituals", () => {
  const plist = generateLaunchdPlist(
    "morning",
    SAMPLE_SCHEDULE,
    "/Users/test/a&b <bin>/perry's \"tool\""
  );
  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(plist, /<!DOCTYPE plist PUBLIC/);
  assert.match(plist, /<key>Label<\/key>\s*<string>io\.perry-agent\.morning<\/string>/);
  assert.match(
    plist,
    /<string>\/Users\/test\/a&amp;b &lt;bin&gt;\/perry&apos;s &quot;tool&quot;<\/string>/
  );
  assert.match(plist, /<string>run-ritual<\/string>\s*<string>morning<\/string>/);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>8<\/integer>/);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>30<\/integer>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<false\/>/);

  const weekly = generateLaunchdPlist("weekly", SAMPLE_SCHEDULE, "/usr/local/bin/perry");
  assert.match(weekly, /<key>Weekday<\/key>\s*<integer>0<\/integer>/);
  assert.match(weekly, /<key>Hour<\/key>\s*<integer>18<\/integer>/);
  assert.match(weekly, /<key>Minute<\/key>\s*<integer>15<\/integer>/);

  const reminders = generateLaunchdPlist("deadline", SAMPLE_SCHEDULE, "/usr/local/bin/perry");
  assert.match(reminders, /io\.perry-agent\.reminders/);
  assert.match(reminders, /<string>reminders<\/string>/);
  assert.match(reminders, /<key>Minute<\/key>\s*<integer>0<\/integer>/);

  assert.throws(() => generateLaunchdPlist("morning", SAMPLE_SCHEDULE, "/bin/perry\n--bad"));
});

test("generateSystemdUnits produces valid escaped service and timer units", () => {
  const morning = generateSystemdUnits(
    "evening",
    SAMPLE_SCHEDULE,
    "/home/user/My Apps/perry%1$HOME\"bin"
  );
  assert.match(morning.service, /\[Unit\]/);
  assert.match(morning.service, /\[Service\]/);
  assert.match(morning.service, /Type=oneshot/);
  assert.match(
    morning.service,
    /ExecStart="\/home\/user\/My Apps\/perry%%1\$\$HOME\\"bin" run-ritual evening/
  );
  assert.match(morning.timer, /\[Timer\]/);
  assert.match(morning.timer, /OnCalendar=\*-\*-\* 20:45:00/);
  assert.match(morning.timer, /Persistent=true/);
  assert.match(morning.timer, /WantedBy=timers\.target/);

  const weekly = generateSystemdUnits("weekly", SAMPLE_SCHEDULE, "/usr/bin/perry");
  assert.match(weekly.timer, /OnCalendar=Sun \*-\*-\* 18:15:00/);

  const reminders = generateSystemdUnits("reminders", SAMPLE_SCHEDULE, "/usr/bin/perry");
  assert.match(reminders.timer, /OnCalendar=hourly/);
});

test("generateWindowsSchtasksArgs returns valid schtasks argv arrays and rejects unsafe paths", () => {
  const morning = generateWindowsSchtasksArgs(
    "morning",
    SAMPLE_SCHEDULE,
    "C:\\Program Files\\Perry\\perry.exe"
  );
  assert.equal(morning[0], "/Create");
  assert.ok(morning.includes("/F"));
  assert.ok(morning.includes("/TN"));
  assert.ok(morning.includes("PerryAgent\\morning"));
  assert.ok(morning.includes("/SC"));
  assert.ok(morning.includes("DAILY"));
  assert.ok(morning.includes("/ST"));
  assert.ok(morning.includes("08:30"));
  assert.ok(morning.includes('"C:\\Program Files\\Perry\\perry.exe" run-ritual morning'));

  const weekly = generateWindowsSchtasksArgs("weekly", SAMPLE_SCHEDULE, "C:\\perry.exe");
  assert.ok(weekly.includes("WEEKLY"));
  assert.ok(weekly.includes("/D"));
  assert.ok(weekly.includes("SUN"));
  assert.ok(weekly.includes("18:15"));

  const reminders = generateWindowsSchtasksArgs("deadline", SAMPLE_SCHEDULE, "C:\\perry.exe");
  assert.ok(reminders.includes("HOURLY"));
  assert.ok(reminders.includes("PerryAgent\\reminders"));

  assert.throws(() =>
    generateWindowsSchtasksArgs("morning", SAMPLE_SCHEDULE, 'C:\\bad"cmd.exe')
  );
});

test("formatAntigravityAccessGrant converts valid MCP tools and rejects wildcards, payments, unauthorized perry tools, and bare names", () => {
  assert.equal(
    formatAntigravityAccessGrant("perry_session_briefing"),
    "mcp(perry-agent/perry_session_briefing)"
  );
  assert.equal(
    formatAntigravityAccessGrant("perry_watchers"),
    "mcp(perry-agent/perry_watchers)"
  );
  assert.equal(
    formatAntigravityAccessGrant("perry_schedule"),
    "mcp(perry-agent/perry_schedule)"
  );
  assert.equal(
    formatAntigravityAccessGrant("perry_memory"),
    "mcp(perry-agent/perry_memory)"
  );
  assert.equal(
    formatAntigravityAccessGrant("mcp(perry-agent/perry_session_briefing)"),
    "mcp(perry-agent/perry_session_briefing)"
  );
  assert.equal(
    formatAntigravityAccessGrant("mcp__gcal__create_event"),
    "mcp(gcal/create_event)"
  );
  assert.equal(
    formatAntigravityAccessGrant("gcal/list_events"),
    "mcp(gcal/list_events)"
  );
  assert.equal(
    formatAntigravityAccessGrant("gcal.list_events"),
    "mcp(gcal/list_events)"
  );
  assert.equal(
    formatAntigravityAccessGrant("mcp(gcal/list_events)"),
    "mcp(gcal/list_events)"
  );

  for (const rejected of [
    "",
    "   ",
    "gcal list_events",
    "mcp(*)",
    "*",
    "gcal/list_*",
    "gcal/list_?",
    "stripe_charge",
    "mcp(stripe/pay)",
    "mcp(gcal/create_invoice)",
    "perry_trust",
    "perry_onboarding",
    "perry_files_index",
    "mcp(perry-agent/perry_trust)",
    "mcp(evil/perry_watchers)",
    "mcp__evil__perry_watchers",
    "calendar_list_events",
    "google_calendar_create_event",
    "a.b.c",
    "mcp__a__b__c",
  ]) {
    assert.equal(
      formatAntigravityAccessGrant(rejected),
      null,
      `Expected null for ${JSON.stringify(rejected)}`
    );
  }
});

test("generateAntigravitySidecar emits valid sidecar schema with CRON_TZ, --model=flash_lite, workspace_uris, record_run, and mcp(...) grants", () => {
  const scheduleWithValidExternal: ScheduleConfig = {
    ...SAMPLE_SCHEDULE,
    approved_background_connectors: [
      ...(SAMPLE_SCHEDULE.approved_background_connectors ?? []),
      "gcal.list_events",
    ],
  };
  const workspaceDir = path.join(os.tmpdir(), "perry-ws-demo");
  const sidecar = generateAntigravitySidecar(
    "morning",
    scheduleWithValidExternal,
    "Europe/Moscow",
    workspaceDir
  );
  assert.equal(sidecar.builtin, "schedule");
  assert.equal(sidecar.display_name, "Perry: Morning Focus");
  assert.ok(typeof sidecar.description === "string" && sidecar.description.length > 0);
  assert.equal(sidecar.restart_policy, "always");
  assert.ok(Array.isArray(sidecar.args));
  const args = sidecar.args as string[];
  assert.equal(args[0], "CRON_TZ=Europe/Moscow 30 8 * * *");
  assert.ok(args.includes("--model=flash_lite"));
  assert.ok(args.includes("--"));
  assert.ok(args.indexOf("--model=flash_lite") < args.indexOf("--"));
  const prompt = args[args.indexOf("--") + 1];
  assert.match(prompt, /quiet hours/i);
  assert.match(prompt, /22:00-08:00/);
  assert.match(prompt, /perry_session_briefing/);
  assert.match(prompt, /record_run/);
  assert.match(prompt, /completed/);

  const perms = sidecar.agent_permissions as {
    workspace_uris?: string[];
    access_grants: string[];
  };
  assert.ok(perms && Array.isArray(perms.access_grants));
  assert.ok(perms.workspace_uris?.some((u) => u.startsWith("file://")));
  assert.ok(perms.access_grants.includes("mcp(perry-agent/perry_session_briefing)"));
  assert.ok(perms.access_grants.includes("mcp(perry-agent/perry_schedule)"));
  assert.ok(perms.access_grants.includes("mcp(gcal/list_events)"));
  assert.equal(perms.access_grants.includes("calendar_list_events"), false);
  assert.equal(perms.access_grants.includes("perry_session_briefing"), false);
  for (const grant of perms.access_grants) {
    assert.equal(grant.includes("*"), false, `Wildcard grant forbidden: ${grant}`);
    assert.match(grant, /^mcp\([^/\s]+\/[^/\s]+\)$/);
  }
  assert.equal(perms.access_grants.includes("gmail_send"), false);
  assert.equal(perms.access_grants.includes("files_delete"), false);
  assert.equal(perms.access_grants.includes("stripe_pay"), false);

  const evening = generateAntigravitySidecar("evening", SAMPLE_SCHEDULE, "UTC");
  assert.equal(evening.display_name, "Perry: Evening Check-In");
  assert.equal(
    "workspace_uris" in (evening.agent_permissions as Record<string, unknown>),
    false
  );

  const weekly = generateAntigravitySidecar("weekly", SAMPLE_SCHEDULE, "UTC");
  assert.equal(weekly.display_name, "Perry: Weekly Review");
  assert.equal((weekly.args as string[])[0], "CRON_TZ=UTC 15 18 * * 0");

  const reminders = generateAntigravitySidecar("deadline", SAMPLE_SCHEDULE, "UTC");
  assert.equal(reminders.display_name, "Perry: Reminders");
  const reminderArgs = reminders.args as string[];
  assert.equal(reminderArgs[0], "CRON_TZ=UTC 0 * * * *");
  const reminderPrompt = reminderArgs[reminderArgs.indexOf("--") + 1];
  assert.match(reminderPrompt, /quiet hours/i);
  assert.match(reminderPrompt, /silence rule/i);

  assert.throws(() => generateAntigravitySidecar("morning", SAMPLE_SCHEDULE, "Invalid/Zone"));
  assert.throws(() => generateAntigravitySidecar("morning", SAMPLE_SCHEDULE, "UTC\nrm -rf /"));
});

test("applyLocalSchedules writes artifacts inside configRoot, supports dryRun, deduplicates deadline/reminders, and never writes user_config.json", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-sched-test-"));
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(path.join(dir, "vault"), key);
  const configRoot = path.join(dir, "home");

  try {
    await store.put("schedule", "default", SAMPLE_SCHEDULE, { mergeFields: false });

    // dryRun plans files without writing
    const dry = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: true,
      configRoot,
      perryBin: "/opt/perry/bin/perry",
    });
    assert.ok(dry.applied.length > 0);
    for (const target of dry.applied) {
      assert.equal(await exists(target), false);
    }

    // macOS apply
    const mac = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "mac"),
      perryBin: "/opt/perry/bin/perry",
    });
    // 4 canonical OS plists (deadline deduplicated with reminders) + 3 Antigravity sidecars (no hourly reminders sidecar) = 7
    assert.equal(mac.applied.length, 7);
    assert.equal(
      mac.applied.some((p) => p.includes("perry-agent-reminders")),
      false
    );
    assert.equal(
      mac.applied.some((p) => p.endsWith("io.perry-agent.reminders.plist")),
      true
    );
    for (const target of mac.applied) {
      assert.equal(await exists(target), true);
      assert.equal(target.includes("user_config.json"), false);
      assert.ok(target.startsWith(path.join(configRoot, "mac") + path.sep));
    }
    const sidecarPath = mac.applied.find((p) => p.endsWith("perry-agent-morning/sidecar.json"));
    assert.ok(sidecarPath);
    const parsedSidecar = JSON.parse(await readFile(sidecarPath, "utf8")) as Record<string, unknown>;
    assert.equal(parsedSidecar.builtin, "schedule");
    assert.equal(
      await exists(path.join(configRoot, "mac", ".gemini", "config", "user_config.json")),
      false
    );

    // Linux apply
    const linux = await applyLocalSchedules(store, {
      platform: "linux",
      dryRun: false,
      configRoot: path.join(configRoot, "linux"),
      perryBin: "/usr/local/bin/perry",
    });
    // 4 rituals * (service + timer) + 3 sidecars = 11
    assert.equal(linux.applied.length, 11);
    assert.equal(
      linux.applied.some((p) => p.endsWith(path.join("perry-agent-reminders", "sidecar.json"))),
      false
    );
    for (const target of linux.applied) {
      assert.equal(await exists(target), true);
      assert.equal(target.includes("user_config.json"), false);
    }

    // Windows apply
    const win = await applyLocalSchedules(store, {
      platform: "win32",
      dryRun: false,
      configRoot: path.join(configRoot, "win"),
      perryBin: "C:\\Tools\\perry.exe",
    });
    // 4 schtasks specs + 3 sidecars = 7
    assert.equal(win.applied.length, 7);
    assert.equal(
      win.applied.some((p) => p.endsWith(path.join("perry-agent-reminders", "sidecar.json"))),
      false
    );
    for (const target of win.applied) {
      assert.equal(await exists(target), true);
      assert.equal(target.includes("user_config.json"), false);
    }
    const winSpecPath = win.applied.find((p) => p.endsWith("perry-agent-morning.schtasks.json"));
    assert.ok(winSpecPath);
    const parsedWin = JSON.parse(await readFile(winSpecPath, "utf8")) as { args: string[] };
    assert.equal(parsedWin.args[0], "/Create");

    // Empty vault falls back to DEFAULT_SCHEDULE_CONFIG and resolves an absolute default perryBin
    const emptyVaultStore = new VaultStore(path.join(dir, "empty-vault"), key);
    const defaultPlan = await applyLocalSchedules(emptyVaultStore, {
      platform: "darwin",
      dryRun: true,
      configRoot: path.join(configRoot, "default"),
    });
    assert.equal(defaultPlan.applied.length, 7);

    const defaultWritten = await applyLocalSchedules(emptyVaultStore, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "default-written"),
    });
    const defaultPlistPath = defaultWritten.applied.find((p) =>
      p.endsWith("io.perry-agent.morning.plist")
    );
    assert.ok(defaultPlistPath);
    const defaultPlist = await readFile(defaultPlistPath, "utf8");
    const binMatch = defaultPlist.match(/<array>\s*<string>([^<]+)<\/string>/);
    assert.ok(binMatch && path.posix.isAbsolute(binMatch[1]));

    // Explicit relative perryBin is rejected on darwin and linux
    await assert.rejects(() =>
      applyLocalSchedules(store, {
        platform: "darwin",
        dryRun: true,
        configRoot: path.join(configRoot, "rel-mac"),
        perryBin: "perry",
      })
    );
    await assert.rejects(() =>
      applyLocalSchedules(store, {
        platform: "linux",
        dryRun: true,
        configRoot: path.join(configRoot, "rel-linux"),
        perryBin: "./bin/perry",
      })
    );

    // profile.timezone overrides schedule.timezone in sidecar CRON_TZ
    await store.put("profile", "default", { timezone: "America/New_York" });
    const tzApplied = await applyLocalSchedules(store, {
      platform: "linux",
      dryRun: false,
      configRoot: path.join(configRoot, "profile-tz"),
      perryBin: "/usr/local/bin/perry",
    });
    const tzSidecarPath = tzApplied.applied.find((p) =>
      p.endsWith("perry-agent-morning/sidecar.json")
    );
    assert.ok(tzSidecarPath);
    const tzSidecar = JSON.parse(await readFile(tzSidecarPath, "utf8")) as {
      args: string[];
    };
    assert.match(tzSidecar.args[0], /^CRON_TZ=America\/New_York /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scheduler wraps JS scripts in process.execPath, rejects .ts in resolveDefaultPerryBin, and removes OS schedules cleanly", async () => {
  const escapeXml = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  const jsBin = "/opt/perry/bin/perry.mjs";
  const plist = generateLaunchdPlist("morning", SAMPLE_SCHEDULE, jsBin);
  assert.ok(
    plist.includes(
      `<string>${escapeXml(process.execPath)}</string>\n    <string>${jsBin}</string>`
    )
  );
  const unit = generateSystemdUnits("morning", SAMPLE_SCHEDULE, "/opt/perry/cli.js");
  assert.ok(unit.service.includes(`ExecStart="${process.execPath}" "/opt/perry/cli.js" run-ritual morning`));
  const winArgs = generateWindowsSchtasksArgs("morning", SAMPLE_SCHEDULE, "C:\\Perry\\perry.cjs");
  assert.ok(winArgs.includes(`"${process.execPath}" "C:\\Perry\\perry.cjs" run-ritual morning`));

  // resolveDefaultPerryBin rejects .ts argv[1]
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-sched-remove-"));
  const origPath = process.env.PATH;
  const origArgv1 = process.argv[1];
  try {
    process.env.PATH = "";
    process.argv[1] = path.join(dir, "index.ts");
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(path.join(dir, "vault"), key);
    const homeDir = path.join(dir, "home");
    const applied = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: homeDir,
    });
    const plistPath = applied.applied.find((p) => p.endsWith("io.perry-agent.morning.plist"));
    assert.ok(plistPath);
    const plistXml = await readFile(plistPath, "utf8");
    assert.equal(plistXml.includes("index.ts"), false);
    assert.ok(plistXml.includes("<string>/usr/local/bin/perry</string>"));

    // Seed non-Perry LaunchAgent, systemd units, and Windows schedule specs
    const unrelatedPlist = path.join(homeDir, "Library", "LaunchAgents", "com.other.agent.plist");
    await writeFile(unrelatedPlist, "keep", "utf8");

    const dryRm = await removeLocalSchedules({ platform: "darwin", homeDir, dryRun: true });
    assert.ok(dryRm.removed.length >= 1);
    assert.equal(await exists(plistPath), true);

    const rmMac = await removeLocalSchedules({ platform: "darwin", homeDir });
    assert.ok(rmMac.removed.includes(plistPath));
    assert.equal(await exists(plistPath), false);
    assert.equal(await exists(unrelatedPlist), true);

    const systemdDir = path.join(homeDir, ".config", "systemd", "user");
    await mkdir(systemdDir, { recursive: true });
    const svc = path.join(systemdDir, "perry-agent-morning.service");
    const tmr = path.join(systemdDir, "perry-agent-morning.timer");
    const otherUnit = path.join(systemdDir, "other.timer");
    await writeFile(svc, "s");
    await writeFile(tmr, "t");
    await writeFile(otherUnit, "o");
    const rmLinux = await removeLocalSchedules({ platform: "linux", homeDir });
    assert.deepEqual(rmLinux.removed.sort(), [svc, tmr].sort());
    assert.equal(await exists(otherUnit), true);

    const winDir = path.join(homeDir, ".perry-agent", "schedules");
    await mkdir(winDir, { recursive: true });
    const winSpec = path.join(winDir, "perry-agent-morning.schtasks.json");
    const otherWin = path.join(winDir, "other.json");
    await writeFile(winSpec, "{}");
    await writeFile(otherWin, "{}");
    const rmWin = await removeLocalSchedules({ platform: "win32", homeDir });
    assert.deepEqual(rmWin.removed, [winSpec]);
    assert.equal(await exists(otherWin), true);
  } finally {
    process.env.PATH = origPath;
    process.argv[1] = origArgv1;
    await rm(dir, { recursive: true, force: true });
  }
});

test("generateAntigravityWatchersSidecar validates timezone, emits pre-gate args, omits workspace_uris when unset, clamps cron, and formats mcp(...) grants", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-watchers-sidecar-"));
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(path.join(dir, "vault"), key);
    const trust = new TrustManager(store);
    const manager = new WatcherManager(store, trust);

    const autoWatcher = await manager.upsert({
      title: "Studio sync",
      source_kind: "calendar",
      condition: "New booking for Kirill",
      interval_minutes: 5,
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Create mirror event",
        target_scope: "Stability calendar",
        allowed_tools: ["mcp__gcal__create_event", "google_calendar_create_event"],
      },
    });
    const pausedWatcher = await manager.upsert({
      title: "Paused sync",
      source_kind: "calendar",
      condition: "Paused rule",
      interval_minutes: 5,
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Should not grant",
        target_scope: "None",
        allowed_tools: ["mcp__gcal__delete_paused"],
      },
    });
    await manager.pause(pausedWatcher.id);

    const list = await manager.list();
    assert.equal(list.length, 2);

    const scheduleWithGcal: ScheduleConfig = {
      ...SAMPLE_SCHEDULE,
      approved_background_connectors: [
        ...(SAMPLE_SCHEDULE.approved_background_connectors ?? []),
        "gcal.list_events",
      ],
    };

    const sidecarNoWs = generateAntigravityWatchersSidecar(
      list,
      scheduleWithGcal,
      "Europe/Moscow"
    );
    assert.equal(sidecarNoWs.builtin, "schedule");
    assert.equal(sidecarNoWs.restart_policy, "always");
    assert.ok(typeof sidecarNoWs.display_name === "string" && sidecarNoWs.display_name.length > 0);
    assert.ok(typeof sidecarNoWs.description === "string" && sidecarNoWs.description.length > 0);
    const args = sidecarNoWs.args as string[];
    assert.equal(args[0], "CRON_TZ=Europe/Moscow */15 * * * *");
    assert.equal(args.includes("agentapi"), false);
    assert.equal(args.includes("new-conversation"), false);
    assert.ok(args.includes("watchers"));
    assert.ok(args.includes("gate"));
    assert.ok(args.includes("--platform"));
    assert.ok(args.includes("antigravity"));
    assert.ok(args.includes("--run-agentapi"));
    const perms = sidecarNoWs.agent_permissions as {
      workspace_uris?: string[];
      access_grants: string[];
    };
    assert.equal("workspace_uris" in perms, false);
    assert.ok(perms.access_grants.includes("mcp(gcal/create_event)"));
    assert.ok(perms.access_grants.includes("mcp(gcal/list_events)"));
    assert.ok(perms.access_grants.includes("mcp(perry-agent/perry_watchers)"));
    assert.equal(perms.access_grants.includes("google_calendar_create_event"), false);
    assert.equal(perms.access_grants.includes("calendar_list_events"), false);
    assert.equal(perms.access_grants.includes("perry_session_briefing"), false);
    assert.equal(perms.access_grants.includes("mcp(perry-agent/perry_session_briefing)"), false);
    assert.equal(perms.access_grants.includes("mcp(gcal/delete_paused)"), false);
    assert.equal(perms.access_grants.includes("gmail_send"), false);
    assert.equal(perms.access_grants.includes("stripe_pay"), false);
    for (const grant of perms.access_grants) {
      assert.equal(grant.includes("*"), false, `Wildcard grant forbidden: ${grant}`);
      assert.equal(grant.includes("?"), false, `Wildcard grant forbidden: ${grant}`);
      assert.match(grant, /^mcp\([^/\s]+\/[^/\s]+\)$/);
    }

    const sidecarJsBin = generateAntigravityWatchersSidecar(
      list,
      scheduleWithGcal,
      "Europe/Moscow",
      "/tmp/my-perry-ws",
      { watcherId: autoWatcher.id, perryBin: "/opt/perry/bin/perry.mjs" }
    );
    const jsArgs = sidecarJsBin.args as string[];
    assert.equal(jsArgs[1], process.execPath);
    assert.equal(jsArgs[2], "/opt/perry/bin/perry.mjs");
    assert.ok(jsArgs.includes("--workspace"));
    assert.ok(jsArgs.includes("--id"));
    assert.ok(jsArgs.includes(autoWatcher.id));

    assert.throws(() =>
      generateAntigravityWatchersSidecar([autoWatcher], SAMPLE_SCHEDULE, "Invalid/Zone")
    );
    assert.throws(() =>
      generateAntigravityWatchersSidecar([autoWatcher], SAMPLE_SCHEDULE, "UTC\nrm -rf /")
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("applyLocalSchedules emits perry-agent-watchers/sidecar.json only when enabled watchers exist", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-sched-watchers-"));
  try {
    const key = parseMasterKey(generateMasterKey());
    const store = new VaultStore(path.join(dir, "vault"), key);
    const trust = new TrustManager(store);
    const manager = new WatcherManager(store, trust);
    const workspaceDir = path.join(dir, "my-perry");
    const configRoot = path.join(dir, "home");
    await store.put("schedule", "default", SAMPLE_SCHEDULE, { mergeFields: false });

    // Paused watcher alone must NOT emit watchers sidecar (keeps darwin count at 7: 4 plists + 3 ritual sidecars)
    const paused = await manager.upsert({
      title: "Paused",
      source_kind: "calendar",
      condition: "paused",
    });
    await manager.pause(paused.id);
    const onlyPaused = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "paused"),
      perryBin: "/usr/local/bin/perry",
      workspaceDir,
    });
    assert.equal(onlyPaused.applied.length, 7);
    assert.equal(
      onlyPaused.applied.some((p) => p.includes("perry-agent-watchers")),
      false
    );

    // Enable 1 auto_act watcher with exact namespaced tool
    await manager.upsert({
      title: "Calendar mirror",
      source_kind: "calendar",
      condition: "New booking",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "calendar_write",
        instruction: "Create mirror event",
        target_scope: "Stability calendar",
        allowed_tools: ["mcp__gcal__create_event"],
      },
    });
    const withWatcher = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "active"),
      perryBin: "/usr/local/bin/perry",
      workspaceDir,
    });
    assert.equal(withWatcher.applied.length, 8);
    const watchersPath = withWatcher.applied.find((p) =>
      p.endsWith(path.join("perry-agent-watchers", "sidecar.json"))
    );
    assert.ok(watchersPath);
    const parsed = JSON.parse(await readFile(watchersPath, "utf8")) as {
      display_name?: string;
      args?: string[];
      agent_permissions?: { workspace_uris?: string[]; access_grants?: string[] };
    };
    assert.ok(parsed.display_name);
    assert.ok(parsed.args?.[0]?.startsWith("CRON_TZ=Europe/Moscow "));
    assert.ok(parsed.args?.includes("watchers"));
    assert.ok(parsed.args?.includes("gate"));
    assert.ok(parsed.args?.includes("--platform"));
    assert.ok(parsed.args?.includes("antigravity"));
    assert.ok(parsed.args?.includes("--run-agentapi"));
    assert.equal(parsed.args?.includes("agentapi"), false);
    assert.ok(
      parsed.agent_permissions?.workspace_uris?.some((u) => u.startsWith("file://"))
    );
    assert.ok(
      parsed.agent_permissions?.access_grants?.includes("mcp(gcal/create_event)")
    );
    assert.ok(
      parsed.agent_permissions?.access_grants?.includes("mcp(perry-agent/perry_watchers)")
    );
    for (const grant of parsed.agent_permissions?.access_grants ?? []) {
      assert.equal(grant.includes("*"), false);
      assert.match(grant, /^mcp\([^/\s]+\/[^/\s]+\)$/);
    }
    assert.equal(
      await exists(path.join(configRoot, "active", ".gemini", "config", "user_config.json")),
      false
    );

    // Re-running dryRun after pausing must NOT remove the existing sidecar
    const allWatchers = await manager.list({ enabled_only: true });
    for (const entry of allWatchers) {
      await manager.pause(entry.id);
    }
    const dryRunAfterPause = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: true,
      configRoot: path.join(configRoot, "active"),
      perryBin: "/usr/local/bin/perry",
      workspaceDir,
    });
    assert.equal(dryRunAfterPause.applied.length, 7);
    assert.equal(await exists(watchersPath), true);

    // Re-running non-dry-run after pausing removes stale perry-agent-watchers/sidecar.json
    const afterPause = await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "active"),
      perryBin: "/usr/local/bin/perry",
      workspaceDir,
    });
    assert.equal(afterPause.applied.length, 7);
    assert.equal(await exists(watchersPath), false);
    assert.equal(await exists(path.dirname(watchersPath)), false);

    // Re-create via resuming, then delete and verify stale sidecar is removed
    await manager.resume(allWatchers[0].id);
    await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "active"),
      perryBin: "/usr/local/bin/perry",
      workspaceDir,
    });
    assert.equal(await exists(watchersPath), true);
    for (const entry of allWatchers) {
      await manager.delete(entry.id);
    }
    await applyLocalSchedules(store, {
      platform: "darwin",
      dryRun: false,
      configRoot: path.join(configRoot, "active"),
      perryBin: "/usr/local/bin/perry",
      workspaceDir,
    });
    assert.equal(await exists(watchersPath), false);
    assert.equal(await exists(path.dirname(watchersPath)), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
