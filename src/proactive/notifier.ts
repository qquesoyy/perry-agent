import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getLocalDateAndTime } from "../core/briefing.js";
import type { ScheduleConfig } from "../types.js";

const execFileAsync = promisify(execFile);

const HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 500;

const POWERSHELL_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "$title = [System.Security.SecurityElement]::Escape($env:PERRY_NOTIFY_TITLE)",
  "$body = [System.Security.SecurityElement]::Escape($env:PERRY_NOTIFY_BODY)",
  "$template = '<toast><visual><binding template=\"ToastGeneric\"><text>' + $title + '</text><text>' + $body + '</text></binding></visual></toast>'",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml($template)",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Perry Agent').Show($toast)",
].join("; ");

export type NotificationResult = {
  sent: boolean;
  reason?: "quiet_hours" | "rate_limited";
};

function parseHhMmToMinutes(value: string, label: string): number {
  if (typeof value !== "string" || !HH_MM_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: "${String(value)}" (expected HH:MM)`);
  }
  const [hourStr, minStr] = value.split(":");
  return Number(hourStr) * 60 + Number(minStr);
}

function sanitizeTitle(title: string): string {
  const cleaned = title
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length <= MAX_TITLE_LENGTH
    ? cleaned
    : `${cleaned.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

function sanitizeBody(body: string): string {
  const cleaned = body
    .replace(/\r\n|\r/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, "")
    .trim();
  return cleaned.length <= MAX_BODY_LENGTH
    ? cleaned
    : `${cleaned.slice(0, MAX_BODY_LENGTH - 1).trimEnd()}…`;
}

const NOTIFY_TIMEOUT_MS = 10_000;

async function defaultOsTransport(title: string, body: string): Promise<void> {
  switch (process.platform) {
    case "darwin":
      await execFileAsync(
        "osascript",
        [
          "-e",
          "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
          "--",
          title,
          body,
        ],
        { timeout: NOTIFY_TIMEOUT_MS }
      );
      return;
    case "linux":
      await execFileAsync("notify-send", ["--", title, body], {
        timeout: NOTIFY_TIMEOUT_MS,
      });
      return;
    case "win32":
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_TOAST_SCRIPT],
        {
          timeout: NOTIFY_TIMEOUT_MS,
          env: {
            ...process.env,
            PERRY_NOTIFY_TITLE: title,
            PERRY_NOTIFY_BODY: body,
          },
        }
      );
      return;
    default:
      throw new Error(`Unsupported notification platform: ${process.platform}`);
  }
}

export function isWithinQuietHours(
  now: Date,
  quietStart: string,
  quietEnd: string,
  timezone?: string
): boolean {
  const startMin = parseHhMmToMinutes(quietStart, "quiet_hours_start");
  const endMin = parseHhMmToMinutes(quietEnd, "quiet_hours_end");
  if (startMin === endMin) {
    return false;
  }
  const { localTime } = getLocalDateAndTime(now, timezone);
  const currentMin = parseHhMmToMinutes(localTime, "localTime");
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

export async function sendOsNotification(
  title: string,
  body: string,
  opts?: {
    schedule?: ScheduleConfig;
    now?: Date;
    transport?: (title: string, body: string) => Promise<void>;
    recentSentTimestampsMs?: number[];
  }
): Promise<NotificationResult> {
  const now = opts?.now ?? new Date();
  const schedule = opts?.schedule;

  if (schedule) {
    if (
      isWithinQuietHours(
        now,
        schedule.quiet_hours_start,
        schedule.quiet_hours_end,
        schedule.timezone
      )
    ) {
      return { sent: false, reason: "quiet_hours" };
    }

    const maxPerHour = schedule.max_notifications_per_hour;
    if (!Number.isFinite(maxPerHour) || maxPerHour <= 0) {
      return { sent: false, reason: "rate_limited" };
    }

    if (opts?.recentSentTimestampsMs && opts.recentSentTimestampsMs.length > 0) {
      const nowMs = now.getTime();
      let countInLastHour = 0;
      for (const ts of opts.recentSentTimestampsMs) {
        if (Number.isFinite(ts) && ts <= nowMs && nowMs - ts < ONE_HOUR_MS) {
          countInLastHour += 1;
        }
      }
      if (countInLastHour >= maxPerHour) {
        return { sent: false, reason: "rate_limited" };
      }
    }
  }

  const safeTitle = sanitizeTitle(title);
  const safeBody = sanitizeBody(body);
  const transport = opts?.transport ?? defaultOsTransport;
  await transport(safeTitle, safeBody);
  return { sent: true };
}
