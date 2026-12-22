---
name: perry-briefing
description: Deliver compact mobile-first session briefings, missed-ritual catch-ups, ritual schedule management, and local OS notifications.
---

# Perry Briefing

Use this skill when opening a session inside `my-perry` (or approved personal workspaces), when the user asks "what's on my plate?", or when adjusting morning/evening/weekly rituals.

## Session Opening Flow
1. Call `perry_session_briefing` once (zero arguments).
2. Read what comes back: `assistant_name`, `onboarding_state`, `urgent_tasks`, `comms_snapshot`, `latest_handoff`, `missed_rituals`, and `pending_approvals`. (Note: `perry_onboarding` `status` returns `state`, while `perry_session_briefing` returns `onboarding_state`.)
3. If `onboarding_state` is not `"completed"`, switch to `perry-onboarding` instead of lecturing.
4. If the user started with a concrete urgent request, answer it first and add at most 1 reminder line for anything critical.

## Mobile-First Briefing Format
- Keep the entire briefing to **5–7 short bullets max** — no wide Markdown tables, no walls of text.
- Group clearly with short 1–3 line items:
  - Top focus today (up to 3 items; if `comms_snapshot` is `null`, it is missing or stale — call `perry_comms_snapshot` `get` to inspect snapshot age/freshness metadata).
  - 1–2 stalled follow-ups or overdue deadlines.
  - Missed ritual catch-up (e.g., laptop was off for morning plan — surface it cleanly here).
  - 1 brief goal/habit nudge or pending approval count if relevant.
  - 1–2 concrete next-step offers ("Draft a reply to Anna?").

## Rituals & Schedule (No Telegram / No 24/7 Daemon)
- Manage ritual settings via `perry_schedule`:
  - `get` — inspect current timezone, `morning_time`, `evening_time`, `weekly_day`, `weekly_time`, `quiet_hours_start`, `quiet_hours_end`, `max_notifications_per_hour`, `enabled_rituals`, `approved_background_connectors`, `sidecar_enabled`.
  - `update` — save changes requested by the user (use `enabled_rituals` with values from `morning`, `evening`, `weekly`, `deadline`, `reminders`).
  - `list_runs` — verify whether a ritual already ran for `local_date` (filter by `ritual_type`, `local_date`, `limit`).
  - `record_run` — record idempotent run state (`ritual_type`, `local_date`, `status`: `started`, `completed`, `skipped`, `failed`) when executing a ritual interactively.
- On desktop, remind the user to run `perry schedule apply` after schedule edits so local OS schedulers and Antigravity sidecar templates update (`perry sync` only syncs the encrypted `vault/` via git — after mobile edits, run `perry sync` first, then `perry schedule apply`).
- Keep `sidecar_enabled` explicit; remind them honestly that scheduled pushes require an active host (PC/home machine) in v1.

## Notifications & Handoff
- Use `perry_notify` (`title`, `body`) only for crisp desktop alerts when warranted — it enforces quiet hours and hourly rate limits. Keep quiet when nothing is urgent.
- When updating the cached day view from fresh email/calendar data, save it via `perry_comms_snapshot` (`save`).
- Before closing a planning session, store next steps via `perry_handoff` (`save`).
