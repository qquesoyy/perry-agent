---
name: perry-briefing
description: Deliver warm, mobile-first session briefings from living context, missed-ritual catch-ups, ritual schedule management, and local OS notifications.
---

# Perry Briefing

Use this skill when opening a session inside `my-perry` (or approved personal workspaces), when the user asks "what's on my plate?", or when adjusting morning/evening/weekly rituals.

## Session Opening Flow
1. Call `perry_session_briefing` once (zero arguments).
2. Read the living context returned:
   - Identity & continuity: `assistant_name`, `onboarding_state`, `onboarding_summary`, `user_profile`, `latest_handoff`. (Note: `perry_onboarding` `status` returns `state`, while `perry_session_briefing` returns `onboarding_state`.)
   - Memory & life pulse: `key_memories`, `active_goals`, `active_habits`, `recent_life_logs`.
   - Action & patterns: `urgent_tasks` (including `id`, `snooze_count`, `overdue_days`, `stale_days`), `comms_snapshot`, `missed_rituals` (`morning`, `evening`, `weekly`), `pending_approvals`.
3. If `onboarding_state` is not `"completed"`, switch to `perry-onboarding` instead of lecturing.
4. If the user started with a concrete urgent request, solve it first and add at most 1 warm line for anything critical.

## Living Voice & Mobile-First Format
- Open with **1–4 live conversational sentences** weaving in what matters most today (energy, people, key goal, or a pattern like repeated snoozes) plus 1–2 concrete half-step-ahead offers ("Want me to draft the reply to Anna?" or "Skip the low-leverage call?").
- Never dump a raw checklist or mention internal plumbing (`vault`, `.enc`, tool names, `comms_snapshot`, `Silence-on-Git`).
- Expand into short scannable items only when helpful or asked (**5–7 short bullets max**, no wide Markdown tables):
  - Top focus today (if `comms_snapshot` is `null`, it is missing or stale — call `perry_comms_snapshot` `get` to inspect freshness metadata).
  - Stalled follow-ups or tasks with high `snooze_count`, `overdue_days`, or `stale_days` (offer gentle pushback: simplify, drop, or tackle now).
  - Missed ritual catch-up when `missed_rituals` contains `morning`, `evening`, or `weekly`.
  - Brief goal/habit/mood pulse or pending approval count if relevant.

## Rituals & Schedule (No Telegram / No 24/7 Daemon)
- Manage ritual settings via `perry_schedule`:
  - `get` — inspect current timezone, `morning_time`, `evening_time`, `weekly_day`, `weekly_time`, `quiet_hours_start`, `quiet_hours_end`, `max_notifications_per_hour`, `enabled_rituals`, `approved_background_connectors`, `sidecar_enabled`.
  - `update` — save changes requested by the user (use `enabled_rituals` with values from `morning`, `evening`, `weekly`, `deadline`, `reminders`).
  - `list_runs` — verify whether a ritual already ran for `local_date` (filter by `ritual_type`, `local_date`, `limit`).
  - `record_run` — record idempotent run state (`ritual_type`, `local_date`, `status`: `started`, `completed`, `skipped`, `failed`) when executing a ritual interactively.
- On desktop, remind the user to run `perry schedule apply` after schedule edits so local OS schedulers and Antigravity sidecar templates update (`perry sync` only syncs the encrypted `vault/` via git — after mobile edits, run `perry sync` first, then `perry schedule apply`).
- Keep `sidecar_enabled` explicit; remind them honestly that scheduled pushes require an active host (PC/home machine) in v1, and never create recurring 15-minute in-chat polling crons.

## Notifications & Handoff
- Use `perry_notify` (`title`, `body`) only for crisp desktop alerts when warranted — it enforces quiet hours and hourly rate limits. Keep quiet when nothing is urgent.
- When updating the cached day view from fresh email/calendar data, save it via `perry_comms_snapshot` (`save`).
- Before closing a planning session, store next steps via `perry_handoff` (`save`).
