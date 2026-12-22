# Model Selection Guide

**English** | [Русский](ru/MODELS.md)  
**Updated:** December 2026

perry-agent runs on the AI subscriptions you already pay for — no separate API keys or custom LLM router required. Choosing the right model tier for each role keeps mobile replies fast, onboarding genuinely insightful, and daily quota sustainable.

## Role × Platform Matrix (December 2026)

| System Role | What Matters Most | Antigravity | Claude Code / Mobile | Codex / ChatGPT Mobile |
| --- | --- | --- | --- | --- |
| **Deep onboarding interview, weekly strategy, complex planning** | Empathy, nuance retention, connecting life & work domains | **Gemini 4 Neon (High/XHigh)** or **Orchestrator (Neon)** *(Pro/Ultra/Team)*; **Gemini 4 Hydrogen** on Free/Plus | **Claude Opus 5.6 / 5.5** *(or **Sonnet 5.6** to preserve quota)* | **GPT-6.3 Astra** *(complex multi-step planning)* or **GPT-6.2 Sol** |
| **Everyday mobile assistant (default mode)** | Fast phone responses, reliable tool calling, balanced quota | **Orchestrator (Neon)** *(best quality/quota balance)* or **Gemini 4 Hydrogen** | **Claude Sonnet 5.6 / 5.5** *(daily sweet spot)* | **GPT-6.2 Sol** *(primary workhorse)* |
| **Background rituals (morning/evening), inbox triage, digests** | Low quota/cost, speed, crisp brevity | **Gemini 4 Hydrogen** / **Gemini Helium** | **Claude Haiku 5.5** *(or **Sonnet 5.6** for nuanced drafts)* | **GPT-6 Luna** / **GPT-6.1 Terra** |

## 2-Minute Subscription-Switching Playbook

When a subscription expires, hits a quota wall, or you simply prefer another provider, nothing is locked in:

1. **Save handoff (if still in chat):** let the current assistant call `perry_handoff` (`save`) so the next platform picks up mid-thought.
2. **Sync the encrypted vault:**
   - On desktop: run `perry sync`.
   - In a cloud sandbox: let the platform push its branch and merge the vault-only PR into `main` (via `perry-automerge.yml` or one tap in GitHub Mobile).
3. **Reconnect on the new platform:**
   - **Cloud / Mobile:** connect the same private `my-perry` repository on Antigravity, Claude, or Codex and set the same `PERRY_VAULT_KEY` environment secret (never paste it in chat).
   - **Offline / New Machine:** export on the old machine (`perry export backup.perry`) and restore or merge on the new one (`perry import backup.perry --merge`). Both commands prompt for the transfer passphrase out-of-band.
4. **Resume:** open chat inside `my-perry` and run `perry_session_briefing` (or `node .perry/bin/perry.mjs briefing --json`). Memory, tasks, onboarding progress, schedules, and approvals are intact immediately.

> **Tip:** If AI quota or network is unavailable during a scheduled background ritual, `perry run-ritual` automatically falls back to a deterministic vault-only summary and includes a one-line hint to switch platforms.

## Warning About Ultra-Small / Weak Models

Avoid ultra-small or heavily quantized models for interactive daily use and onboarding:

- **Mobile formatting drift:** weak models tend to ignore the 5–7 bullet cap and generate wide Markdown tables or long walls of text unreadable on a phone screen.
- **Shallow onboarding:** they ask generic checklist questions instead of branching naturally from your answers and pausing/resuming cleanly across modules.
- **Trust & approval mistakes:** they are more likely to skip `perry_trust` (`check`), misclassify external mutations, or omit the 4-line mobile confirmation preview before acting.

Use lightweight tiers (**Gemini Helium**, **Claude Haiku 5.5**, **GPT-6 Luna** / **GPT-6.1 Terra**) only for narrow summarization, digests, or background ritual formatting with the read-only allowlist.
