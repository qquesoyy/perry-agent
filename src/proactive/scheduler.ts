import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readdir, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { TrustManager } from "../core/trust.js";
import {
  WatcherManager,
  generateAntigravityWatchersSidecar,
} from "../core/watchers.js";
import type { RitualType, ScheduleConfig } from "../types.js";
import type { VaultStore } from "../vault/store.js";
import { formatAntigravityAccessGrant } from "./allowlist.js";
import {
  buildHeadlessAllowlist,
  canonicalRitualType,
  readProfileTimezone,
  readScheduleConfig,
  type CanonicalRitualType,
} from "./runner.js";

export { generateAntigravityWatchersSidecar };

const execFileAsync = promisify(execFile);

const HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const SAFE_TIMEZONE_REGEX = /^[A-Za-z0-9_+\-/]+$/;
const WEEKDAYS_SYSTEMD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAYS_WIN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;

interface ParsedTime {
  hour: number;
  minute: number;
  text: string;
}

function parseTime(value: string, label: string): ParsedTime {
  if (typeof value !== "string" || !HH_MM_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: "${String(value)}" (expected HH:MM)`);
  }
  const [hourStr, minStr] = value.split(":");
  return { hour: Number(hourStr), minute: Number(minStr), text: value };
}

function assertValidWeeklyDay(day: number): number {
  if (!Number.isInteger(day) || day < 0 || day > 6) {
    throw new Error(`Invalid weekly_day: "${String(day)}" (expected integer 0..6)`);
  }
  return day;
}

function assertValidTimezone(timezone: string): string {
  if (
    typeof timezone !== "string" ||
    timezone.length === 0 ||
    !SAFE_TIMEZONE_REGEX.test(timezone)
  ) {
    throw new Error(`Invalid timezone: "${String(timezone)}"`);
  }
  // Reject unknown zone identifiers using Intl.
  new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  return timezone;
}

function assertSafePerryBin(perryBin: string): string {
  if (
    typeof perryBin !== "string" ||
    perryBin.trim().length === 0 ||
    /[\0\r\n]/.test(perryBin)
  ) {
    throw new Error("Invalid perryBin: must be non-empty without control characters");
  }
  return perryBin;
}

function isJsScriptPath(bin: string): boolean {
  return /\.(mjs|cjs|js)$/i.test(bin);
}

function isAbsolutePerryBin(bin: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(bin) || /^\\\\/.test(bin);
  }
  return path.posix.isAbsolute(bin);
}

async function resolveDefaultPerryBin(platform: NodeJS.Platform): Promise<string> {
  if (process.platform === platform) {
    const binName = platform === "win32" ? "perry.exe" : "perry";
    const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
    const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const candidate = path.join(dir, binName);
      if (!isAbsolutePerryBin(candidate, platform)) continue;
      try {
        await access(candidate, mode);
        return candidate;
      } catch {
        // Keep searching PATH.
      }
    }
    const argv1 = process.argv[1];
    if (
      argv1 &&
      isAbsolutePerryBin(argv1, platform) &&
      /^(perry|index)\.(mjs|cjs|js)$/i.test(path.basename(argv1))
    ) {
      if (platform === "win32" || isJsScriptPath(argv1)) {
        return argv1;
      }
      try {
        await access(argv1, constants.X_OK);
        return argv1;
      } catch {
        // Fall through to default binary path.
      }
    }
  }
  return platform === "win32"
    ? "C:\\Program Files\\perry-agent\\perry.exe"
    : "/usr/local/bin/perry";
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeSystemdArg(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    .replace(/\$/g, () => "$$");
}

function assertInsideDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error("Scheduled artifact path escapes configRoot");
  }
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const rand = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh: FileHandle | undefined;
  try {
    fh = await open(tmpPath, "w", 0o644);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function resolveRitualTime(
  ritual: CanonicalRitualType,
  schedule: ScheduleConfig
): { kind: "daily"; time: ParsedTime } | { kind: "weekly"; weekday: number; time: ParsedTime } | { kind: "hourly" } {
  switch (ritual) {
    case "morning":
      return { kind: "daily", time: parseTime(schedule.morning_time, "morning_time") };
    case "evening":
      return { kind: "daily", time: parseTime(schedule.evening_time, "evening_time") };
    case "weekly":
      return {
        kind: "weekly",
        weekday: assertValidWeeklyDay(schedule.weekly_day),
        time: parseTime(schedule.weekly_time, "weekly_time"),
      };
    case "reminders":
      return { kind: "hourly" };
  }
}

export function generateLaunchdPlist(
  ritual: RitualType,
  schedule: ScheduleConfig,
  perryBin: string
): string {
  const canonical = canonicalRitualType(ritual);
  const bin = assertSafePerryBin(perryBin);
  const spec = resolveRitualTime(canonical, schedule);

  const calendarLines: string[] = [];
  if (spec.kind === "daily") {
    calendarLines.push(
      `    <key>Hour</key>`,
      `    <integer>${spec.time.hour}</integer>`,
      `    <key>Minute</key>`,
      `    <integer>${spec.time.minute}</integer>`
    );
  } else if (spec.kind === "weekly") {
    calendarLines.push(
      `    <key>Weekday</key>`,
      `    <integer>${spec.weekday}</integer>`,
      `    <key>Hour</key>`,
      `    <integer>${spec.time.hour}</integer>`,
      `    <key>Minute</key>`,
      `    <integer>${spec.time.minute}</integer>`
    );
  } else {
    calendarLines.push(`    <key>Minute</key>`, `    <integer>0</integer>`);
  }

  const programArgs = isJsScriptPath(bin)
    ? [assertSafePerryBin(process.execPath), bin, "run-ritual", canonical]
    : [bin, "run-ritual", canonical];

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>io.perry-agent.${escapeXml(canonical)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    `  </array>`,
    `  <key>StartCalendarInterval</key>`,
    `  <dict>`,
    ...calendarLines,
    `  </dict>`,
    `  <key>RunAtLoad</key>`,
    `  <false/>`,
    `  <key>ProcessType</key>`,
    `  <string>Background</string>`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");
}

export function generateSystemdUnits(
  ritual: RitualType,
  schedule: ScheduleConfig,
  perryBin: string
): { service: string; timer: string } {
  const canonical = canonicalRitualType(ritual);
  const bin = assertSafePerryBin(perryBin);
  const spec = resolveRitualTime(canonical, schedule);

  let onCalendar: string;
  if (spec.kind === "daily") {
    onCalendar = `*-*-* ${spec.time.text}:00`;
  } else if (spec.kind === "weekly") {
    onCalendar = `${WEEKDAYS_SYSTEMD[spec.weekday]} *-*-* ${spec.time.text}:00`;
  } else {
    onCalendar = "hourly";
  }

  const execStartCmd = isJsScriptPath(bin)
    ? `"${escapeSystemdArg(assertSafePerryBin(process.execPath))}" "${escapeSystemdArg(bin)}"`
    : `"${escapeSystemdArg(bin)}"`;

  const service = [
    "[Unit]",
    `Description=Perry Agent ${canonical} ritual`,
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${execStartCmd} run-ritual ${canonical}`,
    "",
  ].join("\n");

  const timer = [
    "[Unit]",
    `Description=Perry Agent ${canonical} ritual timer`,
    "",
    "[Timer]",
    `OnCalendar=${onCalendar}`,
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");

  return { service, timer };
}

export function generateWindowsSchtasksArgs(
  ritual: RitualType,
  schedule: ScheduleConfig,
  perryBin: string
): string[] {
  const canonical = canonicalRitualType(ritual);
  const bin = assertSafePerryBin(perryBin);
  if (bin.includes('"')) {
    throw new Error("Invalid perryBin for Windows schtasks: double quotes are forbidden");
  }
  const spec = resolveRitualTime(canonical, schedule);

  const execPath = isJsScriptPath(bin) ? assertSafePerryBin(process.execPath) : null;
  if (execPath && execPath.includes('"')) {
    throw new Error("Invalid process.execPath for Windows schtasks: double quotes are forbidden");
  }
  const taskRun = execPath
    ? `"${execPath}" "${bin}" run-ritual ${canonical}`
    : `"${bin}" run-ritual ${canonical}`;

  const base = [
    "/Create",
    "/F",
    "/TN",
    `PerryAgent\\${canonical}`,
    "/TR",
    taskRun,
  ];

  if (spec.kind === "daily") {
    return [...base, "/SC", "DAILY", "/ST", spec.time.text];
  }
  if (spec.kind === "weekly") {
    return [...base, "/SC", "WEEKLY", "/D", WEEKDAYS_WIN[spec.weekday], "/ST", spec.time.text];
  }
  return [...base, "/SC", "HOURLY", "/MO", "1"];
}

const RITUAL_DISPLAY_NAMES: Record<CanonicalRitualType, string> = {
  morning: "Perry: Morning Focus",
  evening: "Perry: Evening Check-In",
  weekly: "Perry: Weekly Review",
  reminders: "Perry: Reminders",
};

const RITUAL_DESCRIPTIONS: Record<CanonicalRitualType, string> = {
  morning: "Daily morning Chief-of-Staff focus briefing with calm mobile-first priorities.",
  evening: "Daily evening partner check-in to close loops and prep tomorrow calmly.",
  weekly: "Weekly review of goals, habits, drift, and next week's focus.",
  reminders: "Hourly reminder check that stays silent when nothing is due.",
};

export function generateAntigravitySidecar(
  ritual: RitualType,
  schedule: ScheduleConfig,
  timezone: string,
  workspaceDir?: string
): Record<string, unknown> {
  const canonical = canonicalRitualType(ritual);
  const tz = assertValidTimezone(timezone);
  const spec = resolveRitualTime(canonical, schedule);

  let cronExpr: string;
  if (spec.kind === "daily") {
    cronExpr = `${spec.time.minute} ${spec.time.hour} * * *`;
  } else if (spec.kind === "weekly") {
    cronExpr = `${spec.time.minute} ${spec.time.hour} * * ${spec.weekday}`;
  } else {
    cronExpr = "0 * * * *";
  }

  const quietStart = parseTime(schedule.quiet_hours_start, "quiet_hours_start").text;
  const quietEnd = parseTime(schedule.quiet_hours_end, "quiet_hours_end").text;
  const grantSet = new Set<string>();
  for (const rawTool of buildHeadlessAllowlist(schedule.approved_background_connectors)) {
    const formatted = formatAntigravityAccessGrant(rawTool);
    if (formatted !== null) {
      grantSet.add(formatted);
    }
  }
  const accessGrants = [...grantSet];
  const quietRule = `Respect quiet hours (${quietStart}-${quietEnd} ${tz}) and do not send notifications during quiet hours.`;
  const silenceRule =
    canonical === "reminders"
      ? " Follow the silence rule: if there are zero due/overdue tasks and zero pending approvals, stay silent and do not notify."
      : "";
  const prompt = [
    `Run the Perry "${canonical}" ritual.`,
    `First check perry_schedule (list_runs) for local_date in ${tz} to avoid duplicate runs.`,
    `${quietRule}${silenceRule}`,
    "Call perry_session_briefing and deliver a warm, mobile-first Chief-of-Staff and partner note (1-4 live sentences plus optional 3-5 short bullets, zero plumbing jargon).",
    'Then call perry_schedule (record_run) with status: "completed" so missed_rituals does not falsely re-trigger in chat.',
  ].join(" ");

  const agentPermissions: {
    workspace_uris?: string[];
    access_grants: string[];
  } = {
    ...(workspaceDir && workspaceDir.trim().length > 0
      ? { workspace_uris: [pathToFileURL(path.resolve(workspaceDir)).href] }
      : {}),
    access_grants: accessGrants,
  };

  return {
    builtin: "schedule",
    display_name: RITUAL_DISPLAY_NAMES[canonical],
    description: RITUAL_DESCRIPTIONS[canonical],
    restart_policy: "always",
    args: [
      `CRON_TZ=${tz} ${cronExpr}`,
      "agentapi",
      "new-conversation",
      "--model=flash_lite",
      "--",
      prompt,
    ],
    agent_permissions: agentPermissions,
  };
}

function validateScheduleConfig(schedule: ScheduleConfig, effectiveTz: string): string {
  const tz = assertValidTimezone(effectiveTz);
  parseTime(schedule.morning_time, "morning_time");
  parseTime(schedule.evening_time, "evening_time");
  parseTime(schedule.weekly_time, "weekly_time");
  parseTime(schedule.quiet_hours_start, "quiet_hours_start");
  parseTime(schedule.quiet_hours_end, "quiet_hours_end");
  assertValidWeeklyDay(schedule.weekly_day);
  return tz;
}

export async function applyLocalSchedules(
  store: VaultStore,
  opts: {
    platform: NodeJS.Platform;
    dryRun?: boolean;
    configRoot?: string;
    perryBin?: string;
    workspaceDir?: string;
  }
): Promise<{ applied: string[] }> {
  const { platform } = opts;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error(`Unsupported scheduler platform: ${platform}`);
  }

  const perryBin = assertSafePerryBin(
    opts.perryBin ?? (await resolveDefaultPerryBin(platform))
  );
  if (!isAbsolutePerryBin(perryBin, platform)) {
    throw new Error(
      `Invalid perryBin for ${platform}: expected an absolute path`
    );
  }
  if (platform === "win32" && perryBin.includes('"')) {
    throw new Error("Invalid perryBin for Windows schtasks: double quotes are forbidden");
  }

  const [schedule, profileTz] = await Promise.all([
    readScheduleConfig(store),
    readProfileTimezone(store),
  ]);
  const timezone = validateScheduleConfig(
    schedule,
    profileTz?.trim() || schedule.timezone
  );

  const uniqueRituals: CanonicalRitualType[] = [];
  const seen = new Set<CanonicalRitualType>();
  for (const rawRitual of schedule.enabled_rituals) {
    const canonical = canonicalRitualType(rawRitual);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      uniqueRituals.push(canonical);
    }
  }

  const root = opts.configRoot ? path.resolve(opts.configRoot) : os.homedir();
  const artifacts: Array<{ targetPath: string; content: string }> = [];
  const schtasksArgsList: string[][] = [];

  for (const ritual of uniqueRituals) {
    if (platform === "darwin") {
      artifacts.push({
        targetPath: path.join(root, "Library", "LaunchAgents", `io.perry-agent.${ritual}.plist`),
        content: generateLaunchdPlist(ritual, schedule, perryBin),
      });
    } else if (platform === "linux") {
      const units = generateSystemdUnits(ritual, schedule, perryBin);
      const systemdDir = path.join(root, ".config", "systemd", "user");
      artifacts.push(
        {
          targetPath: path.join(systemdDir, `perry-agent-${ritual}.service`),
          content: units.service,
        },
        {
          targetPath: path.join(systemdDir, `perry-agent-${ritual}.timer`),
          content: units.timer,
        }
      );
    } else {
      const args = generateWindowsSchtasksArgs(ritual, schedule, perryBin);
      schtasksArgsList.push(args);
      artifacts.push({
        targetPath: path.join(root, ".perry-agent", "schedules", `perry-agent-${ritual}.schtasks.json`),
        content: `${JSON.stringify({ args }, null, 2)}\n`,
      });
    }

    // Generate disabled-by-default Antigravity sidecar templates.
    // Skip hourly reminders sidecar (OS schedulers handle silent hourly checks).
    // NEVER read, create, or modify Antigravity user_config.json.
    if (ritual !== "reminders") {
      const sidecar = generateAntigravitySidecar(
        ritual,
        schedule,
        timezone,
        opts.workspaceDir
      );
      artifacts.push({
        targetPath: path.join(root, ".gemini", "config", "sidecars", `perry-agent-${ritual}`, "sidecar.json"),
        content: `${JSON.stringify(sidecar, null, 2)}\n`,
      });
    }
  }

  const watchersSidecarPath = path.join(
    root,
    ".gemini",
    "config",
    "sidecars",
    "perry-agent-watchers",
    "sidecar.json"
  );
  assertInsideDir(root, watchersSidecarPath);

  const enabledWatchers = await new WatcherManager(
    store,
    new TrustManager(store)
  ).list({ enabled_only: true });
  if (enabledWatchers.length > 0) {
    const watchersSidecar = generateAntigravityWatchersSidecar(
      enabledWatchers,
      schedule,
      timezone,
      opts.workspaceDir,
      { perryBin }
    );
    artifacts.push({
      targetPath: watchersSidecarPath,
      content: `${JSON.stringify(watchersSidecar, null, 2)}\n`,
    });
  }

  for (const artifact of artifacts) {
    assertInsideDir(root, artifact.targetPath);
  }

  const applied = artifacts.map((artifact) => artifact.targetPath);
  if (opts.dryRun) {
    return { applied };
  }

  for (const artifact of artifacts) {
    await writeFileAtomic(artifact.targetPath, artifact.content);
  }

  if (enabledWatchers.length === 0) {
    await unlink(watchersSidecarPath).catch((err) => {
      if (!isEnoentErr(err)) throw err;
    });
    await rmdir(path.dirname(watchersSidecarPath)).catch((err) => {
      const code = (err as { code?: unknown }).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") throw err;
    });
  }

  // Only register with the live OS scheduler when writing to the real home dir.
  if (!opts.configRoot && platform === process.platform) {
    if (platform === "darwin") {
      for (const ritual of uniqueRituals) {
        const plistPath = path.join(
          root,
          "Library",
          "LaunchAgents",
          `io.perry-agent.${ritual}.plist`
        );
        await execFileAsync("launchctl", ["unload", plistPath]).catch(() => {});
        await execFileAsync("launchctl", ["load", "-w", plistPath]);
      }
    } else if (platform === "linux") {
      await execFileAsync("systemctl", ["--user", "daemon-reload"]);
      for (const ritual of uniqueRituals) {
        await execFileAsync("systemctl", [
          "--user",
          "enable",
          "--now",
          `perry-agent-${ritual}.timer`,
        ]);
      }
    } else {
      for (const args of schtasksArgsList) {
        await execFileAsync("schtasks", args);
      }
    }
  }

  return { applied };
}

