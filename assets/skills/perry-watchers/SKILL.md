---
name: perry-watchers
description: Create, manage, and run universal encrypted watchers across Antigravity, Claude, and Codex with baseline seeding, Silence-on-Git, quiet-hours deferral, and gated auto_act execution.
---

# Perry Watchers

Use this skill when the user asks to monitor any source ("watch X and tell me when Y happens", "copy new matching events automatically"), manage existing watchers, or connect native platform automations. No Google Apps Script, custom OAuth apps, Telegram bot, or 24/7 server is required.

## Natural-Language Creation & Lifecycle (`perry_watchers`)
Turn the user's request into a single encrypted watcher (`calendar`, `email`, `web`, `github`, `tasks`, or `custom`) and manage its full lifecycle with `perry_watchers`:
- `upsert` — create or update a rule (optional `id`, `enabled`, `title`, `source_kind`, `condition`, `trigger_mode`: `auto` | `event` | `schedule`, `interval_minutes` `5..1440`, optional `active_hours`, `urgency`: `normal` | `urgent`, `action_mode`: `notify_only` | `auto_act`, `suggested_action`, `auto_action`, `confirmed_auto_act`, `seed_seen_keys`).
- `list` / `get` — inspect rules and current state (`enabled_only`, `source_kind`, `id`).
- `pause` / `resume` / `delete` — stop, restart, or soft-delete a watcher (downgrades and stops require no extra barrier).
- `set_mode` — switch between `notify_only` and `auto_act` (`id`, `action_mode`, optional `auto_action`, `confirmed_auto_act`).
- `due` — list watchers ready to check now (pass `platform` so `codex`/`claude` skip `auto` watchers already covered by native event triggers unless `include_event_covered: true`).
- `can_auto_act` — preflight gate before every autonomous action.
- `record_check` — save check outcomes, new hashes, deferred reports, and immutable audit entries (`executed_actions`).
- `ack_deferred` — acknowledge delivered deferred alerts (by `item_hashes` or all).
- `render_setup` — emit platform-specific automation recipes (`antigravity`, `claude`, or `codex`).

## Mandatory Baseline Seeding (`seed_seen_keys`)
- When creating a new watcher, fetch existing items first (when a connector is available) and pass their stable identifiers in `seed_seen_keys` so the first check does not flood the user with old history.
- Zero raw item keys in `seen_hashes`: the engine hashes each key with SHA-256 (`${source_kind}|${item_key}`) and stores only 64-char hex digests in `seen_hashes` (FIFO cap 500); `deferred_alerts` text lives inside the AES-256-GCM encrypted vault.

## Gated `auto_act` Consent & Hard Bans
Default every watcher to `notify_only`. Before enabling or widening `auto_act` (`condition`, `source_kind`, `category`, `instruction`, `target_scope`, `allowed_tools`, or raising `max_actions_per_hour`), show this **4-line permanent consent card** in interactive MCP chat and wait for explicit approval:
- Action: exact narrow operation to run automatically.
- Scope: exact target (calendar, folder, sender, repo) and what is excluded.
- Limit: max actions per hour (default `5`, range `1..20`).
- Stop: how to disable ("pause the watcher" or set global `perry_trust` category to `deny`).

Only after the user confirms, call `perry_watchers` (`upsert` or `set_mode`) with `confirmed_auto_act: true`.
- Non-interactive / CLI-only sessions cannot enable or widen `auto_act`; local desktop CLI requires `perry watchers set-mode <id> auto_act --interactive --data '{"auto_action":{...}}'` (`--data` with `auto_action` is required when enabling `auto_act` on a `notify_only` watcher without an existing `auto_action`) with hidden TTY `YES` confirmation via out-of-band prompt.
- **Permanent bans:** `payments` is forbidden in `auto_act` at every layer. `auto_action.allowed_tools` must list exact tool names only — wildcards (`*`, `?`), payment tools, and `perry_*` control tools are forbidden. Always specify a narrow non-empty `allowed_tools` list (otherwise a grant matches any non-`payments`, non-`perry_` tool in that `category`).
- On `upsert`, editing only metadata (`title`, `interval_minutes`, `active_hours`, `urgency`, `suggested_action`, `notify_on_action`) or lowering `max_actions_per_hour` keeps the existing consent; `set_mode` with `action_mode: "auto_act"` always requires `confirmed_auto_act: true`.

## Silence-on-Git & Quiet Hours (`deferred_alerts`)
- **Silence-on-Git:** on repeated `ok_silent` checks with no new hashes, deferred alerts, notifications, executed actions, or recovery from `error`, `record_check` writes zero vault files and triggers zero git commits/PRs. Never spam empty updates or "nothing new" messages.
- **Quiet hours:** for `notify_only`, non-urgent findings during quiet hours or over `max_notifications_per_hour` go into `deferred_alerts` with top-level `record_check` `status: "deferred_quiet" | "rate_limited"` (not a field on `deferred_alerts[]` elements). Setting `urgency: "urgent"` bypasses quiet hours in `due().deferred_ready` and `flushDeferredWatcherAlerts` (rate limits still apply); `perry_notify` has no `urgency` parameter and always respects quiet hours.
- **`auto_act` at night:** approved autonomous actions execute immediately even during quiet hours; if `notify_on_action` is `true`, the report goes into `deferred_alerts` until morning (unless `urgency: "urgent"`).
- **Chat delivery:** read `deferred_watcher_alerts` (from session briefings) or `deferred_ready` (from `due`), deliver in chat, then call `ack_deferred` only after delivery.
- **OS notification delivery:** run `perry run-ritual reminders` or `perry watchers flush-deferred --json`; both already call `ack_deferred` automatically after each delivered notification.

## Runtime Gate, Audit & Isolated `--watcher-mode`
- Before any `auto_act` external mutation, call `perry_watchers` (`can_auto_act`). It verifies enabled state, `auto_act` mode, non-`payments` category, global `perry_trust` kill-switch (`deny` blocks immediately), and hourly limit, then issues a single-use 120s local grant for the desktop `PreToolUse` guard hook (always keep `allowed_tools` narrow and non-empty; otherwise the grant matches any non-`payments`, non-`perry_` tool in that `category`).
- After executing (or failing), always call `record_check` with `executed_actions` (`status`, `target`, `preview`, optional `item_key`, `executed_at`, `note`) so the engine writes an immutable `approval` audit trail even if the watcher was paused concurrently.
- Run scheduled background sweeps through an isolated **`perry mcp --watcher-mode`** profile only — it exposes read-only tools plus `can_auto_act`, `record_check`, and `ack_deferred`, preventing prompt-injected content from mutating memory, tasks, rules, or trust policies.

## Platform Setup (`render_setup`)
Call `render_setup` for the user's platform once watchers exist (or for a single `watcher_id`):
- **Antigravity:** one unified cron sweep (min 15 min) via Cloud Automations or desktop `perry-agent-watchers/sidecar.json` (disabled by default; user reviews narrow non-wildcard `access_grants` in UI before enabling).
- **Claude:** hybrid Cloud Routines — GitHub/HTTP API event triggers where available, plus one shared `/schedule` sweep for other sources, with Mobile Push enabled.
- **Codex:** separate Event-Triggered Automation (native Gmail/GitHub triggers) and one single Scheduled Automation sweep for other sources. Speed tip: enable built-in email notifications to Gmail on any calendar/tracker service so Codex's native Gmail trigger catches new events within seconds without scripts.
