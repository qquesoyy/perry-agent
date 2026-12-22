import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { DEFAULT_SCHEDULE_CONFIG } from "../../src/core/briefing.js";
import {
  applyLocalSchedules,
  generateAntigravitySidecar,
  generateLaunchdPlist,
  generateSystemdUnits,
  generateWindowsSchtasksArgs,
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

test("generateAntigravitySidecar emits valid sidecar schema with CRON_TZ, --, restart_policy always, and read-only grants", () => {
  const sidecar = generateAntigravitySidecar("morning", SAMPLE_SCHEDULE, "Europe/Moscow");
  assert.equal(sidecar.builtin, "schedule");
  assert.equal(sidecar.restart_policy, "always");
  assert.ok(Array.isArray(sidecar.args));
  const args = sidecar.args as string[];
  assert.equal(args[0], "CRON_TZ=Europe/Moscow 30 8 * * *");
  assert.ok(args.includes("--"));
  const prompt = args[args.indexOf("--") + 1];
  assert.match(prompt, /quiet hours/i);
  assert.match(prompt, /22:00-08:00/);

  const perms = sidecar.agent_permissions as { access_grants: string[] };
  assert.ok(perms && Array.isArray(perms.access_grants));
  assert.ok(perms.access_grants.includes("perry_session_briefing"));
  assert.ok(perms.access_grants.includes("calendar_list_events"));
  for (const grant of perms.access_grants) {
    assert.equal(grant.includes("*"), false, `Wildcard grant forbidden: ${grant}`);
  }
  assert.equal(perms.access_grants.includes("gmail_send"), false);
  assert.equal(perms.access_grants.includes("files_delete"), false);
  assert.equal(perms.access_grants.includes("stripe_pay"), false);

  const weekly = generateAntigravitySidecar("weekly", SAMPLE_SCHEDULE, "UTC");
  assert.equal((weekly.args as string[])[0], "CRON_TZ=UTC 15 18 * * 0");

  const reminders = generateAntigravitySidecar("deadline", SAMPLE_SCHEDULE, "UTC");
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
    // 4 canonical rituals (deadline deduplicated with reminders) * (plist + sidecar) = 8
    assert.equal(mac.applied.length, 8);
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
    // 4 rituals * (service + timer + sidecar) = 12
    assert.equal(linux.applied.length, 12);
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
    // 4 rituals * (schtasks spec + sidecar) = 8
    assert.equal(win.applied.length, 8);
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
    assert.equal(defaultPlan.applied.length, 8);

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
