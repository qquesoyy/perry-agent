# Приватность, шифрование и модель угроз

[English](../PRIVACY.md) | **Русский**

perry-agent проектируется по принципу **ноль открытого текста при хранении** — на диске, в приватном GitHub-репозитории (`my-perry`), в сообщениях git-коммитов и в переносимых архивах `.perry` — с честным описанием того, от чего защищает шифрование и где проходят реальные границы доверия.

## 1. Точные параметры криптографии

- **Мастер-ключ (DEK):** `PERRY_VAULT_KEY` — криптостойкий случайный 256-битный ключ строгого формата `perry_v1_<43-base64url>` (`^perry_v1_[A-Za-z0-9_-]{43}$`). Слабые пользовательские пароли отклоняются.
- **Шифрование каждой записи и чанка:** **AES-256-GCM** через встроенный `node:crypto` (без нативных аддонов и runtime-зависимостей):
  - Формат конверта: `версия (1 байт = 0x01) | случайный 96-битный IV (12 байт) | auth tag GCM (16 байт) | шифротекст`.
  - Иммутабельный путь события: `vault/events/<kind>/<uuid>/<timestamp_ms>-<rand8>.enc`.
  - AAD события: `${id}|${kind}|${filename}|${SCHEMA_VER}` (`SCHEMA_VER = 1`) — привязывает шифротекст к ID записи, типу, имени файла и версии схемы, защищая от подмены или перестановки файлов.
  - Иммутабельный путь транскрипта: `vault/transcripts/<platform>/<opaque-session-id>/<timestamp_ms>-<rand8>.enc`.
  - AAD транскрипта: `${platform}/${sessionId}|transcript|${filename}|${SCHEMA_VER}`.
- **Проверка ключа:** `vault/keycheck.enc` шифрует константу с AAD `perry-vault|keycheck|1`. При неверном ключе открытие сейфа сразу падает с ошибкой несовпадения, а не теряет данные молча.
- **Хелпер локального оборачивания (`vault/key.enc`):** функции `wrapKeyWithPassphrase` / `unwrapKeyWithPassphrase` в `src/vault/crypto.ts` заворачивают 256-битный DEK отдельной парольной фразой через **`scrypt`** (`N=131072, r=8, p=1`, 32-байтная случайная соль) + **AES-256-GCM**. Сейчас эта обёртка реализована на уровне крипто-модуля и пока не подключена к CLI и автопоиску ключа (`resolveMasterKey()`).
- **Обезличенная история Git:** каждый коммит сейфа имеет строгий формат `perry: sync YYYY-MM-DDTHH:MM:SSZ` — ни заголовки задач, ни имена, ни личные тексты никогда не попадают в коммиты или имена файлов. В продакшене записи в сейф выполняют best-effort `autoCommit` (отключение через `PERRY_AUTO_COMMIT=0`); ошибки `index.lock` или read-only `.git` выводят очищенное от секретов предупреждение и не откатывают уже записанный `.enc`. Защита от утечек блокирует коммит `.env`, `.env.*`, `*.key` и любых строк, совпадающих с `perry_v1_*`.
- **Локальный кэш времени проверок вне git:** тихие проверки вотчеров (`ok_silent`) обновляют только локальный файл вне git (`watcher-checks-*.json` в runtime-директории, с защитой от symlink), поэтому GitHub не получает лишних коммитов, а `perry watchers gate` избегает ненужных пробуждений LLM в облаке.
- **Переносимый архив (`*.perry`):** начинается с ASCII-заголовка `PERRY1` (6 байт) + байт версии (`1`) + длина JSON-заголовка (`uint32BE`, 4 байта) + KDF-заголовок (`scrypt`, `N=131072, r=8, p=1`, 32-байтная соль) + конверт **AES-256-GCM** поверх сжатого gzip дампа сейфа, с AAD `PERRY1|1|<headerJson>`. При импорте всё перешифровывается ключом целевого сейфа.

## 2. Управление ключами и запрет секретов в чате

- **Порядок поиска ключа на ПК:** переменная `PERRY_VAULT_KEY` → локальный RAM-агент на Unix-сокете (`0600`, `perry unlock --ttl-hours <n>`) → системный Keychain (macOS Keychain, Windows DPAPI-файл `%LOCALAPPDATA%\perry-agent\key.dpapi` через `ProtectedData::Protect` в области `DataProtectionScope::CurrentUser`, Linux Secret Service через `secret-tool`) → `PERRY_AGENT_KEY_CMD`.
- **Ноль секретов в контексте LLM:** ни MCP-инструменты, ни CLI-команды не принимают `PERRY_VAULT_KEY`, recovery-фразы или пароли архива `.perry` в аргументах. Редкие операции с паролем (`perry export`, `perry import`, `perry trust set --interactive`) проходят вне чата через маскированный ввод в терминале (TTY) либо одноразовый локальный экран `http://127.0.0.1:<port>/` (проверка `Host`/`Origin`, одноразовый токен, автозакрытие через 5 минут).
- **Оффлайн-генератор ключа:** [`assets/keygen/index.html`](../../assets/keygen/index.html) генерирует `perry_v1_...` полностью в браузере через Web Crypto без единого сетевого запроса.

