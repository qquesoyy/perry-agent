# my-perry — Workspace Template

**English** | [Русский](#русский)

Private personal workspace template for [`perry-agent`](https://github.com/soicybeetz1/perry-agent) — works out of the box with **Antigravity**, **Claude Code**, and **OpenAI Codex** (Mobile, Web, Cloud, and Desktop).

## Quick Start (Cloud / Phone)

1. Click **Use this template → Create a new repository**, name it `my-perry`, and set visibility to **Private**.
2. Generate your 256-bit `perry_v1_...` key using the offline Web Crypto generator: [soicybeetz1.github.io/perry-agent](https://soicybeetz1.github.io/perry-agent/) (100% client-side, zero network requests).
3. Save that key in your password manager (iCloud Keychain, 1Password, or Bitwarden) — **it is your only recovery key**.
4. Add `PERRY_VAULT_KEY` as an environment secret in your cloud AI project settings (Antigravity, Claude Code, or Codex). **Never** paste the key into chat.
5. Open a chat inside `my-perry` and say hello. On the first run Perry automatically initializes `vault/manifest.json` + `vault/keycheck.enc` and starts adaptive onboarding (*"Tell me briefly about yourself"*).

## What's Included

- `.perry/bin/perry.mjs` — zero-dependency offline CLI/MCP bundle (Node.js `>= 22` built-ins only).
- `AGENTS.md` / `CLAUDE.md` — smart activation & mobile-first core rules (`< 4,000` bytes).
- `.agents/skills/`, `.claude/skills/`, `.codex/skills/` — 8 modular Perry skills.
- `.mcp.json` — stdio MCP config for platforms that auto-load it.
- `.github/workflows/perry-automerge.yml` — auto-merges cloud sync PRs only when every change is a newly added `vault/**/*.enc` file (or initial bootstrap `vault/manifest.json` / `vault/keycheck.enc`).

## Recommended Hardening

Enable GitHub Branch Protection (or a Repository Ruleset) + `CODEOWNERS` requiring human review for:

- `.github/**`
- `.perry/**`
- `AGENTS.md`
- `CLAUDE.md`
- `.agents/**`
- `.claude/**`
- `.codex/**`

Full documentation: [github.com/soicybeetz1/perry-agent](https://github.com/soicybeetz1/perry-agent)

---

## Русский

Шаблон приватного личного пространства для [`perry-agent`](https://github.com/soicybeetz1/perry-agent) — работает из коробки с **Antigravity**, **Claude Code** и **OpenAI Codex** (Mobile, Web, Cloud и Desktop).

### Быстрый старт (облако / телефон)

1. Нажмите **Use this template → Create a new repository**, назовите репозиторий `my-perry` и выберите видимость **Private**.
2. Сгенерируйте 256-битный ключ `perry_v1_...` в оффлайн Web Crypto генераторе: [soicybeetz1.github.io/perry-agent](https://soicybeetz1.github.io/perry-agent/) (100% на стороне браузера, без сетевых запросов).
3. Сохраните ключ в менеджер паролей (iCloud Keychain, 1Password или Bitwarden) — **это ваш единственный ключ восстановления**.
4. Добавьте `PERRY_VAULT_KEY` как секрет окружения в настройках облачного проекта (Antigravity, Claude Code или Codex). **Никогда** не вставляйте ключ в чат.
5. Откройте чат внутри `my-perry` и поздоровайтесь. При первом запуске Perry автоматически создаст `vault/manifest.json` + `vault/keycheck.enc` и начнёт адаптивный онбординг (*«Кратко расскажи о себе»*).

### Что внутри

- `.perry/bin/perry.mjs` — автономный zero-dep бандл CLI/MCP (только встроенные модули Node.js `>= 22`).
- `AGENTS.md` / `CLAUDE.md` — правила умной активации и mobile-first формата (`< 4 000` байт).
- `.agents/skills/`, `.claude/skills/`, `.codex/skills/` — 8 модульных скиллов Perry.
- `.mcp.json` — конфиг stdio MCP для площадок, которые подхватывают его автоматически.
- `.github/workflows/perry-automerge.yml` — автомерж облачных PR только при добавлении новых файлов `vault/**/*.enc` (или первичного bootstrap `vault/manifest.json` / `vault/keycheck.enc`).

### Рекомендуемая защита

Включите GitHub Branch Protection (или Repository Ruleset) + `CODEOWNERS` с обязательным ручным ревью для:

- `.github/**`
- `.perry/**`
- `AGENTS.md`
- `CLAUDE.md`
- `.agents/**`
- `.claude/**`
- `.codex/**`

Полная документация: [github.com/soicybeetz1/perry-agent](https://github.com/soicybeetz1/perry-agent)
