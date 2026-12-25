# Email & Calendar Connectors Guide

**English** | [Русский](ru/CONNECTORS.md)

perry-agent works with your email, calendar, and cloud documents **without** asking you to create OAuth apps in Google Cloud, Azure, or Apple Developer portals — and **never** asks for passwords, app tokens, or API keys in chat.

Instead, Perry uses the **official connectors** built into Antigravity, Claude, and Codex.

## Step-by-Step Setup by Provider

### Google (Gmail, Google Calendar, Google Drive)

1. Open your AI platform's official connector / marketplace settings:
   - **Antigravity:** Settings / Marketplace → enable the official **Google Workspace** connector (Gmail, Calendar, Drive) and sign in with your Google account.
   - **Claude (Mobile / Web / Code):** Settings → Integrations / Connectors → turn on **Gmail**, **Google Calendar**, and **Google Drive** → complete the standard Google sign-in prompt.
   - **Codex / ChatGPT Mobile:** Settings → Connectors / Apps → connect **Gmail**, **Google Calendar**, and **Google Drive** → approve access on the standard Google consent screen.
2. Start with **read** access if your platform lets you scope permissions granularly.
3. Back in your `my-perry` chat, say: *"Refresh my comms snapshot for today."* Perry reads your upcoming meetings and urgent threads and saves a compact encrypted cache via `perry_comms_snapshot`.

### Apple (iCloud Mail, Calendar, Reminders / Notes)

1. Use Apple integrations available on your device or platform:
   - **macOS / iOS with built-in connectors:** enable the official Apple Calendar / Mail / Reminders connector or shortcut bridge provided by your platform settings.
   - **No direct cloud connector available yet?** On your phone, simply share or paste today's agenda or key email text into `my-perry` — Perry summarizes it, saves tasks/follow-ups, and caches it encrypted via `perry_comms_snapshot`.
2. Keep iCloud passwords and app-specific passwords strictly out of chat.

### Microsoft Outlook / Microsoft 365 (Mail, Calendar, OneDrive)

1. Open your AI platform's connector settings:
   - **Antigravity / Claude / Codex:** Settings → Connectors / Integrations → choose **Microsoft Outlook** / **Microsoft 365** and complete the standard Microsoft sign-in screen (no Azure App Registration needed).
2. If your company tenant blocks third-party AI connectors, do not work around IT policies — use the manual fallback below instead.
3. In `my-perry`, ask Perry to triage your inbox and save today's schedule into `perry_comms_snapshot`.

## Background Rituals & Read-Only Safety

- Scheduled background runs (`perry run-ritual <morning|evening|weekly|reminders> --engine claude|codex`) run with a **strict read-only allowlist**: safe `perry_*` tools plus only the specific read-only connector tools you explicitly approve in `approved_background_connectors` (never a wildcard `mcp(*)`). Note: `--engine claude` passes an ephemeral read-only `--mcp-config` and `--allowedTools`, whereas `--engine codex` runs `codex exec --sandbox read-only` using your pre-configured Codex MCP setup (no ephemeral `--mcp-config` flag is passed).
- If you do not approve any background connectors, morning and evening rituals safely read the encrypted `perry_comms_snapshot` (with its freshness timestamp).
- Sending emails/messages (`comms_send`) and editing or canceling events (`calendar_write`) default to **`ask`**: Perry prepares a draft, shows a 4-line mobile preview (action, target, impact, confirm), and waits for your explicit approval before executing.
- For cloud and mobile Antigravity sessions, the template ships `.agents/plugins/perry-workspace/` (zero secrets). Desktop users who also have the global `perry-agent` plugin installed may disable `perry-workspace` if a duplicate MCP server appears.

## Universal Watchers (No Google Apps Script)

Watch email, calendar, web, GitHub, tasks, or custom sources via `perry_watchers` (16th MCP tool) and the `perry-watchers` skill (9th skill) — no Google Apps Script, no Telegram bot, and no 24/7 server daemon.

- **Zero-LLM gate (`perry watchers gate`):** run `perry watchers gate --json` before waking an LLM. It checks due watchers and `deferred_ready` alerts locally (using a non-git check-clock cache for `ok_silent` checks) — **no 15-minute cloud LLM polling**, keeping routine usage to **1–2 daily cloud touches**.
- **Consent & modes:** defaults to `notify_only`. Enabling or widening scoped `auto_act` requires a 4-line consent card and `confirmed_auto_act: true` in interactive MCP chat, or local desktop CLI `perry watchers set-mode <id> auto_act --interactive --data '{"auto_action":{...}}'`.
- **Hard bans:** `payments` is permanently banned in `auto_act`; always specify a narrow non-empty `allowed_tools` list of exact tool names (no wildcards `*`/`?`, no `perry_*`, no payment tools). Empty `[]` is rejected; omit `allowed_tools` only if you intentionally want a broad grant covering any non-`payments`, non-`perry_` tool in that `category`.
- **Silence-on-Git:** repeated `ok_silent` checks update only the local non-git check-clock cache — writing zero `.enc` files, zero commits/PRs, and zero notifications.
- **Quiet hours & `deferred_alerts`:** normal alerts wait in `deferred_alerts` / `deferred_watcher_alerts` until morning. Approved `auto_act` executes immediately even during quiet hours and defers its report (when `notify_on_action` is `true`). `urgency: "urgent"` bypasses quiet hours in `due().deferred_ready` and `flushDeferredWatcherAlerts` (rate limits still apply).
- **Isolated `--watcher-mode`:** scheduled sweeps run through `perry mcp --watcher-mode` (read-only tools plus `can_auto_act`, `record_check`, `ack_deferred`).
- **Native triggers across platforms:**
  - **Antigravity:** `perry-agent-watchers/sidecar.json` (disabled by default until you review narrow `mcp(...)` `access_grants` and enable it; bare non-`mcp(...)` external tool names are omitted with an explicit warning).
  - **Claude:** Cloud Routines hybrid (GitHub/HTTP API event triggers + 1–2 daily `/schedule` sweeps gated by `perry watchers gate`) with Mobile Push.
  - **Codex:** event-triggered automation (native Gmail/GitHub) + single scheduled sweep. Speed tip: turn on built-in email notifications to Gmail on calendars/trackers so Codex's Gmail trigger catches updates in seconds.
- **Existing `my-perry` repos:** run `perry self-update` (or open a one-time manual PR) to add `watcher|watcher_state` to `EVENT_RE` in `.github/workflows/perry-automerge.yml`.

## Works Fully Without Connectors (Fallback Workflow)

You do not need any connector to get real value from Perry on day one:

1. **Paste or dictate text:** forward an email thread, screenshot summary, or quick voice note into `my-perry` (*"Here's what Ivan wrote — add a follow-up for Thursday and draft a reply"*).
2. **Manual daily plan:** tell Perry your meetings for the day in one sentence (*"Calls at 10:00 design review and 15:30 dentist"*); Perry stores them in encrypted `perry_comms_snapshot` so briefings and background rituals stay accurate.
3. **Drafts & checklists:** Perry writes ready-to-copy replies and organizes tasks/deadlines without needing write access to your inbox.

For encryption and privacy details on cached snapshots, see [`PRIVACY.md`](PRIVACY.md).