> **Честное предупреждение о потере ключа:** у perry-agent нет бэкенда, escrow-сервиса или сброса пароля. Если вы одновременно потеряете доступ к `PERRY_VAULT_KEY` / системному Keychain **и** резервной копии в менеджере паролей (и не имеете зашифрованного архива `.perry`), данные восстановить невозможно.

## 3. Честная граница ключа в RAM облачной VM

- В репозитории GitHub (`my-perry`) все личные записи и транскрипты хранятся только в зашифрованном виде — GitHub видит случайные ID, метки времени и шифротекст.
- **Во время активной облачной сессии** (Antigravity Cloud, Claude Web/Mobile, Codex Cloud) временная VM провайдера держит `PERRY_VAULT_KEY` в RAM для расшифровки памяти и шифрования новых записей.
- Если по вашей модели угроз ключ не должен попадать даже в RAM облачной VM, используйте режим **локальный ПК + Mobile Remote Control**, чтобы расшифровка происходила только на вашем устройстве.

## 4. Эшелонированная модель доверия (defense-in-depth)

Политики по умолчанию в v1:

- `read_only` — `auto`
- `drafts_and_vault` — `auto`
- `file_organize`, `comms_send`, `calendar_write`, `file_delete`, `web_submit` — `ask`
- `payments` — `deny`

Доступный агенту интерфейс `perry_trust` разрешает только `check`, `list_policies` и **`tighten`** (`auto -> ask -> deny`) — ослабление (`ask/deny -> auto`) через MCP/CLI отклоняется. Ослабить политику можно только вне чата через `perry trust set --interactive`.

**Честная граница:** поскольку агент в той же облачной VM или под тем же пользователем ОС технически разделяет среду исполнения с движком, запрет `loosen` внутри MCP/CLI — это **эшелонированная защита (defense-in-depth)** от ошибок модели и базового prompt injection, а **не** криптографическая изоляция от скомпрометированного shell. Реальный жёсткий барьер обеспечивают:

1. **Нативные карточки подтверждения площадки** перед внешними изменяющими вызовами в Antigravity, Claude и Codex.
2. **Детерминированные guard-хуки на ПК** (`PreToolUse`/`PostToolUse` в Claude Code, `hooks.json` в Antigravity с поддержкой формата `toolCall` и строгого ответа `{}` на `PostToolUse`), которые проверяют `perry_trust` и дописывают итоги в иммутабельный журнал аудита.
3. **GitHub Branch Protection / Ruleset + `CODEOWNERS`** вместе с path-restricted workflow [`template/.github/workflows/perry-automerge.yml`](../../template/.github/workflows/perry-automerge.yml). Он запускается на `pull_request` (никогда не на `pull_request_target`), отклоняет fork/cross-repo PR, проверяет точное количество файлов и не усечённое дерево коммита и допускает только добавленные `blob` (`100644`) внутри `vault/events/**/*.enc` (включая `watcher` и `watcher_state`), `vault/transcripts/**/*.enc` или первичную инициализацию (`vault/manifest.json`, `vault/keycheck.enc`). Он явно отклоняет `.agents/plugins/perry-workspace/**`, а `perry self-update` строго проверяет zero-secret манифест и лаунчер плагина перед записью любых файлов. Включите Branch Protection / Ruleset + `CODEOWNERS` с обязательным ручным ревью для:
   - `.github/**`
   - `.perry/**`
   - `AGENTS.md`
   - `CLAUDE.md`
   - `.agents/**`
   - `.claude/**`
   - `.codex/**`

## 5. Нативные логи хост-клиентов и процедура очистки

Сами клиенты ведут собственные локальные логи сессий независимо от Перри:

- **Antigravity:** `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
- **Claude Code:** `~/.claude/projects/<encoded-project-path>/<session-id>.jsonl`
- **Codex:** `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`

Правила гигиены:

- По умолчанию `perry transcripts sync` работает в режиме **`--scope perry-only`**: архивируются только сессии внутри `my-perry`, явно одобренных личных папок или сессии с явным обращением к `/perry` / доменным инструментам `perry_*`. Рабочие и клиентские кодовые сессии не архивируются и не удаляются. (`--scope all` включается только явно.)
- MCP `perry_transcripts` строго неразрушающий и не умеет удалять исходные файлы.
- Чтобы заархивировать `perry-only` сессии в шифрованный сейф и удалить локальные исходные файлы, выполните вручную в интерактивном терминале:

```bash
perry transcripts archive --purge-source
```

В неинтерактивном режиме `--purge-source` отклоняется, а на TTY команда требует явно ввести `DELETE` перед удалением любого исходного файла.
