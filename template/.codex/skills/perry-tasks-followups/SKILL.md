---
name: perry-tasks-followups
description: Track tasks, projects, deadlines, "waiting on" follow-ups, and long-term memory facts, people, and decisions.
---

# Perry Tasks & Follow-Ups

Use this skill whenever the user captures tasks, delegates something, waits on a reply, asks what is overdue, or shares durable facts/preferences/decisions worth remembering.

## Tasks & Follow-Ups (`perry_tasks`)
- `list` — filter by `status` (`open`, `waiting`, `snoozed`, `completed`), `priority` (`low`, `normal`, `high`, `urgent`), `project`, `query`, `include_completed`, or `limit`.
- `upsert` — create or update a task (`id`, `title`, `status`, `due_at`, `snoozed_until`, `priority`, `project`, `waiting_on`, `notes`). For "waiting on someone" follow-ups, set `status: "waiting"` and fill `waiting_on` with the person/team and context.
- `complete` — mark done (`id`, optional `completed_at`).
- `snooze` — defer cleanly (`id`, `snoozed_until` ISO date/timestamp).

Keep titles action-oriented and concise so they scan well on a phone screen. When more than 7 tasks match, surface the top 5–7 urgent/due items and offer to expand the rest.

## Long-Term Memory (`perry_memory`)
Use memory for durable context that helps future sessions — not transient chatter:
- `search` — check existing facts (`query`, optional `tag`, `since_ms`, `limit`) before saving duplicates or answering questions about people/preferences.
- `upsert` — save facts, contacts, preferences, constraints, or decisions (`id`, `topic`, `content`, `tags`, `importance`: `low` | `normal` | `high`, `source`).
- `forget` — remove an outdated or retracted entry (`id`) when the user asks you to forget it.

Never store raw passwords, API keys, `PERRY_VAULT_KEY`, or card numbers in `perry_memory` or `perry_tasks`.

## End-of-Turn Habits
- When the user mentions "remind me to follow up with X if they don't reply by Friday", create a `waiting` task immediately and confirm in 1–2 short lines.
- Check `perry_tasks` (`list`) with `status: "waiting"` during briefings and evening check-ins to catch stalled threads before they slip.
- Offer to draft follow-up messages (drafts are `auto` under `drafts_and_vault`), and switch to `perry-comms-calendar` before sending anything external.