function isEnoentErr(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

const LAUNCHD_PLIST_RE = /^io\.perry-agent\.[A-Za-z0-9_-]+\.plist$/;
const SYSTEMD_UNIT_RE = /^perry-agent-[A-Za-z0-9_-]+\.(service|timer)$/;
const SCHTASKS_SPEC_RE = /^perry-agent-([A-Za-z0-9_-]+)\.schtasks\.json$/;

export async function removeLocalSchedules(opts: {
  platform: NodeJS.Platform;
  homeDir?: string;
  dryRun?: boolean;
}): Promise<{ removed: string[] }> {
  const { platform } = opts;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    return { removed: [] };
  }

  const root = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const isRealHome = path.resolve(root) === path.resolve(os.homedir());
  const runOsCommands = !opts.dryRun && platform === process.platform && isRealHome;
  const removed: string[] = [];

  const targetDir =
    platform === "darwin"
      ? path.join(root, "Library", "LaunchAgents")
      : platform === "linux"
        ? path.join(root, ".config", "systemd", "user")
        : path.join(root, ".perry-agent", "schedules");

  let entries;
  try {
    entries = await readdir(targetDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoentErr(err)) return { removed };
    throw err;
  }

  const matchedNames = entries
    .map((entry) => entry.name)
    .filter((name) =>
      platform === "darwin"
        ? LAUNCHD_PLIST_RE.test(name)
        : platform === "linux"
          ? SYSTEMD_UNIT_RE.test(name)
          : SCHTASKS_SPEC_RE.test(name)
    )
    .sort();

  for (const name of matchedNames) {
    const filePath = path.join(targetDir, name);
    assertInsideDir(targetDir, filePath);
    let st;
    try {
      st = await lstat(filePath);
    } catch (err) {
      if (isEnoentErr(err)) continue;
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;

    if (runOsCommands) {
      if (platform === "darwin") {
        await execFileAsync("launchctl", ["unload", filePath]).catch(() => {});
      } else if (platform === "linux" && name.endsWith(".timer")) {
        await execFileAsync("systemctl", ["--user", "disable", "--now", name]).catch(
          () => {}
        );
      } else if (platform === "win32") {
        const match = SCHTASKS_SPEC_RE.exec(name);
        if (match) {
          await execFileAsync("schtasks", [
            "/Delete",
            "/F",
            "/TN",
            `PerryAgent\\${match[1]}`,
          ]).catch(() => {});
        }
      }
    }

    if (!opts.dryRun) {
      await unlink(filePath).catch((err) => {
        if (!isEnoentErr(err)) throw err;
      });
    }
    removed.push(filePath);
  }

  if (runOsCommands && platform === "linux" && removed.length > 0) {
    await execFileAsync("systemctl", ["--user", "daemon-reload"]).catch(() => {});
  }

  return { removed };
}
