# perry-agent

**English** | [Русский](README.ru.md)

Open-source, mobile-first, cloud-workspace-ready proactive personal assistant for **Antigravity**, **Claude Code**, and **OpenAI Codex**.

Your memory, onboarding progress, tasks, goals, research notes, trust policies, and normalized chat history live in one portable private workspace (`my-perry`) backed by an **immutable, zero-plaintext AES-256-GCM encrypted Git vault** — with zero runtime npm dependencies and zero native addons (`node-gyp`).

## Why perry-agent?

- **One brain across 3 platforms and all devices:** switch seamlessly between Antigravity (Mobile / Web / Desktop), Claude (Mobile Code / Web / CLI), and Codex (ChatGPT Mobile / Cloud / CLI) over the same encrypted `vault/`.
- **Mobile-first & cloud-ready:** daily chat briefings (Contour 1) work directly from your phone even when your laptop is closed.
- **Zero-plaintext Git vault:** every record is an immutable append-only `.enc` file under opaque IDs and timestamps, with opaque `perry: sync <ISO>` commit messages — concurrent phone and laptop branches merge with zero conflicts.
- **Zero runtime dependencies:** the vendored `.perry/bin/perry.mjs` bundle uses only Node.js `>= 22` built-ins and runs 100% offline inside restricted cloud sandboxes.
- **Honest trust & privacy:** safe reads/drafts run automatically; external mutations require explicit approval, and passphrases never enter LLM chat.

## Install in Minutes (Zero Gatekeeper / SmartScreen Friction)

All three paths avoid unsigned standalone executables, so you never hit macOS Gatekeeper or Windows SmartScreen warnings.

### Path 1 — Phone / Web / Cloud (1-Click GitHub Template)

Best if you primarily use Antigravity Mobile, Claude Mobile/Web, or Codex Cloud — no laptop required to start.

