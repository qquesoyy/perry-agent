# my-perry — Workspace Template

**English** | [Русский](#русский)

Private personal workspace template for [`perry-agent`](https://github.com/qquesoyy/perry-agent) — works out of the box with **Antigravity**, **Claude Code**, and **OpenAI Codex** (Mobile, Web, Cloud, and Desktop).

## Quick Start (Cloud / Phone)

1. Click **Use this template → Create a new repository**, name it `my-perry`, and set visibility to **Private**.
2. Generate your 256-bit `perry_v1_...` key using the offline Web Crypto generator: [qquesoyy.github.io/perry-agent](https://qquesoyy.github.io/perry-agent/) (100% client-side, zero network requests).
3. Save that key in your password manager (iCloud Keychain, 1Password, or Bitwarden) — **it is your only recovery key**.
4. Add `PERRY_VAULT_KEY` as an environment secret in your cloud AI project settings (Antigravity, Claude Code, or Codex). **Never** paste the key into chat.
5. Open a chat inside `my-perry` and say hello. On the first run Perry automatically initializes `vault/manifest.json` + `vault/keycheck.enc` and starts adaptive onboarding (*"Tell me briefly about yourself"*).

## What's Included

- `.perry/bin/perry.mjs` — zero-dependency offline CLI/MCP bundle (Node.js `>= 22` built-ins only, 16 MCP tools including single-call enriched `perry_session_briefing` and `perry_watchers`, plus best-effort `autoCommit` with `PERRY_AUTO_COMMIT=0` opt-out and working `run-ritual --engine claude|codex`).
- `AGENTS.md` / `CLAUDE.md` — living Chief-of-Staff + partner persona, smart activation, and hidden-plumbing rules (`< 4,000` bytes).
- `.agents/skills/`, `.claude/skills/`, `.codex/skills/` — 9 modular Perry skills (including `perry-watchers`).
- `.agents/plugins/perry-workspace/` — Antigravity workspace MCP plugin (`plugin.json` + `mcp_config.json`, zero secrets). Desktop users who also have the global `perry-agent` plugin may disable `perry-workspace` if a duplicate MCP server appears.
- `.mcp.json` — stdio MCP config for platforms that auto-load it.
- `.github/workflows/perry-automerge.yml` — auto-merges cloud sync PRs only when every change is a newly added `vault/**/*.enc` file (including `watcher` and `watcher_state` events) or initial bootstrap `vault/manifest.json` / `vault/keycheck.enc`.
- `.github/workflows/perry-update.yml` — manual `workflow_dispatch` update workflow (**Update Perry**) that opens/updates a human-reviewed `perry/update` PR (never auto-merged; passes `--skip-workflows` without `PERRY_UPDATE_TOKEN`, with a 1-tap `compare/...` link fallback on HTTP `403`).

## Updating `my-perry`

- **Phone / Web (1-tap):**
  - Open **Actions → Update Perry → Run workflow**, then review and merge the `perry/update` PR (`perry-automerge.yml` never auto-merges updates).
  - Default `GITHUB_TOKEN` uses `--skip-workflows`; add optional `PERRY_UPDATE_TOKEN` to update `.github/workflows/*`.
  - On HTTP `403`, the summary prints a 1-tap `compare/...` link to open the PR manually.
- **Terminal / Cloud Chat:** `node .perry/bin/perry.mjs self-update` (alias: `update`; flags: `--source`, `--ref`, `--dry-run`, `--skip-workflows`, `--json`; zero `PERRY_VAULT_KEY` needed) — or ask *"Perry, update yourself"*.
- **Existing `my-perry` one-time migration:** updates engine, fenced rules, `perry-*` skills, adds `watcher|watcher_state` to `perry-automerge.yml`, and installs `perry-update.yml` in one command:
  - `T=$(mktemp -d) && git clone --depth 1 https://github.com/qquesoyy/perry-agent-workspace-template.git "$T" && node "$T/.perry/bin/perry.mjs" self-update --source "$T" --workspace /path/to/my-perry && rm -rf "$T"`
  - or `node /path/to/perry-agent/template/.perry/bin/perry.mjs self-update --workspace /path/to/my-perry`

## Universal Watchers

- **Modes & safety:** `notify_only` by default; scoped `auto_act` requires explicit 4-line consent (`confirmed_auto_act: true` in interactive MCP chat) or local CLI `perry watchers set-mode <id> auto_act --interactive --data '{"auto_action":{...}}'`. `payments` is permanently banned; always specify a narrow non-empty `allowed_tools` list (no wildcards/`perry_*`/payment tools). Empty `[]` is rejected; omit `allowed_tools` only if you intentionally want a broad grant covering any non-`payments`, non-`perry_` tool in that `category`.
- **Zero-LLM gate, Silence-on-Git & quiet hours:** run `perry watchers gate --json` before waking an LLM (no 15-minute cloud LLM polling — typically 1–2 daily cloud touches). Repeated `ok_silent` checks update only the local non-git check-clock cache and write zero `.enc` files; normal alerts defer to `deferred_alerts` / `deferred_watcher_alerts` until morning, while `auto_act` executes immediately at night (report deferred if `notify_on_action: true`) and `urgency: "urgent"` bypasses quiet hours in `due().deferred_ready` and `flushDeferredWatcherAlerts`.
- **Isolated sweeps, rituals & native triggers:** run background sweeps with `perry mcp --watcher-mode` and rituals with `perry run-ritual <ritual> --engine claude|codex` (note: `--engine codex` runs `codex exec --sandbox read-only` using pre-configured Codex MCP rather than an ephemeral `--mcp-config`). Works with Antigravity (`perry-agent-watchers/sidecar.json`, disabled by default), Claude (Cloud Routines hybrid + Mobile Push), and Codex (event-triggered Gmail/GitHub + single scheduled sweep + Gmail email-notification speed tip) — no Google Apps Script or 24/7 daemon.
- **Existing `my-perry` repos:** run the one-time `self-update` migration command above to add `watcher|watcher_state` to `EVENT_RE` in `.github/workflows/perry-automerge.yml` and install `.github/workflows/perry-update.yml`.

## Recommended Hardening

Enable GitHub Branch Protection (or a Repository Ruleset) + `CODEOWNERS` requiring human review for:

- `.github/**`
- `.perry/**`
- `AGENTS.md`
- `CLAUDE.md`
- `.agents/**`
- `.claude/**`
- `.codex/**`

Full documentation: [github.com/qquesoyy/perry-agent](https://github.com/qquesoyy/perry-agent)

---

## Русский

Шаблон приватного личного пространства для [`perry-agent`](https://github.com/qquesoyy/perry-agent) — работает из коробки с **Antigravity**, **Claude Code** и **OpenAI Codex** (Mobile, Web, Cloud и Desktop).

### Быстрый старт (облако / телефон)

1. Нажмите **Use this template → Create a new repository**, назовите репозиторий `my-perry` и выберите видимость **Private**.
2. Сгенерируйте 256-битный ключ `perry_v1_...` в оффлайн Web Crypto генераторе: [qquesoyy.github.io/perry-agent](https://qquesoyy.github.io/perry-agent/) (100% на стороне браузера, без сетевых запросов).
3. Сохраните ключ в менеджер паролей (iCloud Keychain, 1Password или Bitwarden) — **это ваш единственный ключ восстановления**.
4. Добавьте `PERRY_VAULT_KEY` как секрет окружения в настройках облачного проекта (Antigravity, Claude Code или Codex). **Никогда** не вставляйте ключ в чат.
5. Откройте чат внутри `my-perry` и поздоровайтесь. При первом запуске Perry автоматически создаст `vault/manifest.json` + `vault/keycheck.enc` и начнёт адаптивный онбординг (*«Кратко расскажи о себе»*).

### Что внутри

- `.perry/bin/perry.mjs` — автономный zero-dep бандл CLI/MCP (только встроенные модули Node.js `>= 22`, 16 MCP-инструментов включая расширенный single-call `perry_session_briefing` и `perry_watchers`, best-effort `autoCommit` с отключением через `PERRY_AUTO_COMMIT=0` и рабочий `run-ritual --engine claude|codex`).
- `AGENTS.md` / `CLAUDE.md` — живая персона Chief of Staff + партнёр, умная активация и скрытие внутренней кухни (`< 4 000` байт).
- `.agents/skills/`, `.claude/skills/`, `.codex/skills/` — 9 модульных скиллов Perry (включая `perry-watchers`).
- `.agents/plugins/perry-workspace/` — плагин MCP для рабочей папки Antigravity (`plugin.json` + `mcp_config.json`, без секретов). На десктопе, если уже включён глобальный плагин `perry-agent`, `perry-workspace` можно отключить при появлении дубля MCP.
- `.mcp.json` — конфиг stdio MCP для площадок, которые подхватывают его автоматически.
- `.github/workflows/perry-automerge.yml` — автомерж облачных PR только при добавлении новых файлов `vault/**/*.enc` (включая `watcher` и `watcher_state`) или первичного bootstrap `vault/manifest.json` / `vault/keycheck.enc`.
- `.github/workflows/perry-update.yml` — ручной workflow обновления (`workflow_dispatch`, **Update Perry**): открывает/обновляет PR `perry/update` для ручного ревью (никогда не авто-мержится; без `PERRY_UPDATE_TOKEN` использует `--skip-workflows`, при HTTP `403` пишет 1-тап ссылку `compare/...` в summary).

### Обновление `my-perry`

- **Телефон / Web (1 тап):**
  - Откройте **Actions → Update Perry → Run workflow**, затем проверьте и влейте PR `perry/update` (`perry-automerge.yml` никогда не авто-мержит обновления).
  - Со стандартным `GITHUB_TOKEN` используется `--skip-workflows`; добавьте опциональный `PERRY_UPDATE_TOKEN`, чтобы обновлять `.github/workflows/*`.
  - При HTTP `403` в summary появится 1-тап ссылка `compare/...`.
- **Терминал / облачный чат:** `node .perry/bin/perry.mjs self-update` (алиас: `update`; флаги: `--source`, `--ref`, `--dry-run`, `--skip-workflows`, `--json`; `PERRY_VAULT_KEY` не нужен) — или напишите *«Перри, обнови себя»*.
- **Разовая миграция существующего `my-perry`:** одной командой обновит движок, маркерные правила, скиллы `perry-*`, добавит `watcher|watcher_state` в `perry-automerge.yml` и установит `perry-update.yml`:
  - `T=$(mktemp -d) && git clone --depth 1 https://github.com/qquesoyy/perry-agent-workspace-template.git "$T" && node "$T/.perry/bin/perry.mjs" self-update --source "$T" --workspace /path/to/my-perry && rm -rf "$T"`
  - или `node /path/to/perry-agent/template/.perry/bin/perry.mjs self-update --workspace /path/to/my-perry`

### Универсальные вотчеры

- **Режимы и защита:** по умолчанию `notify_only`; ограниченный `auto_act` требует явного согласия по 4-строчной карточке (`confirmed_auto_act: true` в интерактивном MCP-чате) или локально в CLI `perry watchers set-mode <id> auto_act --interactive --data '{"auto_action":{...}}'`. Категория `payments` навсегда запрещена; всегда указывайте узкий непустой список `allowed_tools` (без `*`/`?`, `perry_*` и платёжных инструментов). Пустой массив `[]` отклоняется; опускайте `allowed_tools`, только если осознанно нужен широкий грант на любой инструмент в этой `category`, кроме `payments` и `perry_*`.
- **Zero-LLM gate, Silence-on-Git и тихие часы:** запускайте `perry watchers gate --json` перед пробуждением LLM (без 15-минутного облачного опроса LLM — обычно 1–2 касания облака в день). Повторные `ok_silent` обновляют только локальный кэш времени проверок вне git и не пишут `.enc`-файлы; обычные оповещения откладываются в `deferred_alerts` / `deferred_watcher_alerts` до утра, `auto_act` выполняется сразу даже ночью (отчёт откладывается при `notify_on_action: true`), а `urgency: "urgent"` обходит тихие часы в `due().deferred_ready` и `flushDeferredWatcherAlerts`.
- **Изолированные проверки, ритуалы и триггеры:** запускайте фоновые sweep через `perry mcp --watcher-mode`, а ритуалы через `perry run-ritual <ritual> --engine claude|codex` (примечание: `--engine codex` вызывает `codex exec --sandbox read-only` с уже настроенным MCP в Codex без временного `--mcp-config`). Нативно работает в Antigravity (`perry-agent-watchers/sidecar.json`, выключен по умолчанию), Claude (гибрид Cloud Routines + Mobile Push) и Codex (event-триггеры Gmail/GitHub + один плановый sweep + совет с email-уведомлениями на Gmail) — без Google Apps Script и 24/7-демона.
- **Существующие `my-perry`:** выполните разовую команду `self-update` выше, чтобы добавить `watcher|watcher_state` в `EVENT_RE` в `.github/workflows/perry-automerge.yml` и установить `.github/workflows/perry-update.yml`.

### Рекомендуемая защита

Включите GitHub Branch Protection (или Repository Ruleset) + `CODEOWNERS` с обязательным ручным ревью для:

- `.github/**`
- `.perry/**`
- `AGENTS.md`
- `CLAUDE.md`
- `.agents/**`
- `.claude/**`
- `.codex/**`

Полная документация: [github.com/qquesoyy/perry-agent](https://github.com/qquesoyy/perry-agent)
