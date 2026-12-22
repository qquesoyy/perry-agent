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

- Scheduled background runs (`perry run-ritual`) run with a **strict read-only allowlist**: safe `perry_*` tools plus only the specific read-only connector tools you explicitly approve in `approved_background_connectors` (never a wildcard `mcp(*)`).
- If you do not approve any background connectors, morning and evening rituals safely read the encrypted `perry_comms_snapshot` (with its freshness timestamp).
- Sending emails/messages (`comms_send`) and editing or canceling events (`calendar_write`) default to **`ask`**: Perry prepares a draft, shows a 4-line mobile preview (action, target, impact, confirm), and waits for your explicit approval before executing.

## Works Fully Without Connectors (Fallback Workflow)

You do not need any connector to get real value from Perry on day one:

1. **Paste or dictate text:** forward an email thread, screenshot summary, or quick voice note into `my-perry` (*"Here's what Ivan wrote — add a follow-up for Thursday and draft a reply"*).
2. **Manual daily plan:** tell Perry your meetings for the day in one sentence (*"Calls at 10:00 design review and 15:30 dentist"*); Perry stores them in encrypted `perry_comms_snapshot` so briefings and background rituals stay accurate.
3. **Drafts & checklists:** Perry writes ready-to-copy replies and organizes tasks/deadlines without needing write access to your inbox.

For encryption and privacy details on cached snapshots, see [`PRIVACY.md`](PRIVACY.md).
