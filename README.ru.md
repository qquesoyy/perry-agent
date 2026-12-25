# perry-agent

[English](README.md) | **Русский**

Открытый (open-source), mobile-first и готовый к облачным рабочим пространствам проактивный личный ассистент для **Antigravity**, **Claude Code** и **OpenAI Codex**.

Память, прогресс интервью, задачи, цели, исследования, политики доверия и нормализованная история чатов хранятся в одном переносимом приватном пространстве (`my-perry`) с **иммутабельным шифрованным Git-сейфом AES-256-GCM без единого слова открытого текста** — без runtime-зависимостей npm и без нативных аддонов (`node-gyp`).

## Зачем нужен perry-agent

- **Единая память на 3 площадках и всех устройствах:** бесшовное переключение между Antigravity (Mobile / Web / Desktop), Claude (Mobile Code / Web / CLI) и Codex (ChatGPT Mobile / Cloud / CLI) поверх одного шифрованного `vault/`.
- **Mobile-first и облачный старт:** повседневные брифинги в чате (Контур 1) работают прямо с телефона, даже когда ноутбук выключен.
- **Git-сейф без открытого текста:** каждая запись хранится как иммутабельный append-only `.enc`-файл со случайным ID и обезличенным коммитом `perry: sync <ISO>` — параллельные ветки с телефона и ноутбука сливаются без конфликтов.
- **Ноль runtime-зависимостей:** вендоренный бандл `.perry/bin/perry.mjs` использует только встроенные модули Node.js `>= 22` и работает на 100% оффлайн в закрытых облачных песочницах.
- **Честная приватность и доверие:** чтение и черновики идут автоматически; внешние действия требуют явного подтверждения, а ключи и пароли никогда не попадают в чат с ИИ.

## Установка за пару минут (без Gatekeeper / SmartScreen)

Все три пути обходятся без неподписанных standalone-бинарников — никаких предупреждений macOS Gatekeeper или Windows SmartScreen.

### Путь 1 — Телефон / Web / Cloud (1 клик через GitHub Template)

Идеально, если вы в основном работаете с телефона в Antigravity Mobile, Claude Mobile/Web или Codex Cloud — ПК для старта не нужен.

