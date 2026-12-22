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

1. Open the [`perry-agent-workspace-template`](https://github.com/soicybeetz1/perry-agent-workspace-template) repository on GitHub and click **Use this template** to create your own **private** repository named `my-perry`.
2. Generate a random 256-bit vault key (`perry_v1_...`) using our offline single-file Web Crypto generator ([GitHub Pages](https://soicybeetz1.github.io/perry-agent/) · local [`assets/keygen/index.html`](assets/keygen/index.html) — zero network requests).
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

- **Inside `my-perry` (or explicitly approved personal folders):** Perry automatically runs `perry_session_briefing` and surfaces a crisp mobile-first summary (max 5–7 bullets), stalled follow-ups, missed morning rituals, and adaptive onboarding if incomplete.
- **Inside unrelated work or client code repos:** Perry stays completely silent and never mixes personal data (health, finance, family, goals) until you explicitly invoke `/perry` or address it by name.

## Two Proactive Contours (No Telegram, No 24/7 Polling Daemon in v1)

perry-agent intentionally ships **no Telegram bot** and **no 24/7 background polling daemon** in v1.

- **Contour 1 — In-chat proactivity (Mobile / Web / Desktop):** works anywhere, even when your laptop is off. On session open inside `my-perry`, Perry checks `ritual_run` history, surfaces any missed morning/evening ritual immediately, and highlights urgent tasks and fresh `comms_snapshot` data.
- **Contour 2 — Optional scheduled rituals (active PC / home host):**
  - **Antigravity:** creates native `sidecar.json` templates under `~/.gemini/config/sidecars/perry-agent-*/` (**disabled by default** until you enable them in Automations) for native mobile pushes in Antigravity Mobile.
  - **Claude Code & Codex:** generates native OS scheduler jobs (`launchd` on macOS, Task Scheduler artifacts on Windows, `systemd --user` timers on Linux) that run `perry run-ritual <morning|evening|weekly|reminders>` and deliver desktop OS notifications with quiet hours, rate limits, deduplication (`(ritual_type, local_date)`), a read-only allowlist, and a deterministic vault-only fallback if AI quota or network is unavailable.
  - Apply schedule changes synced from your phone on your desktop with `perry schedule apply`.

## Essential CLI Commands

Run `perry <cmd> --json` or `node .perry/bin/perry.mjs <cmd> --json` inside any sandbox without `node_modules`.

| Command | Purpose |
| --- | --- |
| `perry init [--platforms antigravity,claude,codex] [--init-vault]` | Wire non-destructive adapters, rules, skills, and (optionally) initialize `vault/` |
| `perry doctor [--json]` | Inspect vault manifest, key source/match, detected platforms, and local schedules |
| `perry sync [--no-pull] [--no-push]` | Commit encrypted `vault/` changes with opaque messages, rebase-pull, and push |
| `perry schedule apply [--dry-run]` | Apply synced schedule & quiet hours to OS schedulers / sidecar configs |
| `perry upgrade [--dry-run]` | Refresh vendored `.perry/bin/perry.mjs`, rules, and skills (preserves `vault/`) |
| `perry uninstall [--delete-vault]` | Remove only Perry adapters, MCP entries, skills, and fenced rule blocks (keeps `vault/` by default) |
| `perry vault compact [--min-revisions <n>]` | Compact long revision histories (>= 20 revisions per record by default) |
| `perry export <out.perry>` / `perry import <in.perry> [--merge]` | Export or import an encrypted `PERRY1` archive via out-of-band passphrase prompt |
| `perry transcripts sync --scope perry-only` | Archive personal session transcripts without touching unrelated work repos |
| `perry transcripts archive --purge-source` | Archive `perry-only` sessions and interactively confirm deleting local host logs |

All 15 domain operations (`perry_session_briefing`, `perry_profile`, `perry_onboarding`, `perry_memory`, `perry_tasks`, `perry_life_tracker`, `perry_research`, `perry_files_index`, `perry_comms_snapshot`, `perry_trust`, `perry_approvals`, `perry_handoff`, `perry_transcripts`, `perry_notify`, `perry_schedule`) are exposed identically over stdio MCP (`perry mcp`) and CLI (`perry <cmd> --json`).

## Hardening GitHub Auto-Merge (`perry-automerge.yml`)

The template ships [`template/.github/workflows/perry-automerge.yml`](template/.github/workflows/perry-automerge.yml), which uses `pull_request` (never `pull_request_target`) and merges cloud sync PRs only when every changed entry is a newly added `blob` (`100644`) under `vault/events/**/*.enc`, `vault/transcripts/**/*.enc`, or initial bootstrap (`vault/manifest.json`, `vault/keycheck.enc`).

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
- [Offline Vault Key Generator](https://soicybeetz1.github.io/perry-agent/) ([local `assets/keygen/index.html`](assets/keygen/index.html))
- [Contributing](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [License (MIT)](LICENSE)
