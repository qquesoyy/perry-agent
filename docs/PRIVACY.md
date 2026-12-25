# Privacy, Encryption & Threat Model

**English** | [Русский](ru/PRIVACY.md)

perry-agent is built for zero plaintext at rest — on disk, inside your private GitHub repository (`my-perry`), in git commit messages, and inside portable `.perry` archives — while being completely honest about what encryption protects against and where platform boundaries sit.

## 1. Exact Cryptographic Specification

- **Master key (DEK):** `PERRY_VAULT_KEY` is a random 256-bit key formatted strictly as `perry_v1_<43-base64url>` (`^perry_v1_[A-Za-z0-9_-]{43}$`, generated with CSPRNG). Weak user-chosen passwords are rejected.
- **Per-record & per-chunk encryption:** **AES-256-GCM** using Node.js built-in `node:crypto` (zero native addons, zero runtime dependencies):
  - Envelope layout: `version (1 byte = 0x01) | random 96-bit IV (12 bytes) | GCM auth tag (16 bytes) | ciphertext`.
  - Immutable event path: `vault/events/<kind>/<uuid>/<timestamp_ms>-<rand8>.enc`.
  - Event AAD: `${id}|${kind}|${filename}|${SCHEMA_VER}` (`SCHEMA_VER = 1`) — binds every ciphertext to its record ID, kind, filename, and schema version so files cannot be swapped or relocated silently.
  - Immutable transcript path: `vault/transcripts/<platform>/<opaque-session-id>/<timestamp_ms>-<rand8>.enc`.
  - Transcript AAD: `${platform}/${sessionId}|transcript|${filename}|${SCHEMA_VER}`.
- **Key verification:** `vault/keycheck.enc` encrypts a fixed constant with AAD `perry-vault|keycheck|1`. Opening a vault with the wrong key fails immediately with an authenticated mismatch error rather than silently dropping data.
- **Optional local wrapped key helper (`vault/key.enc`):** `wrapKeyWithPassphrase` / `unwrapKeyWithPassphrase` in `src/vault/crypto.ts` wrap the 256-bit DEK with a separate passphrase using **`scrypt`** (`N=131072, r=8, p=1`, 32-byte random salt) + **AES-256-GCM**. This wrapper is currently implemented at the crypto-library level and is not yet wired into the CLI or `resolveMasterKey()`.
- **Opaque git history:** every vault commit uses the strict message format `perry: sync YYYY-MM-DDTHH:MM:SSZ` — zero user titles, names, or notes ever enter commit messages or filenames. Production vault writes perform best-effort `autoCommit` (set `PERRY_AUTO_COMMIT=0` to opt out); lock errors (`index.lock`) or read-only `.git` log a redacted warning and never fail an already-persisted `.enc` write. A secret-leak guard refuses to commit `.env`, `.env.*`, `*.key`, or any staged content matching `perry_v1_*`.
- **Local non-git check-clock cache:** silent watcher checks (`ok_silent`) update only a local check-clock file outside git (`watcher-checks-*.json` in the runtime directory, symlink-safe) so GitHub sees zero noise commits while `perry watchers gate` avoids unnecessary cloud LLM wakes.
- **Portable archive (`*.perry`):** starts with ASCII magic `PERRY1` (6 bytes) + version byte (`1`) + 4-byte `uint32BE` header length + JSON KDF header (`scrypt`, `N=131072, r=8, p=1`, 32-byte random salt) + **AES-256-GCM** envelope over the gzip-compressed vault bundle, with AAD `PERRY1|1|<headerJson>`. Importing re-encrypts everything under the target vault's key.

## 2. Key Management & No Secrets in Chat

- **Local key resolution order:** `PERRY_VAULT_KEY` environment variable → RAM-only Unix-socket unlock agent (`0600`, `perry unlock --ttl-hours <n>`) → OS Keychain (macOS Keychain, Windows DPAPI file `%LOCALAPPDATA%\perry-agent\key.dpapi` protected via `ProtectedData::Protect` with `DataProtectionScope::CurrentUser`, Linux Secret Service via `secret-tool`) → `PERRY_AGENT_KEY_CMD`.
- **No secrets in LLM context:** neither MCP tools nor CLI subcommands accept `PERRY_VAULT_KEY`, recovery passphrases, or `.perry` archive passphrases as arguments. Rare passphrase operations (`perry export`, `perry import`, `perry trust set --interactive`) run out-of-band via a masked TTY prompt or an ephemeral `127.0.0.1` one-time-token page (validated `Host`/`Origin`, 5-minute auto-close).
- **Offline key generator:** [`assets/keygen/index.html`](../assets/keygen/index.html) generates `perry_v1_...` purely in-browser via Web Crypto with zero network calls.