1. Откройте шаблонный репозиторий [`perry-agent-workspace-template`](https://github.com/qquesoyy/perry-agent-workspace-template) на GitHub и нажмите **Use this template**, чтобы создать свой **приватный** репозиторий `my-perry`.
2. Сгенерируйте случайный 256-битный ключ сейфа (`perry_v1_...`) на оффлайн-странице Web Crypto генератора ([GitHub Pages](https://qquesoyy.github.io/perry-agent/) · локальный [`assets/keygen/index.html`](assets/keygen/index.html) — без сети и сервера).
3. Сохраните ключ в менеджер паролей (iCloud Keychain, 1Password или Bitwarden — **это одновременно ваш единственный ключ восстановления**).
4. Добавьте его как секрет окружения `PERRY_VAULT_KEY` в настройках облачного проекта Antigravity, Claude и/или Codex (**никогда** не вставляйте ключ в чат).
5. Откройте чат внутри `my-perry` с телефона. При первом запуске движок автоматически создаст `vault/manifest.json` и `vault/keycheck.enc` и начнёт знакомство (*«Кратко расскажи о себе»*).

### Путь 2 — Установка одной фразой в чате (десктоп)

Вставьте эту фразу в чат **Antigravity**, **Claude Code** или **Codex** на ноутбуке:

```text
Настрой мне perry-agent: запусти `npx perry-agent init` в моём личном пространстве (или создай `~/perry-agent`), не проси меня вставлять ключи или пароли в чат, помоги безопасно сохранить сгенерированный `PERRY_VAULT_KEY` через системный Keychain или терминал вне чата, проверь установку через `perry doctor` и начни интервью знакомства.
```

Агент неразрушающе подключит найденные площадки, не трогая ваши существующие MCP-серверы и пользовательские правила.

### Путь 3 — 1-строчная локальная установка

Требуется **Node.js `>= 22.0.0`**.

```bash
# Быстрый старт через npx
npx perry-agent init

# Или через официальные пакетные менеджеры (при публикации пакетов)
brew install perry-agent        # macOS (Homebrew)
winget install perry-agent      # Windows (WinGet)
```

На headless Linux, WSL или в контейнерах без OS Keychain используйте RAM-агент на Unix-сокете (`0600`, ключ не записывается на диск):

```bash
perry unlock --ttl-hours 8
```

## Умная активация (личное пространство vs рабочие репозитории)

Файл [`assets/rules/PERRY_CORE.md`](assets/rules/PERRY_CORE.md) занимает менее 4 КБ и строго разделяет личный и рабочий контекст:

- **Внутри `my-perry` (и явно одобренных личных папок):** Перри один раз вызывает `perry_session_briefing` и работает как живой **Chief of Staff и партнёр** — естественно связывает профиль, итоги онбординга, ключевые факты памяти, цели/привычки, свежие life-логи, сигналы по задачам (`snooze_count`, `overdue_days`, `stale_days`) и `missed_rituals` (`morning`, `evening`, `weekly`), пряча внутреннюю кухню (`vault`, `.enc`, имена инструментов, `Silence-on-Git`).
- **В сторонних рабочих и кодовых репозиториях:** Перри полностью молчит и не подмешивает личные данные (здоровье, финансы, семью, цели), пока вы явно не вызовете `/perry` или не обратитесь к нему по имени.

## Два контура проактивности (без Telegram и без 24/7-демонов в v1)

В v1 осознанно **нет Telegram-бота** и **нет фонового 24/7 polling-демона**.

- **Контур 1 — Проактивность внутри чата (Mobile / Web / Desktop):** работает везде, даже если ноутбук выключен. При открытии `my-perry` один вызов `perry_session_briefing` подтягивает живой контекст, проверяет журнал `ritual_run`, сразу подсвечивает пропущенные `morning`/`evening`/`weekly` ритуалы, срочные/отложенные задачи и свежий `comms_snapshot`.
- **Контур 2 — Опциональные ритуалы по расписанию (на включённом ПК / домашнем хосте):**
  - **Antigravity:** создаёт шаблоны `sidecar.json` в `~/.gemini/config/sidecars/perry-agent-*/` (**выключены по умолчанию** до включения в панели Automations) для нативных мобильных push-уведомлений в Antigravity Mobile. Кроме того, шаблон включает бесконфликтный плагин рабочей папки `.agents/plugins/perry-workspace/` (без секретов) для облачных и мобильных сессий; на десктопе, если уже стоит глобальный плагин `perry-agent`, `perry-workspace` можно отключить при появлении дубля MCP.
  - **Claude Code и Codex:** генерирует задания нативного планировщика ОС (`launchd` на macOS, артефакты Task Scheduler на Windows, таймеры `systemd --user` на Linux), запускающие `perry run-ritual <morning|evening|weekly|reminders> --engine claude|codex` с системными уведомлениями, тихими часами, лимитом частоты, дедупликацией `(ritual_type, local_date)` и детерминированным фолбэком из сейфа при отсутствии квоты или сети. Примечание: `--engine claude` передаёт временный read-only `--mcp-config` и `--allowedTools`, а `--engine codex` запускает `codex exec --sandbox read-only` с вашим уже настроенным MCP в Codex (временный MCP-конфиг не передаётся).
  - Чтобы применить изменения расписания, синхронизированные с телефона, выполните на ПК `perry schedule apply`.
  - Записи в сейф в продакшене выполняют best-effort `autoCommit` с обезличенным сообщением `perry: sync <ISO>` (при `index.lock` или read-only `.git` уже записанный `.enc` не откатывается); отключить можно через `PERRY_AUTO_COMMIT=0`.

## Универсальные вотчеры (`perry_watchers` / скилл `perry-watchers`)

Отслеживайте любые источники (календарь, почта, веб, GitHub, задачи и др.) в Antigravity, Claude и Codex — **без Google Apps Script**, без Telegram-бота и без 24/7-демона.

- **Ноль спама (`perry watchers gate`):** перед пробуждением LLM запускайте `perry watchers gate --json`. Команда локально проверяет due-вотчеры и `deferred_ready` оповещения (с локальным кэшем времени проверок вне git для `ok_silent`) и завершается без вызова LLM, если делать нечего — **никакого 15-минутного облачного опроса LLM**, обычно всего **1–2 касания облака в день**.
- **Два режима:** `notify_only` (по умолчанию) и ограниченный `auto_act`. Включение или расширение `auto_act` требует явного согласия по 4-строчной карточке (`confirmed_auto_act: true` в интерактивном MCP-чате) или локально в CLI: `perry watchers set-mode <id> auto_act --interactive --data '{"auto_action":{...}}'`.
- **Жёсткие запреты:** категория `payments` навсегда запрещена для `auto_act`. Всегда указывайте узкий непустой список `allowed_tools` (только точные имена инструментов; без `*`/`?`, без `perry_*`, без платёжных инструментов). Пустой массив `[]` отклоняется; опускайте `allowed_tools`, только если осознанно хотите широкий грант на любой инструмент в этой `category`, кроме `payments` и `perry_*`.
- **Silence-on-Git:** повторные проверки `ok_silent` обновляют только локальный кэш времени вне git — не создают новых `.enc`-файлов, коммитов/PR и уведомлений.
- **Тихие часы и `deferred_alerts`:** обычные оповещения откладываются в `deferred_alerts` / `deferred_watcher_alerts` до утра. Одобренный `auto_act` выполняется сразу даже ночью и откладывает отчёт (если `notify_on_action: true`). `urgency: "urgent"` обходит тихие часы в `due().deferred_ready` и `flushDeferredWatcherAlerts` (лимиты частоты сохраняются).
- **Изолированный `--watcher-mode`:** запускайте фоновые проверки через `perry mcp --watcher-mode`. Доступны только read-only операции плюс `can_auto_act`, `record_check` и `ack_deferred` — правка правил, памяти, задач и политик доверия заблокирована.
- **Нативные триггеры по площадкам:**
  - **Antigravity:** единый `perry-agent-watchers/sidecar.json` (выключен по умолчанию до проверки узких `access_grants` в формате `mcp(...)` и ручного включения).
  - **Claude:** гибрид Cloud Routines (event-триггеры GitHub/HTTP API + 1–2 дневных `/schedule` проверки через `perry watchers gate`) с включённым Mobile Push.
  - **Codex:** отдельно event-триггер (нативные Gmail/GitHub) и один плановый sweep. Совет для скорости: включите встроенные email-уведомления на Gmail в календаре или трекере — тогда нативный триггер Gmail в Codex поймает события за секунды.

## Основные команды CLI

Внутри любой песочницы без `node_modules` можно запускать `perry <cmd> --json` или `node .perry/bin/perry.mjs <cmd> --json`.

| Команда | Назначение |
| --- | --- |
| `perry init [--platforms antigravity,claude,codex] [--init-vault]` | Неразрушающее подключение адаптеров, правил, скиллов и (опционально) создание `vault/` |
| `perry doctor [--json]` | Проверка manifest, источника и совпадения ключа, найденных площадок и расписаний |
| `perry sync [--no-pull] [--no-push]` | Обезличенный коммит `vault/`, `pull --rebase` и `push` |
| `perry schedule apply [--dry-run]` | Применение синхронизированного расписания и тихих часов к планировщику ОС / sidecar |
| `perry watchers <subcommand>` | Управление вотчерами (`list`, `get`, `upsert`, `set-mode`, `pause`, `resume`, `delete`, `due`, `can-auto-act`, `record-check`, `ack-deferred`, `flush-deferred`, `render-setup`, `gate`) |
| `perry run-ritual <ritual> [--engine claude\|codex]` | Запуск планового ритуала с read-only защитой, тихими часами и фолбэком из сейфа |
| `perry mcp [--read-only\|--watcher-mode]` | Запуск stdio MCP-сервера (`--watcher-mode` для изолированных фоновых проверок) |
| `perry upgrade [--dry-run]` | Обновление вендоренного `.perry/bin/perry.mjs`, правил и скиллов (`vault/` не трогается) |
| `perry self-update [--source <url\|dir>] [--ref <ref>] [--dry-run] [--skip-workflows] [--json]` | Обновление `.perry/`, маркерных правил, скиллов `perry-*` и опциональных workflow (алиас: `update`; только CLI, без `PERRY_VAULT_KEY`) |
| `perry uninstall [--delete-vault]` | Удаление только адаптеров, MCP-записей, скиллов и маркерных блоков (`vault/` сохраняется по умолчанию) |
| `perry vault compact [--min-revisions <n>]` | Компактификация длинных историй ревизий (>= 20 ревизий на запись по умолчанию) |
| `perry export <out.perry>` / `perry import <in.perry> [--merge]` | Экспорт/импорт зашифрованного архива `PERRY1` через out-of-band запрос пароля |
| `perry transcripts sync --scope perry-only` | Архивация личных чатов без затрагивания рабочих репозиториев |
| `perry transcripts archive --purge-source` | Архивация `perry-only` сессий и очистка исходных логов хоста с явным подтверждением |

Все 16 доменных операций (`perry_session_briefing`, `perry_profile`, `perry_onboarding`, `perry_memory`, `perry_tasks`, `perry_life_tracker`, `perry_research`, `perry_files_index`, `perry_comms_snapshot`, `perry_trust`, `perry_approvals`, `perry_handoff`, `perry_transcripts`, `perry_notify`, `perry_schedule`, `perry_watchers`) доступны одинаково через stdio MCP (`perry mcp`) и CLI (`perry <cmd> --json`), в паре с 9 модульными скиллами (включая `perry-watchers`).

## Обновление `my-perry`

Обновление затрагивает только `.perry/`, маркерные блоки `AGENTS.md`/`CLAUDE.md`, скиллы `perry-*`, `.agents/plugins/perry-workspace/` и опциональные управляемые workflow — `vault/`, ваши заметки, свои скиллы и `.mcp.json` не трогаются, **`PERRY_VAULT_KEY` не нужен**.

- **Телефон / Web (1 тап):**
  - Откройте **Actions → Update Perry → Run workflow**, затем проверьте и вручную влейте Pull Request из ветки `perry/update` (`perry-automerge.yml` никогда не авто-мержит обновления).
  - Со стандартным `GITHUB_TOKEN` файлы workflow пропускаются (`--skip-workflows`); добавьте опциональный секрет `PERRY_UPDATE_TOKEN`, чтобы обновлять `.github/workflows/*`.
  - При HTTP `403` в summary появится 1-тап ссылка `compare/...` для ручного создания PR.
- **Терминал / облачный чат:** запустите `node .perry/bin/perry.mjs self-update` (алиас: `update`; флаги: `--source`, `--ref`, `--dry-run`, `--skip-workflows`, `--json`) — или напишите *«Перри, обнови себя»*.
- **Разовая миграция существующего `my-perry`:** одной командой обновит движок, маркерные правила, скиллы `perry-*`, добавит `watcher|watcher_state` в `perry-automerge.yml` и установит `perry-update.yml`:
  - `T=$(mktemp -d) && git clone --depth 1 https://github.com/qquesoyy/perry-agent-workspace-template.git "$T" && node "$T/.perry/bin/perry.mjs" self-update --source "$T" --workspace /path/to/my-perry && rm -rf "$T"`
  - или `node /path/to/perry-agent/template/.perry/bin/perry.mjs self-update --workspace /path/to/my-perry`

## Защита авто-мержа на GitHub (`perry-automerge.yml`)

В шаблон входит [`template/.github/workflows/perry-automerge.yml`](template/.github/workflows/perry-automerge.yml): он работает на `pull_request` (никогда не на `pull_request_target`) и автоматически вливает PR **только** если все изменения — добавление новых `blob` (`100644`) в `vault/events/**/*.enc` (включая `watcher` и `watcher_state`), `vault/transcripts/**/*.enc` или первичное создание `vault/manifest.json`/`vault/keycheck.enc`.

**Для существующих `my-perry`:** выполните разовую команду `perry self-update` выше — она автоматически добавит `watcher|watcher_state` в `EVENT_RE` внутри `.github/workflows/perry-automerge.yml` и установит `.github/workflows/perry-update.yml`.

Чтобы создать жёсткий барьер от правки самого workflow или правил агента из той же ветки, **включите GitHub Branch Protection / Ruleset + `CODEOWNERS`** с обязательным ручным ревью для:

- `.github/**`
- `.perry/**`
- `AGENTS.md`
- `CLAUDE.md`
- `.agents/**`
- `.claude/**`
- `.codex/**`

Подробная модель защиты описана в [`docs/ru/PRIVACY.md`](docs/ru/PRIVACY.md).

## Документация

- [Гайд по выбору моделей (декабрь 2026)](docs/ru/MODELS.md) · [EN](docs/MODELS.md)
- [Подключение почты и календаря (коннекторы)](docs/ru/CONNECTORS.md) · [EN](docs/CONNECTORS.md)
- [Приватность, шифрование и модель угроз](docs/ru/PRIVACY.md) · [EN](docs/PRIVACY.md)
- [Оффлайн-генератор ключа сейфа](https://qquesoyy.github.io/perry-agent/) ([локальный `assets/keygen/index.html`](assets/keygen/index.html))
- [Участие в разработке (CONTRIBUTING)](CONTRIBUTING.md)
- [Политика безопасности (SECURITY)](SECURITY.md)
- [Лицензия (MIT)](LICENSE)
