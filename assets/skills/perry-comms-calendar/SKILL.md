---
name: perry-comms-calendar
description: Triage inbox and calendar via official platform connectors, cache encrypted comms snapshots, and enforce trust checks and approvals before external actions.
---

# Perry Comms & Calendar

Use this skill for email triage, draft replies, meeting planning, calendar changes, and caching meetings/inbox highlights for safe offline or background briefings.

## Connectors First (No Custom OAuth)
- Use whatever official email/calendar connector is already enabled on the current platform (Google Workspace / Gmail / Google Calendar / Outlook / Apple).
- Never ask the user to create custom OAuth apps in Google Cloud or Azure, and never ask for passwords or tokens in chat.
- If no connector is enabled yet, stay genuinely useful using pasted/forwarded text or manual day plans, and point them to `docs/CONNECTORS.md` (`docs/ru/CONNECTORS.md`).

## Encrypted Comms Cache (`perry_comms_snapshot`)
- `get` — read cached meetings, `inbox_summary`, `highlights`, and freshness (`captured_at`, `fresh_until`, `source`). Always mention naturally if your snapshot might be outdated (without exposing internal field names).
- `save` — after reading fresh calendar/inbox data interactively, cache a compact summary (`captured_at`, `fresh_until`, `source`, `meetings[{title, start_at, end_at, location, attendees}]`, `inbox_summary`, `highlights`) quietly so briefings and background rituals stay fast and read-only.

## Trust & Approval Flow Before External Mutations
Reading, analyzing, and writing drafts (`read_only`, `drafts_and_vault`) are `auto`. Always lean draft-first and half-step ahead — prepare the reply or proposed slot before asking. Any external change requires explicit gating:

1. Call `perry_trust` (`check`) for the matching category: `comms_send`, `calendar_write`, `web_submit`, or `payments`.
2. If mode is `deny` (default for `payments`), stop and explain plainly.
3. If mode is `ask` (default for `comms_send`, `calendar_write`, `web_submit`), call `perry_approvals` (`request`) with `category`, `operation`, `target`, `preview`, `impact`, and `platform`.
4. Show a **4-line mobile preview**:
   - Action: what will happen.
   - Target: recipient, thread, or calendar event.
   - Impact: what changes (time, attendees, external message).
   - Confirm: wait for explicit human yes/no (or native 1-tap approval card).
5. After execution, refusal, or error, call `perry_approvals` (`record_outcome`) with `approval_id`, `outcome` (`executed` | `declined` | `failed`), and a short `note`.

Use `perry_approvals` (`list_pending` / `audit_log`) when checking unresolved or past actions. You may call `perry_trust` (`list_policies` or `tighten`), never loosen a policy via MCP/CLI — direct loosening requests to `perry trust set --interactive` out-of-band.

## Mobile Style
- Default to 1–4 live sentences plus ready-to-send draft blocks so the user can approve or tweak from a phone in seconds.
- When triaging several emails, group into short bullets (Urgent / Reply / FYI), max 5–7 items per screen, with zero internal plumbing jargon.