> **Irrecoverable key loss warning:** there is no backend, no escrow, and no password reset. If you simultaneously lose access to `PERRY_VAULT_KEY` / your OS Keychain **and** your password manager backup (without an encrypted `.perry` archive backup), your vault data is permanently irrecoverable.

## 3. Honest Cloud VM RAM Key Boundary

- In GitHub (`my-perry`), every personal record and transcript is ciphertext. GitHub sees only opaque IDs, timestamps, and encrypted blobs.
- **During an active cloud session** (Antigravity Cloud, Claude Web/Mobile, Codex Cloud), the provider's temporary VM holds `PERRY_VAULT_KEY` in RAM so the engine can decrypt your context and encrypt new writes.
- If your threat model requires keeping the key strictly off cloud VMs, run perry-agent in **local PC + Mobile Remote Control** mode so decryption stays solely on your hardware.

## 4. Defense-in-Depth Trust Model

Default v1 trust policies:

- `read_only` — `auto`
- `drafts_and_vault` — `auto`
- `file_organize`, `comms_send`, `calendar_write`, `file_delete`, `web_submit` — `ask`
- `payments` — `deny`

Agent-callable MCP/CLI `perry_trust` allows `check`, `list_policies`, and **`tighten`** (`auto -> ask -> deny`) **only** — it rejects loosening (`ask/deny -> auto`). Loosening requires out-of-band confirmation (`perry trust set --interactive`).

**Honest boundary:** because an agent running inside the same cloud VM or OS user account technically shares the execution environment with the vault engine, refusing `loosen` inside MCP/CLI is a **defense-in-depth barrier** against model mistakes and basic prompt injection — **not** cryptographic isolation against a compromised shell. The hard enforcement barriers are:

1. **Native platform approval cards** before external connector mutations on Antigravity, Claude, and Codex.
2. **Deterministic desktop guard hooks** (`PreToolUse`/`PostToolUse` in Claude Code, `hooks.json` in Antigravity with `toolCall` envelope support and `{}` `PostToolUse` protojson output) that check `perry_trust` and append outcomes to the immutable approval audit log.
3. **GitHub Branch Protection / Ruleset + `CODEOWNERS`** paired with path-restricted [`template/.github/workflows/perry-automerge.yml`](../template/.github/workflows/perry-automerge.yml). The workflow runs on `pull_request` (never `pull_request_target`), rejects cross-repo/fork PRs, checks exact file counts and non-truncated git trees, and permits only newly added `blob` (`100644`) files under `vault/events/**/*.enc` (including `watcher` and `watcher_state`), `vault/transcripts/**/*.enc`, or initial bootstrap (`vault/manifest.json`, `vault/keycheck.enc`). It explicitly rejects `.agents/plugins/perry-workspace/**`, while `perry self-update` strictly validates the zero-secret plugin manifest and launcher script before writing any file. Enable Branch Protection / Ruleset + `CODEOWNERS` requiring manual human review for:
   - `.github/**`
   - `.perry/**`
   - `AGENTS.md`
   - `CLAUDE.md`
   - `.agents/**`
   - `.claude/**`
   - `.codex/**`

## 5. Host Native Transcript Logs & Purge Workflow

Host AI apps store their own local plaintext session logs independently of Perry:

- **Antigravity:** `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
- **Claude Code:** `~/.claude/projects/<encoded-project-path>/<session-id>.jsonl`
- **Codex:** `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`

Perry respects strict scoping:

- Default transcript sync (`perry transcripts sync`) uses **`--scope perry-only`**: it archives only sessions inside `my-perry`, explicitly approved personal directories, or sessions that explicitly invoked `/perry` / `perry_*` domain tools. Unrelated work and client coding sessions are never archived or deleted. (`--scope all` requires explicit opt-in.)
- MCP `perry_transcripts` is strictly non-destructive and has no purge option.
- To archive `perry-only` host logs into the encrypted vault and delete the local plaintext source files afterward, run this command directly in an interactive terminal:

```bash
perry transcripts archive --purge-source
```

The CLI refuses `--purge-source` in non-interactive sessions and requires typing `DELETE` on a TTY before removing any source transcript file.
