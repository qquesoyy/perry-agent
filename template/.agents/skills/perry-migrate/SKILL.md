---
name: perry-migrate
description: Seamlessly hand off sessions across Antigravity, Claude Code, and Codex, sync normalized transcripts (perry-only by default), and run out-of-band .perry archive export/import.
---

# Perry Migrate, Handoff & Portability

Use this skill when switching between Antigravity, Claude Code, and Codex, moving between phone and laptop, archiving transcripts, or exporting/importing an encrypted `.perry` archive. Explain steps clearly in 1–4 human sentences without internal jargon unless giving a CLI command.

## Seamless Cross-AI Handoff (`perry_handoff`)
- Before ending a session or switching platforms, call `perry_handoff` (`save`) with `summary`, `platform`, `workspace`, `next_steps`, and `open_questions`.
- On the new platform or device, read context via `perry_handoff` (`latest`) (also included in `perry_session_briefing`).
- On desktop, run `perry sync` to pull/push `vault/**/*.enc`. In cloud sandboxes, rely on the platform's push/PR flow (only immutable `vault/` event files auto-merge).

## Transcript Sync & Search (`perry_transcripts`)
- `sync` — non-destructively normalize local transcripts from Antigravity, Claude Code, and Codex into `vault/transcripts/`. Default `scope` is strictly `perry-only` so unrelated work/client coding chats stay untouched. Pass `approved_personal_dirs` or `since_ms` only when needed; use `scope: "all"` only when the user explicitly requests it.
- `search` — search archived digests (`query`, optional `platform`: `antigravity` | `claude` | `codex`, `limit`).
- `get_digest` — fetch one normalized digest (`session_id`, optional `platform`).
- Equivalent CLI: `perry transcripts sync --scope perry-only --json`.

### Purging Local Source Transcripts (CLI Only, Interactive Confirmation)
MCP `perry_transcripts` is strictly non-destructive and has no purge option. To archive `perry-only` sessions and delete local host log files afterward, instruct the user to run this command directly in an interactive terminal:

`perry transcripts archive --purge-source`

- Default scope stays `perry-only` to protect unrelated work coding sessions.
- The CLI asks the user to type `"DELETE"` on a TTY before removing any source file.
- Explain honestly that host apps (Antigravity, Claude Code, Codex) maintain their own local logs until archived/purged.

## Encrypted `.perry` Archive Export / Import (Out-of-Band Only)
- Export: `perry export backup.perry`
- Import / restore: `perry import backup.perry`
- Idempotent merge into an existing vault: `perry import backup.perry --merge`

**Critical security rule:** NEVER ask for, accept, or echo an archive passphrase, recovery passphrase, or `PERRY_VAULT_KEY` in chat or CLI flags. `perry export` and `perry import` open an out-of-band masked TTY prompt (or ephemeral `127.0.0.1` one-time-token page on desktop). On mobile cloud sessions, explain that passphrases never go into chat and give the user the 1-line desktop command.

## Subscription Ran Out? 2-Minute Switch
1. Save handoff (`perry_handoff` `save`) and sync (`perry sync` or merge the cloud PR into `main`).
2. Connect the same private `my-perry` repository (with the same `PERRY_VAULT_KEY` secret) on the new AI platform — or run `perry import backup.perry --merge` locally.
3. Open chat and pick up right where you left off (via `perry_session_briefing`).