1. Open the [`perry-agent-workspace-template`](https://github.com/qquesoyy/perry-agent-workspace-template) repository on GitHub and click **Use this template** to create your own **private** repository named `my-perry`.
2. Generate a random 256-bit vault key (`perry_v1_...`) using our offline single-file Web Crypto generator ([GitHub Pages](https://qquesoyy.github.io/perry-agent/) · local [`assets/keygen/index.html`](assets/keygen/index.html) — zero network requests).
3. Save that key in your password manager (iCloud Keychain, 1Password, or Bitwarden — **it is also your only recovery key**).
4. Paste it as an environment secret named `PERRY_VAULT_KEY` in your cloud project settings on Antigravity, Claude, and/or Codex (never paste it into chat).
5. Open a chat inside `my-perry` on your phone. The first run initializes `vault/manifest.json` and `vault/keycheck.enc` and starts adaptive onboarding (*"Tell me briefly about yourself"*).

### Path 2 — 1-Phrase Chat Prompt (Desktop)

Paste this single message into **Antigravity**, **Claude Code**, or **Codex** on your laptop:

```text
Set up perry-agent for me: run `npx perry-agent init` in my personal workspace (or create `~/perry-agent`), never ask me to paste keys or passphrases into chat, guide me through saving my generated `PERRY_VAULT_KEY` securely via OS keychain or out-of-band terminal, verify with `perry doctor`, and start my onboarding interview.
```

The agent wires the non-destructive adapter for your detected platform(s) and leaves all existing MCP servers and custom rules untouched.

### Path 3 — 1-Line Local CLI Install

Requires **Node.js `>= 22.0.0`**.

```bash
# Quick start via npx
npx perry-agent init

# Or install via official package managers (when published to registries)
brew install perry-agent        # macOS (Homebrew)
winget install perry-agent      # Windows (WinGet)
```

For headless Linux, WSL, or containers without an OS keychain, start the RAM-only Unix-socket unlock agent (`0600`, never writes the key to disk):

```bash
perry unlock --ttl-hours 8
```

## Smart Activation (Personal vs. Work Repos)

[`assets/rules/PERRY_CORE.md`](assets/rules/PERRY_CORE.md) stays under 4,000 bytes and enforces strict context isolation:

- **Inside `my-perry` (or explicitly approved personal folders):** Perry automatically calls `perry_session_briefing` once and delivers a living **Chief-of-Staff + partner** experience — warm, sharp, human conversation that weaves together your profile, onboarding summary, key memories, active goals/habits, recent life logs, urgent task signals (`snooze_count`, `overdue_days`, `stale_days`), and `missed_rituals` (`morning`, `evening`, `weekly`), with internal plumbing (`vault`, `.enc`, tool names, `Silence-on-Git`) kept hidden.
- **Inside unrelated work or client code repos:** Perry stays completely silent and never mixes personal data (health, finance, family, goals) until you explicitly invoke `/perry` or address it by name.

## Two Proactive Contours (No Telegram, No 24/7 Polling Daemon in v1)

perry-agent intentionally ships **no Telegram bot** and **no 24/7 background polling daemon** in v1.

- **Contour 1 — In-chat proactivity (Mobile / Web / Desktop):** works anywhere, even when your laptop is off. On session open inside `my-perry`, a single `perry_session_briefing` call loads your living context, checks `ritual_run` history, surfaces missed `morning`/`evening`/`weekly` rituals immediately, and highlights urgent/snoozed tasks and fresh `comms_snapshot` data.
- **Contour 2 — Optional scheduled rituals (active PC / home host):**
  - **Antigravity:** creates native `sidecar.json` templates under `~/.gemini/config/sidecars/perry-agent-*/` (**disabled by default** until you enable them in Automations) for native mobile pushes in Antigravity Mobile. In addition, the template ships a collision-free workspace plugin under `.agents/plugins/perry-workspace/` (zero secrets) for cloud/mobile sessions; desktop users who also have the global `perry-agent` plugin installed may disable `perry-workspace` if a duplicate MCP server appears.
  - **Claude Code & Codex:** generates native OS scheduler jobs (`launchd` on macOS, Task Scheduler artifacts on Windows, `systemd --user` timers on Linux) that run `perry run-ritual <morning|evening|weekly|reminders> --engine claude|codex` and deliver desktop OS notifications with quiet hours, rate limits, deduplication (`(ritual_type, local_date)`), and a deterministic vault-only fallback if AI quota or network is unavailable. Note: `--engine claude` launches Claude with an ephemeral read-only `--mcp-config` and `--allowedTools`, while `--engine codex` runs `codex exec --sandbox read-only` using your pre-configured Codex MCP setup (no ephemeral MCP flag is passed).
  - Apply schedule changes synced from your phone on your desktop with `perry schedule apply`.
  - Production vault writes perform best-effort `autoCommit` with opaque `perry: sync <ISO>` messages (never failing an already-persisted `.enc` write on `index.lock` or read-only `.git`); set `PERRY_AUTO_COMMIT=0` to opt out.

## Universal Watchers (`perry_watchers` / `perry-watchers` skill)

Monitor any source (calendar, email, web, GitHub, tasks, or custom) across Antigravity, Claude, and Codex — **no Google Apps Script**, no Telegram bot, and no 24/7 polling server.

- **Zero-spam proactivity (`perry watchers gate`):** run `perry watchers gate --json` before waking an LLM. It checks due watchers and `deferred_ready` alerts locally (using a non-git check-clock cache for `ok_silent` checks) and exits without calling an LLM when nothing is due — **no 15-minute cloud LLM polling**, keeping normal usage to **1–2 daily cloud touches**.
- **Two modes:** `notify_only` (default) and scoped `auto_act`. Enabling or widening `auto_act` requires explicit consent via a 4-line consent card (`confirmed_auto_act: true` in interactive MCP chat) or local desktop CLI: `perry watchers set-mode <id> auto_act --interactive --data '{"auto_action":{...}}'`.
- **Hard bans:** `payments` is permanently forbidden in `auto_act`. Always specify a narrow non-empty `allowed_tools` list (exact tool names only; no wildcards `*`/`?`, no `perry_*`, no payment tools). Passing an empty array `[]` is rejected; omit `allowed_tools` only if you intentionally want a broad grant covering any non-`payments`, non-`perry_` tool in that `category`.
- **Silence-on-Git:** repeated `ok_silent` checks update only the local non-git check-clock cache — writing zero `.enc` files, zero git commits/PRs, and zero notifications.
- **Quiet hours & `deferred_alerts`:** normal alerts wait in `deferred_alerts` / `deferred_watcher_alerts` until morning. Approved `auto_act` runs immediately even at night and defers its report (when `notify_on_action` is `true`). `urgency: "urgent"` bypasses quiet hours in `due().deferred_ready` and `flushDeferredWatcherAlerts` (rate limits still apply).
- **Isolated `--watcher-mode`:** run scheduled sweeps via `perry mcp --watcher-mode`. It allows read-only tools plus `can_auto_act`, `record_check`, and `ack_deferred`, blocking watcher edits and memory/task/rule/trust mutations.
- **Native triggers by platform:**
  - **Antigravity:** `perry-agent-watchers/sidecar.json` (disabled by default until you review narrow `access_grants` in `mcp(...)` format and enable it).
  - **Claude:** Cloud Routines hybrid (GitHub/HTTP API event triggers + 1–2 daily `/schedule` sweeps gated by `perry watchers gate`) with Mobile Push enabled.
  - **Codex:** separate event-triggered automation (native Gmail/GitHub) + single scheduled sweep. Speed tip: enable built-in email notifications to Gmail on calendars/trackers so Codex's native Gmail trigger catches events in seconds.

## Essential CLI Commands

Run `perry <cmd> --json` or `node .perry/bin/perry.mjs <cmd> --json` inside any sandbox without `node_modules`.

| Command | Purpose |
| --- | --- |
| `perry init [--platforms antigravity,claude,codex] [--init-vault]` | Wire non-destructive adapters, rules, skills, and (optionally) initialize `vault/` |
| `perry doctor [--json]` | Inspect vault manifest, key source/match, detected platforms, and local schedules |
| `perry sync [--no-pull] [--no-push]` | Commit encrypted `vault/` changes with opaque messages, rebase-pull, and push |
| `perry schedule apply [--dry-run]` | Apply synced schedule & quiet hours to OS schedulers / sidecar configs |
| `perry watchers <subcommand>` | Manage watchers (`list`, `get`, `upsert`, `set-mode`, `pause`, `resume`, `delete`, `due`, `can-auto-act`, `record-check`, `ack-deferred`, `flush-deferred`, `render-setup`, `gate`) |
| `perry run-ritual <ritual> [--engine claude\|codex]` | Run a scheduled ritual with read-only safety, quiet hours, and deterministic vault fallback |
| `perry mcp [--read-only\|--watcher-mode]` | Start stdio MCP server (use `--watcher-mode` for isolated background sweeps) |
| `perry upgrade [--dry-run]` | Refresh vendored `.perry/bin/perry.mjs`, rules, and skills (preserves `vault/`) |
| `perry self-update [--source <url\|dir>] [--ref <ref>] [--dry-run] [--skip-workflows] [--json]` | Update workspace `.perry/`, fenced rules, `perry-*` skills, and optional workflows (alias: `update`; CLI-only, no `PERRY_VAULT_KEY`) |
| `perry uninstall [--delete-vault]` | Remove only Perry adapters, MCP entries, skills, and fenced rule blocks (keeps `vault/` by default) |
| `perry vault compact [--min-revisions <n>]` | Compact long revision histories (>= 20 revisions per record by default) |
| `perry export <out.perry>` / `perry import <in.perry> [--merge]` | Export or import an encrypted `PERRY1` archive via out-of-band passphrase prompt |
| `perry transcripts sync --scope perry-only` | Archive personal session transcripts without touching unrelated work repos |
| `perry transcripts archive --purge-source` | Archive `perry-only` sessions and interactively confirm deleting local host logs |

All 16 domain operations (`perry_session_briefing`, `perry_profile`, `perry_onboarding`, `perry_memory`, `perry_tasks`, `perry_life_tracker`, `perry_research`, `perry_files_index`, `perry_comms_snapshot`, `perry_trust`, `perry_approvals`, `perry_handoff`, `perry_transcripts`, `perry_notify`, `perry_schedule`, `perry_watchers`) are exposed identically over stdio MCP (`perry mcp`) and CLI (`perry <cmd> --json`), paired with 9 modular skills (including `perry-watchers`).

## Updating `my-perry`

Updates refresh only `.perry/`, fenced `AGENTS.md`/`CLAUDE.md` rules, `perry-*` skills, `.agents/plugins/perry-workspace/`, and optional managed workflows — `vault/`, custom notes, custom skills, and `.mcp.json` stay untouched, and **no `PERRY_VAULT_KEY` is needed**.

- **Phone / Web (1-tap):**
  - Open **Actions → Update Perry → Run workflow**, then review and merge the `perry/update` PR (`perry-automerge.yml` never auto-merges updates).
  - Default `GITHUB_TOKEN` skips workflows (`--skip-workflows`); add an optional `PERRY_UPDATE_TOKEN` repository secret to update `.github/workflows/*`.
  - On HTTP `403`, the workflow summary gives a 1-tap `compare/...` link to open the PR manually.
- **Terminal / Cloud Chat:** run `node .perry/bin/perry.mjs self-update` (alias: `update`; flags: `--source`, `--ref`, `--dry-run`, `--skip-workflows`, `--json`) — or ask *"Perry, update yourself"*.
- **Existing `my-perry` one-time migration:** update engine, fenced rules, `perry-*` skills, add `watcher|watcher_state` to `perry-automerge.yml`, and install `perry-update.yml` in one command:
  - `T=$(mktemp -d) && git clone --depth 1 https://github.com/qquesoyy/perry-agent-workspace-template.git "$T" && node "$T/.perry/bin/perry.mjs" self-update --source "$T" --workspace /path/to/my-perry && rm -rf "$T"`
  - or `node /path/to/perry-agent/template/.perry/bin/perry.mjs self-update --workspace /path/to/my-perry`

## Hardening GitHub Auto-Merge (`perry-automerge.yml`)

The template ships [`template/.github/workflows/perry-automerge.yml`](template/.github/workflows/perry-automerge.yml), which uses `pull_request` (never `pull_request_target`) and merges cloud sync PRs only when every changed entry is a newly added `blob` (`100644`) under `vault/events/**/*.enc` (including `watcher` and `watcher_state`), `vault/transcripts/**/*.enc`, or initial bootstrap (`vault/manifest.json`, `vault/keycheck.enc`).

**Existing `my-perry` repos:** run the one-time `perry self-update` migration command above to add `watcher|watcher_state` to `EVENT_RE` in `.github/workflows/perry-automerge.yml` and install `.github/workflows/perry-update.yml` automatically.

To create a hard barrier preventing a same-repo PR from modifying the workflow or agent instructions, **enable GitHub Branch Protection or a Repository Ruleset + `CODEOWNERS`** requiring human review for:

- `.github/**`
- `.perry/**`
- `AGENTS.md`
- `CLAUDE.md`
- `.agents/**`
- `.claude/**`
- `.codex/**`

See [`docs/PRIVACY.md`](docs/PRIVACY.md) for the full defense-in-depth trust model.

## Documentation

- [Model Selection Guide (Dec 2026)](docs/MODELS.md) · [RU](docs/ru/MODELS.md)
- [Email & Calendar Connectors Guide](docs/CONNECTORS.md) · [RU](docs/ru/CONNECTORS.md)
- [Privacy, Encryption & Threat Model](docs/PRIVACY.md) · [RU](docs/ru/PRIVACY.md)
- [Offline Vault Key Generator](https://qquesoyy.github.io/perry-agent/) ([local `assets/keygen/index.html`](assets/keygen/index.html))
- [Contributing](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [License (MIT)](LICENSE)
