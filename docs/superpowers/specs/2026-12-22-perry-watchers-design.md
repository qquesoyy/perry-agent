# perry-watchers — Дизайн-документ универсальных наблюдателей и уведомлений

**Дата:** 2026-12-22  
**Статус:** Утверждено к ревью (прошёл builder-check, учтены решения пользователя)  
**Масштаб:** Полноценная подсистема `perry-agent` (v1.1 / расширение ядра)  
**Выбранный подход:** Подход 1 — универсальные наблюдатели в шифрованном сейфе `vault/` поверх нативных механизмов **Antigravity**, **Claude** и **Codex** (мгновенный event-триггер там, где площадка его поддерживает + единый сводный периодический sweep там, где нет), с двумя режимами реакции: `notify_only` (по умолчанию) и узконаправленный `auto_act` («делай и не спрашивай»).

---

## 1. Замысел и «зачем»

Пользователь хочет, чтобы Перри умел **сам отслеживать появление любых событий по заданному правилу** — например, новой записи в конкретном календаре, письма от важного адресата, изменения на сайте/цены, PR в репозитории, просроченной задачи — и **сразу присылать уведомление с контекстом внутрь самого ИИ-приложения** (Antigravity, Claude или Codex), а для явно одобренных правил **сразу выполнять действие без переспрашивания**.

Ключевой триггер задачи — реальный диалог с облачным `my-perry`:
- стандартные пуши самого сервиса (например, Google Календаря) шумят обо всех событиях и не умеют фильтровать по правилу пользователя или сопоставлять два источника (*«новая запись с „Кирилл“, которой ещё нет в Stability»*);
- решение не должно быть костылём под один сервис (никаких Google Apps Script) и должно одинаково работать на **всех трёх площадках** — Antigravity, Claude и Codex;
- в ряде сценариев пользователю нужно не просто уведомление «сделать?», а **автономное выполнение** по чёткому заранее одобренному правилу (*«делай и не спрашивай»*).

---

## 2. Цели, не-цели и антицели

### Цели
1. **Универсальность:** единая сущность наблюдателя (`watcher`) работает для любых источников (`calendar`, `email`, `web`, `github`, `tasks`, `custom`) без провайдер-специфичных скриптов.
2. **Единый опыт на 3 площадках:** состояние, правила и отпечатки уже увиденных событий хранятся в шифрованном `vault/` — наблюдатели полностью переносимы между Antigravity, Claude и Codex и входят в `.perry`-архив.
3. **Нативная доставка внутри приложения:** уведомления приходят в само приложение (Antigravity Automations / sidecar, Claude Cloud Routines / Mobile Push, Codex Scheduled / Automations inbox), без Telegram и сторонних мессенджеров.
4. **Два режима реакции (`notify_only` и `auto_act`):**
   - `notify_only` *(по умолчанию)* — уведомление с контекстом и предложением следующего шага;
   - `auto_act` *(явное включение пользователем для конкретного правила)* — автономное выполнение узко описанного действия в фоне без переспрашивания, с журналом аудита, лимитом частоты и жёстким запретом `payments`.
5. **Лучший триггер площадки:** нативные event-триггеры там, где площадка их уже умеет (Codex: Gmail / GitHub / Slack; Claude: GitHub / HTTP API), и единый сводный периодический sweep по минимальному интервалу площадки для всех остальных источников.
6. **Zero plaintext at rest и Silence-on-Git:** в `vault/` — только шифротекст AES-256-GCM под обезличенными UUID; если проверка ничего не нашла и состояние не изменилось, **ни один файл не пишется и ни один git-коммит / PR не создаётся**.
7. **Тихие часы и защита от дублей:** `seen_hashes` исключают повторные уведомления даже при переключении устройств; ночные находки складываются в очередь `deferred_alerts` и выдаются утром или в `SessionBriefing` (для критичных правил доступен `urgency: "urgent"`).

### Не-цели
- Никаких провайдер-специфичных скриптов (Google Apps Script, кастомные боты, парсеры одного сервиса).
- Никакого собственного 24/7 SaaS-сервера или self-hosted webhook-моста в этом этапе (Подход 2 остаётся совместимым будущим расширением поверх этой же модели данных).
- Никакого Telegram-бота.
- Никаких кастомных OAuth-приложений в Google Cloud / Azure — только официальные коннекторы площадок.
- Никаких автономных финансовых операций (`payments`) в режиме `auto_act`.

### Антицели (провал, даже если код работает)
- **Дубли уведомлений** при смене устройства или площадки (например, Codex утром и Antigravity днём).
- **Indirect prompt injection в фоне:** вредоносное содержимое внешнего письма/календаря/сайта способно изменить правила наблюдателя, ослабить `trust_policy`, переписать `memory`/`tasks`, расширить `allowed_tools` или выполнить действие за пределами одобренного правила.
- **Шум и мусор в Git:** 60+ пустых коммитов/PR в день от «ничего нового не нашёл».
- **Ночной спам** в тихие часы (если правило явно не помечено `urgency: "urgent"`).
- **Поломка существующих `my-perry` сейфов** (смена `schema_ver` без совместимости) или превышение лимита `< 4000` байт у `assets/rules/PERRY_CORE.md`.

---

## 3. Рассмотренные подходы (Approaches)

| Подход | Суть | Компромиссы | Решение |
| --- | --- | --- | --- |
| **Подход 1 — Универсальные наблюдатели поверх нативных механизмов площадок** | Единая модель `watcher` / `watcher_state` в `vault/`. Там, где площадка умеет event-триггер (Codex Gmail/GitHub/Slack, Claude GitHub/API), подключается он; для остальных источников — единый сводный sweep на минимальном интервале площадки (~15 мин). | **Плюсы:** ноль серверов, ноль OAuth и скриптов, 100% переносимость между 3 площадками, работает для любой задачи. **Минусы:** для источников без нативного триггера задержка ограничена интервалом самой площадки (пока площадки не добавят новые триггеры). | **Выбран пользователем** |
| **Подход 2 — Наблюдатели + 24/7 self-hosted Event Bridge Worker** | Те же наблюдатели в `vault/`, плюс внешний всегда-активный Worker/VPS, слушающий вебхуки и опрашивающий API каждые 30–60 сек. | **Плюсы:** секундная задержка везде. **Минусы:** нужен свой хостинг и отдельные OAuth-ключи в обход коннекторов площадки; в облачный Antigravity без включённого ПК всё равно нельзя постучаться снаружи. | Отложен как опциональное расширение v2 |
| **Подход 3 — Только периодическое расписание (15–60 мин)** | Одинаковый cron-опрос на всех 3 площадках без event-триггеров. | **Плюсы:** максимально просто и единообразно. **Минусы:** теряет мгновенную реакцию даже там, где Codex и Claude уже умеют запускаться по событиям. | Отклонён |

---

## 4. Модель данных, шифрованный сейф и `perry-automerge.yml`

### 4.1 Обратная совместимость
- `schema_ver` остаётся равным `1`, чтобы все существующие сейфы `my-perry` и `.perry`-архивы читались без миграции.
- В `RECORD_KINDS` (`src/types.ts`) добавляются два новых вида записей: `"watcher"` и `"watcher_state"`.

### 4.2 Разделение конфигурации и состояния
Конфигурация (`watcher`) и часто обновляемое состояние (`watcher_state`) хранятся **раздельно** по одному и тому же `watcher_uuid`, чтобы фоновый раннер не переписывал и не мог подменить пользовательское правило (принцип минимальных привилегий + отсутствие конфликтов мержа между правкой правила с телефона и фоновой отметкой события):

1. **`watcher`** (`vault/events/watcher/<watcher_uuid>/<timestamp_ms>-<rand8>.enc`):
   - `title: string` — короткое человеческое имя (например, «Студии — новые записи»).
   - `enabled: boolean` — активен ли наблюдатель (по умолчанию `true`).
   - `source_kind: "calendar" | "email" | "web" | "github" | "tasks" | "custom"`.
   - `condition: string` — условие срабатывания на естественном языке (что считать новым/важным и по каким критериям фильтровать).
   - `trigger_mode: "auto" | "event" | "schedule"` (по умолчанию `"auto"` — движок сам подбирает лучший способ текущей площадки).
   - `interval_minutes: number` — целое `5..1440`, по умолчанию `15` (используется для сводного расписания и `due`; на площадке ограничивается её фактическим минимумом).
   - `active_hours?: { start: string; end: string }` — необязательное окно `HH:MM`–`HH:MM` в часовом поясе профиля/расписания (например, `09:00`–`23:00`).
   - `urgency: "normal" | "urgent"` — по умолчанию `"normal"`. Значение `"urgent"` разрешает доставлять уведомления (и не откладывать их) даже в тихие часы; при этом суточный/почасовой лимит антиспама продолжает действовать.
   - `action_mode: "notify_only" | "auto_act"` — по умолчанию `"notify_only"`.
   - `suggested_action?: string` — подсказка следующего шага для режима `notify_only` (например, «Скопировать запись в календарь Stability»).
   - `auto_action?: WatcherAutoAction` — обязательно, когда `action_mode === "auto_act"`; запрещено/очищается, когда `action_mode === "notify_only"`:
     - `category: Exclude<TrustCategory, "payments">` — допустимы `read_only`, `drafts_and_vault`, `file_organize`, `comms_send`, `calendar_write`, `file_delete`, `web_submit`. **`payments` жёстко запрещены.**
     - `instruction: string` — конкретное узкое действие (например, «Создать копию события в календаре Stability с тем же временем и названием»).
     - `target_scope: string` — точная граница цели (например, «Только календарь Stability, без приглашения участников и без удаления событий»).
     - `allowed_tools?: string[]` — необязательный явный список точных имён инструментов (запрещены `*`, wildcard-маски и непустые пробелы).
     - `max_actions_per_hour: number` — целое `1..20`, по умолчанию `5`.
     - `notify_on_action: boolean` — по умолчанию `true` (прислать короткий отчёт `✅ Выполнено автоматически` после действия).
     - `approved_at: string` — ISO-таймстамп явного согласия пользователя.
     - `approved_via: "interactive_chat" | "cli_tty"` — способ подтверждения.
   - `created_at: string`, `updated_at: string`.

   > В `reduceRevisions` (`VaultStore`) записи `watcher` используют стандартный LWW с `merge_fields: false` при смене `action_mode`, чтобы старое `auto_act` не могло «воскреснуть» после перевода наблюдателя в `notify_only` или удаления.

2. **`watcher_state`** (`vault/events/watcher_state/<watcher_uuid>/<timestamp_ms>-<rand8>.enc`, инвариант `envelope.id === data.watcher_id`):
   - `watcher_id: string` (UUID наблюдателя).
   - `last_checked_at?: string` (ISO).
   - `last_status: "ok_silent" | "notified" | "auto_acted" | "deferred_quiet" | "rate_limited" | "error"`.
   - `seen_hashes: string[]` — массив lowercase hex SHA-256 (`^[0-9a-f]{64}$`) от нормализованных ключей элементов (`${source_kind}|${canonical_item_key}`), максимум **`500`** записей (старейшие вытесняются FIFO).
   - `acked_deferred_hashes: string[]` — массив SHA-256 уже показанных/подтверждённых `deferred_alerts`, максимум **`500`** записей (FIFO), чтобы `ack_deferred` никогда не «воскрешал» старое уведомление из параллельной ветки при git-merge или `compact()`.
   - `deferred_alerts: DeferredWatcherAlert[]` — очередь уведомлений, отложенных из-за тихих часов или `rate_limited`, максимум **`50`** записей:
     - `{ item_hash: string; title: string; summary: string; detected_at: string; suggested_action?: string; urgency?: "normal" | "urgent" }`.
   - `recent_action_timestamps_ms: number[]` — метки времени выполненных `auto_act` за последние 24 часа для расчёта `max_actions_per_hour`.
   - `recent_notification_timestamps_ms: number[]` — метки времени отправленных уведомлений наблюдателя за последние 24 часа (совместно с `ritual_run` ограничиваются `ScheduleConfig.max_notifications_per_hour`).
   - `last_error?: string` — короткое сообщение об ошибке (до 300 символов, с редакцией `perry_v1_*`).

   > **Конкурентное слияние `watcher_state` в `VaultStore.reduceRevisions`:** для `kind === "watcher_state"` прямо в `src/vault/store.ts` (используется и при чтении, и в `compact()`) реализуется детерминированная union-редукция:
   > - `seen_hashes` — объединение без дублей (порядок: старые → новые, обрезается до последних `500`);
   > - `acked_deferred_hashes` — объединение без дублей (последние `500`);
   > - `recent_action_timestamps_ms` и `recent_notification_timestamps_ms` — объединение уникальных чисел с фильтрацией по окну последних 24 часов;
   > - `deferred_alerts` — объединение по `item_hash` (свежий `detected_at` побеждает) с **вычитанием** всех хешей из `acked_deferred_hashes` и капом `50` последних;
   > - `last_checked_at`, `last_status`, `last_error` — LWW по `timestamp_ms` ревизии.

### 4.3 Принцип Silence-on-Git (ноль пустых коммитов и PR)
Если вызов `record_check` сообщает `status: "ok_silent"` и одновременно:
- не добавлено ни одного нового `item_hash` в `seen_hashes`;
- не изменился список `deferred_alerts` / `acked_deferred_hashes`;
- не выполнено ни одного `auto_act` действия;
- не отправлено ни одного уведомления (`recent_notification_timestamps_ms` не менялся);
- `last_status` уже не был `"error"` (то есть нет перехода `error -> ok_silent`),

движок **не записывает новый `.enc`-файл в `vault/`** и **не вызывает `afterWrite()` / `autoCommit`**. В облачных сессиях это гарантирует, что проверка каждые 15 минут не засоряет историю `my-perry` десятками пустых PR в день.

> **Осознанный компромисс для `interval_minutes > 15`:** пока проверка остаётся `ok_silent`, `last_checked_at` не сохраняется на диск — поэтому общий 15-минутный sweep может повторно проверять наблюдатель с `interval_minutes: 60` или `1440` (но всё так же без записи в Git). Чтобы реже опрашивать конкретный источник, пользователь задаёт `active_hours` либо отдельное расписание sweep. Для ручных/CLI запусков `record_check` опционально принимает `force_touch_checked_at?: boolean`.

### 4.4 Расширение `template/.github/workflows/perry-automerge.yml`
- В `EVENT_RE` добавляются `watcher|watcher_state`:
  ```js
  /^vault\/events\/(profile|onboarding|memory|task|goal|habit|life_log|research|file_ref|comms_snapshot|trust_policy|approval|handoff|ritual_run|schedule|watcher|watcher_state)\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/\d{13}-[0-9a-f]{8}\.enc$/
  ```
- Все остальные инварианты автомержа сохраняются без ослабления (`pull_request`, запрет форков, `compareCommitsWithBasehead`, `blob 100644`, `headTreeTruncated !== false`, повторный `pulls.get`).
- **Обновление уже созданных `my-perry`:** поскольку `perry-automerge.yml` намеренно не позволяет автомержить изменения `.github/**`, в инструкции к релизу и в ответе `perry upgrade` явно указывается один ручной PR для обновления workflow в старых репозиториях (либо кнопка Sync template).

---

## 5. Модель доверия, `auto_act` и защита от prompt injection

### 5.1 Принцип узкого исключения вместо глобального ослабления
- Пользователь просил возможность **«чтобы делал и не спрашивал»** — но только для конкретного одобренного правила (например, *«копируй записи из 8Floor в Stability»*), а **не** разрешая ИИ бесконтрольно редактировать любой календарь в любом чате.
- Поэтому глобальная таблица `perry_trust` остаётся строгой (`calendar_write`, `comms_send`, `file_organize`, `file_delete`, `web_submit` по умолчанию `ask`; `payments` — `deny`).
- **`auto_act` на наблюдателе** работает как **узкое именованное разрешение** для пары `(watcher_id, auto_action.category, auto_action.target_scope)`:
  - если глобальный `trust` для этой категории равен **`"deny"`**, это работает как **мгновенный kill-switch** и блокирует даже `auto_act`;
  - для `category === "payments"` режим `auto_act` **запрещён на всех уровнях** (типы, `engine`, `MCP`, `CLI`, `hooks-runner`).

### 5.2 Явное согласие на включение `auto_act`
Включать или расширять `auto_act` **нельзя** в фоновом режиме (`--read-only` / `--watcher-mode`). Это делается только явно пользователем:
1. **В интерактивном облачном / мобильном чате (`perry_watchers` `upsert` / `set_mode`):**
   - Агент **обязан** сначала показать компактную 4-строчную карточку постоянного разрешения:
     - *Действие:* что именно будет выполняться автоматически.
     - *Область:* точный календарь/папка/адресат (что запрещено).
     - *Лимит:* максимум действий в час (по умолчанию `5`).
     - *Стоп:* как выключить («скажи „поставь наблюдатель на паузу“ или поставь `deny` для категории»).
   - После явного ответа пользователя («да») агент передаёт `confirmed_auto_act: true`; движок записывает `approved_via: "interactive_chat"` и `approved_at`.
   - Дополнительно права на конкретные внешние инструменты коннектора пользователь один раз подтверждает в настройках автоматизаций самой площадки (Antigravity `access_grants`, Claude Routines connectors, Codex Automations permissions).
2. **В локальном CLI (`perry watchers set-mode <id> auto_act --interactive`):**
   - Требуется `--interactive` и out-of-band подтверждение `YES` в TTY (по аналогии с `perry trust set --interactive`), записывается `approved_via: "cli_tty"`.
   - Попытка передать `action_mode: "auto_act"` через CLI без `--interactive` (включая облачную CLI-only песочницу без MCP и без TTY) **жёстко отклоняется** с понятным объяснением: включить `auto_act` можно только через интерактивный MCP-чат (с 4-строчной карточкой и `confirmed_auto_act: true`) либо локально в терминале (`--interactive`).
3. **Смена `auto_act -> notify_only`, `pause` и `delete`:** разрешены без повышенного барьера (ужесточение и остановка всегда безопаснее).
4. **Поведение `upsert` для существующего `auto_act`-наблюдателя:**
   - Если `action_mode` в `upsert` опущен — сохраняются текущие `action_mode` и `auto_action` (правка названия или интервала никогда случайно не сбрасывает режим).
   - Если в `upsert` меняются поля, влияющие на полномочия (`condition`, `source_kind`, `auto_action.category`, `auto_action.instruction`, `auto_action.target_scope`, `auto_action.allowed_tools`, либо **увеличивается** `max_actions_per_hour`) — **обязательно** требуется повторное `confirmed_auto_act: true` в интерактивном MCP-чате (а в CLI — отказ с отсылкой к `set-mode --interactive`).
   - Правка только `title`, `interval_minutes`, `active_hours`, `urgency`, `suggested_action`, `notify_on_action` или **снижение** `max_actions_per_hour` сохраняет прежнее одобрение.

### 5.3 Жёсткое разделение режимов MCP/CLI (защита фонового запуска)
Добавляется отдельный режим **`perry mcp --watcher-mode`** (`StdioMcpServerOptions.watcherMode`, `DispatchMcpToolOptions.watcherMode`), который выдаётся фоновым автоматизациям наблюдателей:

| Режим MCP | Разрешённые `perry_watchers` действия | Остальные `perry_*` |
| --- | --- | --- |
| `--read-only` | `list`, `get`, `due`, `render_setup` | Только `READ_ONLY_MCP_ACTIONS` |
| `--watcher-mode` | `list`, `get`, `due`, `render_setup`, **`can_auto_act`**, **`record_check`**, **`ack_deferred`** | Только `READ_ONLY_MCP_ACTIONS` (ни одной записи в `memory`, `tasks`, `trust`, `schedule`, `profile`, `onboarding`) |
| Обычный интерактивный | Все (при этом `auto_act` требует `confirmed_auto_act: true` и guard hook `ask`) | Все как раньше |

**Честная граница изоляции:** жёсткая защита `--watcher-mode` действует, когда фоновая автоматизация подключена **только** через отдельный профиль `perry mcp --watcher-mode` (без одновременного подключения полного `perry-agent` MCP или неограниченного shell). `render_setup` явно включает настройку изолированного `--watcher-mode` профиля. В то же время `SAFE_READ_ONLY_PERRY_TOOLS` для существующих ритуальных sidecar-ов **не расширяется** (утренний брифинг получает `deferred_watcher_alerts` через `SessionBriefing` напрямую из движка без выдачи `perry_watchers` MCP ритуалам).

### 5.4 Обязательный предполётный гейт `can_auto_act`, ночной режим и аудит
- **Тихие часы и `active_hours`:**
  - В режиме `auto_act` тихие часы (`quiet_hours`) и `active_hours` ограничивают **только доставку уведомления/отчёта** (он откладывается в `deferred_alerts` до утра), а **само одобренное действие выполняется сразу даже ночью** (по решению пользователя).
  - В режиме `notify_only` события в `quiet_hours` (кроме `urgency: "urgent"`) или при исчерпанном `ScheduleConfig.max_notifications_per_hour` складываются в `deferred_alerts` (`status: "deferred_quiet" | "rate_limited"`).
- **Предполётный гейт `can_auto_act(watcher_id)`:**
  - Проверяет: `enabled === true`, `action_mode === "auto_act"`, `auto_action` задан, `auto_action.category !== "payments"`, `trust.check(category).mode !== "deny"`, количество меток в `recent_action_timestamps_ms` за последние 60 минут `< max_actions_per_hour`.
  - При `allowed === true` дополнительно **выписывает одноразовый короткоживущий локальный грант** (TTL **`120` сек**, в per-user `0o700` каталоге рядом с lock-файлами `runner.ts`), привязанный к `(watcher_id, category, allowed_tools)` — требуется для прохождения локального `PreToolUse`-хука на десктопе.
  - Возвращает `{ allowed: boolean, reason?: string, remaining_this_hour: number, target_scope?: string, instruction?: string, grant_expires_at?: string }`.
- **Аудит выполненных действий (`TrustManager.recordDirectOutcome`):**
  - В `TrustManager` (`src/core/trust.ts`) добавляется метод прямой записи иммутабельного события `approval` со статусом `"executed" | "failed"` (1 файл вместо фиктивной пары `pending → executed`), использующий существующее поле `outcome_note`.
  - При вызове `record_check` с `executed_actions[]`:
    - каждое действие записывается в `watcher_state.recent_action_timestamps_ms` и в журнал `approval` (`action: "watcher_auto_act:<watcher_id>"`, `category`, `target`, `preview`, `outcome_note`);
    - если из-за гонки двух устройств наблюдатель уже успели поставить на паузу / перевести в `notify_only` / упереться в `max_actions_per_hour`, уже случившееся внешнее действие **всё равно пишется в аудит и `recent_action_timestamps_ms`** (след никогда не теряется), а ответ возвращает предупреждение (`audit_warnings[]`);
    - если `notify_on_action === true` и сейчас не тихие часы (либо `urgency: "urgent"`), автоматизация выводит короткий отчёт внутри чата/инбокса площадки (иначе кладёт отчёт в `deferred_alerts`).

### 5.5 Поведение `hooks-runner.ts` и локальные гранты `auto_act`
- Классификация самого `perry_watchers`:
  - `list`, `get`, `due`, `render_setup`, `can_auto_act` → `"read_only"`;
  - `record_check`, `ack_deferred`, `pause`, `resume` → `"drafts_and_vault"`;
  - `upsert` / `set_mode`: если в аргументах присутствует `action_mode: "auto_act"` или объект `auto_action` → fail-closed `null` (`"ask"`); иначе `"drafts_and_vault"`;
  - `delete` → fail-closed `null` (`"ask"`).
- **Прохождение целевого внешнего инструмента в `auto_act` на десктопе:**
  - Если глобальная политика `trust.check(category)` равна `"deny"` — немедленный `"deny"` (локальный грант **не** спасает).
  - Если глобальная политика `"ask"` — `evaluateGuardHook` проверяет наличие действующего (не просроченного, не использованного) локального гранта в per-user `0o700` каталоге, совпадающего по `category` и (если `allowed_tools` задан) точному имени инструмента (никогда `payments`). При совпадении грант **атомарно потребляется (одноразовое использование)**, и хук возвращает `"allow"` с причиной `watcher_auto_act:<watcher_id>`.
  - Во всех обычных чатах без вызова `can_auto_act` глобальное `"ask"` остаётся 100% нетронутым.
- Существующий запрет на `payments` в `hooks-runner.ts` остаётся неизменным.

### 5.6 Формат уведомлений (mobile-first, 2–4 строки)

Режим `notify_only`:
```text
🔔 Новая запись — «Студии»
• 8Floor Studio: «Кирилл — вокал», ср 24 дек 14:00–16:00
• В календаре Stability её ещё нет.
→ Скопировать в Stability? (ответь «да» или «пропустить»)
```

Режим `auto_act` (`notify_on_action: true`):
```text
✅ Сделано автоматически — «Студии»
• 8Floor Studio → Stability: «Кирилл — вокал», ср 24 дек 14:00–16:00
• Действий за час: 1/5 (записано в аудит).
```

Тишина: если новых событий нет — **ноль сообщений, ноль пушей, ноль коммитов в Git**.

---

## 6. Контракт движка, MCP (`perry_watchers`) и CLI (`perry watchers`)

### 6.1 Операции (16-й доменный инструмент `perry_watchers`)

| Action | Назначение | Ключевые аргументы / возврат |
| --- | --- | --- |
| `list` | Список наблюдателей (вместе с кратким `state`) | `enabled_only?`, `source_kind?` → `{ watchers: WatcherWithState[] }` |
| `get` | Один наблюдатель и его полное состояние | `id` (UUID) → `{ watcher, state }` |
| `upsert` | Создание или обновление правила (при создании можно сразу передать `seed_seen_keys` для базового снимка) | `id?`, `title`, `source_kind`, `condition`, `trigger_mode?`, `interval_minutes?`, `active_hours?`, `urgency?`, `action_mode?`, `suggested_action?`, `auto_action?`, `confirmed_auto_act?`, `seed_seen_keys?` → `{ watcher, state }` |
| `set_mode` | Переключение `notify_only` ↔ `auto_act` | `id`, `action_mode`, `auto_action?`, `confirmed_auto_act?` (в CLI `auto_act` требует `--interactive`) |
| `pause` / `resume` | Постановка на паузу / возобновление | `id` → `{ watcher }` |
| `delete` | Мягкое удаление (tombstone для `watcher` и `watcher_state` с `merge_fields: false`) | `id` → `{ deleted: true, id }` |
| `due` | Какие наблюдатели пора проверить прямо сейчас (учитывает `enabled`, `active_hours`, `quiet_hours`, `urgency`, `interval_minutes`, `platform` и `event_only`) | `now?`, `platform?`, `source_kind?`, `event_only?`, `include_event_covered?`, `watcher_id?` → `{ due: WatcherWithState[], deferred_ready: DeferredSummary[], in_quiet_hours: boolean, local_date: string }` |
| `can_auto_act` | Предполётный гейт перед автономным действием (выписывает одноразовый локальный грант 120 сек) | `id`, `now?` → `{ allowed, reason?, remaining_this_hour, category?, target_scope?, instruction?, grant_expires_at? }` |
| `record_check` | Фиксация результата проверки (применяет **Silence-on-Git**!) | `id`, `status`, `new_seen_keys?: string[]`, `deferred_alerts?: Array<{ item_key, title, summary, suggested_action?, urgency? }>`, `notified_count?`, `executed_actions?: Array<{ status: "executed" \| "failed", target, preview, item_key?, executed_at?, note? }>`, `error?`, `checked_at?`, `force_touch_checked_at?: boolean` → `{ written: boolean, committed: boolean, audit_warnings?: string[], state }` |
| `ack_deferred` | Пометить отложенные уведомления как показанные (добавляет хеши в `acked_deferred_hashes`) | `id`, `item_hashes?: string[]` (пусто = подтвердить всю очередь) → `{ remaining: number, written: boolean }` |
| `render_setup` | Сгенерировать готовую нативную конфигурацию/промпт подключения под площадку | `platform: "antigravity" \| "claude" \| "codex"`, `watcher_id?` → `{ strategy: "event" \| "schedule" \| "hybrid", instructions, prompt, recommended_interval_minutes, sidecar? }` |

**Примечания к контракту `due`, `autoCommit` и `item_key`:**
- При передаче `platform: "codex"` или `"claude"` метод `due()` по умолчанию пропускает наблюдатели с `trigger_mode: "auto"`, уже покрытые нативным event-триггером площадки (`email`/`github` на Codex; `github` на Claude), чтобы сводный sweep не дублировал event-триггер (перебивается флагом `include_event_covered: true`).
- В CLI/MCP `createWorkspaceEngine` сохраняет `autoCommit: false` (как сейчас — коммиты/пуши идут через `perry sync` или облачный PR-поток). В `PerryEngine` метод `afterWrite()` начинает возвращать `Promise<boolean>`: поле `committed` равно `true` только когда движок создан с `autoCommit: true` и фактически сделал коммит (`written === true`). При `written === false` `afterWrite()` не вызывается.

**Нормализация и хеширование `item_key`:**
- Клиент (агент или раннер) передаёт стабильные строковые идентификаторы найденных элементов (например, `event_id` календаря, `message_id` письма, `pr_number`+`head_sha`, нормализованный URL+хэш заголовка).
- Движок **всегда** вычисляет `sha256("${source_kind}|${item_key.trim()}")` внутри `src/core/watchers.ts` и хранит в `vault/` **только** 64-символьные hex-дайджесты (в `seen_hashes` никогда не попадает открытый текст события или письма).

**Тихие часы и `deferred_alerts`:**
- При `record_check` с `deferred_alerts` уведомления дедуплицируются по `item_hash` (относительно `seen_hashes` и текущей очереди) и не превышают кап `50` записей (старейшие вытесняются с сохранением новых).
- Если пользователь создаёт наблюдателя и передаёт `seed_seen_keys`, эти ключи сразу записываются в `seen_hashes` со статусом `ok_silent`, чтобы существующие старые записи не вызвали лавину уведомлений на первой проверке.

### 6.2 Интеграция с Контуром 1 (`SessionBriefing`)
В `SessionBriefing` (`src/types.ts`, `src/core/briefing.ts`) добавляются два необязательных обратно-совместимых поля:
- `active_watchers_count: number`
- `deferred_watcher_alerts: Array<{ watcher_id: string; watcher_title: string; item_hash: string; title: string; summary: string; detected_at: string; suggested_action?: string }>`

Если есть отложенные (например, ночные) уведомления, брифинг включает компактную строку/пункт в пределах лимита `5–7` буллетов (например, *«2 новых события с ночи (наблюдатель „Студии“) — показать детали?»*).

### 6.3 CLI (`perry watchers ...`)
Все подкоманды работают и через `node .perry/bin/perry.mjs watchers ... --json`:
- `perry watchers list [--enabled-only] [--source <kind>] [--json]`
- `perry watchers get <id> [--json]`
- `perry watchers upsert --data '<json>' [--json]` (без `auto_act`; для `auto_act` направляет в `set-mode --interactive`)
- `perry watchers set-mode <id> <notify_only|auto_act> [--data '<json>'] [--interactive] [--json]`
- `perry watchers pause <id> [--json]` / `resume <id> [--json]` / `delete <id> [--json]`
- `perry watchers due [--source <kind>] [--event-only] [--json]`
- `perry watchers can-auto-act <id> [--json]`
- `perry watchers record-check --data '<json>' [--json]`
- `perry watchers ack-deferred <id> [--hashes a,b] [--json]`
- `perry watchers flush-deferred [--json]` *(детерминированный сброс `deferred_alerts` в системные уведомления ОС вне тихих часов, с учётом `max_notifications_per_hour` и вызовом `ack_deferred` только если что-то доставлено)*
- `perry watchers render-setup --platform <antigravity|claude|codex> [--id <id>] [--json]`

`perry watchers` также добавляется в `VAULT_COMMANDS` (`src/cli/commands.ts`), а флаг `--watcher-mode` добавляется в `perry mcp`.

---

## 7. Адаптация под все 3 площадки (единый sweep + event-триггеры)

`render_setup(platform)` выбирает оптимальную стратегию на основе `source_kind` и `trigger_mode` активных наблюдателей:

### 7.1 Antigravity (Cloud / Desktop / Mobile)
- **Режим:** единый сводный cron-sweep (минимум платформы — каждые **15 минут**, либо `min(interval_minutes)` активных наблюдателей).
- **Desktop:** `perry schedule apply` (и `installAntigravity`) генерирует дополнительный выключенный по умолчанию шаблон `~/.gemini/config/sidecars/perry-agent-watchers/sidecar.json` по реальной схеме Antigravity (`builtin: "schedule"`, `display_name`, `description`, `restart_policy: "always"`, `args: ["CRON_TZ=<tz> <cron>", "agentapi", "new-conversation", "--", "<prompt>"]`, `agent_permissions.workspace_uris` и узкие `access_grants` без wildcard). В `access_grants` попадают: (а) read-only коннекторы, пропущенные через `buildHeadlessAllowlist`, и (б) **строго точные** имена из `watcher.auto_action.allowed_tools` только для активных наблюдателей с `action_mode === "auto_act"` и `category !== "payments"` (без прогона через read-only фильтр и без wildcard). Пользователь явно подтверждает эти гранты при включении автоматизации в UI Antigravity.
- **Cloud / Mobile:** `render_setup("antigravity")` возвращает готовый self-contained промпт и настройку расписания, которые пользователь вставляет в Cloud Automations (1 раз для всех наблюдателей сразу).
- Промпт запускает проверку через `perry mcp --watcher-mode` (или `node .perry/bin/perry.mjs watchers due --json`), уважает правило тишины, Silence-on-Git и вызывает `can_auto_act` перед любым одобренным действием.

### 7.2 Claude (Cloud Routines / Mobile / Desktop)
- **Event-триггеры (где нативно доступно):** для наблюдателей с `source_kind: "github"` (и/или при явном выборе API-вызова) `render_setup("claude")` даёт готовый рецепт **Claude Cloud Routine** с триггером на GitHub-события / API и включённым Mobile Push.
- **Сводный cron-sweep:** для `calendar`, `email`, `web`, `tasks`, `custom` — одна общая **Claude Cloud Routine (`/schedule`)** с минимальным интервалом, настроенными официальными коннекторами и уведомлением в мобильное приложение Claude (правило: *«если нового нет — ничего не отправлять»*).
- **Desktop fallback:** детерминированный сброс `deferred_alerts` в системные уведомления ОС (и вызов `ack_deferred` при фактической доставке) встраивается в **существующий почасовой `runRitual("reminders")`** (без добавления лишней задачи в ОС-планировщик, чтобы не ломать текущую структуру `launchd`/`systemd`/`schtasks`), плюс доступна ручная команда `perry watchers flush-deferred --json`.

### 7.3 Codex (ChatGPT Mobile / Cloud / Desktop)
- **Event-триггеры (мгновенно, без скриптов):** для наблюдателей с `source_kind: "email"` или `"github"` (при `trigger_mode: "auto" | "event"`) `render_setup("codex")` формирует инструкцию для создания **Event-Triggered Automation** в разделе **Scheduled** (Gmail или GitHub триггер → результат сразу падает в инбокс **Scheduled** с индикатором непрочитанного).
  - **Практический совет для любых сервисов (без Google Apps Script и без кода):** если пользователь создаёт наблюдатель для календаря, банковских оповещений или трекера, который умеет слать штатные email-уведомления на Gmail, `render_setup("codex")` одной строкой подсказывает: *«если хочешь реакцию за секунды — включи штатные email-уведомления о новых событиях в настройках самого сервиса, и нативный Gmail-триггер Codex поймает их мгновенно»*.
- **Сводный cron-sweep:** для остальных источников (`calendar` без email-уведомлений, `web`, `tasks`, `custom`) — одна общая **Codex Scheduled Automation** на минимальном интервале в активные часы.
- Важное ограничение платформы отражается честно: в Codex одна задача не смешивает event-триггер и cron-расписание, поэтому `render_setup("codex")` явно разделяет event-рецепт и единый сводный schedule-рецепт.

---

## 8. Навыки, правила, документация и тестирование

### 8.1 Новый навык и `PERRY_CORE.md`
- Создаётся новый переносимый навык **`assets/skills/perry-watchers/SKILL.md`** (синхронизируется в `template/.{agents,claude,codex}/skills/perry-watchers/SKILL.md`; итого **9 скиллов**). Описывает:
  - как превратить фразу «следи за X и сообщай / делай Y» в наблюдателя;
  - обязательный начальный снимок `seed_seen_keys` при создании;
  - обязательную 4-строчную карточку постоянного согласия для `auto_act`;
  - правило тишины, `Silence-on-Git`, `deferred_alerts` и `can_auto_act`;
  - вызов `render_setup` для текущей площадки.
- В `assets/rules/PERRY_CORE.md` добавляется краткая 2–3 строчная ссылка на `perry-watchers` и `--watcher-mode` — итоговый размер `AGENTS.md` / `CLAUDE.md` с маркерами **строго `< 4000` байт UTF-8** (текущий размер `3321` байт, запас `678` байт).

### 8.2 Документация и дистрибуция
- Обновляются `docs/CONNECTORS.md`, `docs/ru/CONNECTORS.md`, `README.md`, `README.ru.md` и `template/README.md` (раздел о наблюдателях, `auto_act`, Silence-on-Git и ручном обновлении `perry-automerge.yml` в существующих `my-perry`).
- Пересобирается `template/.perry/bin/perry.mjs` (`npm run bundle:workspace`, 0 не-`node:` импортов) и синхронизируется `qquesoyy/perry-agent-workspace-template`.

### 8.3 Ключевые проверки (для этапа плана)
- Валидация `watcher` и `watcher_state` (`payments` в `auto_act` отклоняется везде; wildcard в `allowed_tools` отклоняется; `interval_minutes` и `max_actions_per_hour` в границах; `envelope.id === data.watcher_id`).
- `Silence-on-Git`: повторный `ok_silent` не создаёт новых файлов `.enc` и не вызывает `autoCommit`; переход `error -> ok_silent` или новая `deferred_alert` создаёт запись.
- `seen_hashes` FIFO-кап `500`, `acked_deferred_hashes` кап `500`, `deferred_alerts` кап `50`, union-слияние двух параллельных `watcher_state` внутри `VaultStore.reduceRevisions` (включая `compact()`) не теряет хеши, не сбрасывает `recent_action_timestamps_ms`/`recent_notification_timestamps_ms` и не воскрешает подтверждённые `deferred_alerts`.
- `upsert` существующего `auto_act`: сохраняет режим при опущенном `action_mode`, требует повторное `confirmed_auto_act: true` при расширении полномочий и позволяет менять метаданные/снижать лимит без повторного запроса.
- `can_auto_act`: блокирует на паузе, в `notify_only`, при глобальном `trust === "deny"`, при исчерпании `max_actions_per_hour`; выдаёт одноразовый локальный грант (TTL 120с), который потребляется `hooks-runner.ts` (и не обходит глобальный `deny`).
- `TrustManager.recordDirectOutcome` и гонки `executed_actions[]`: внешние действия пишутся в аудит 1 событием даже при конкурентной паузе/даунгрейде наблюдателя.
- `--watcher-mode`: разрешает `can_auto_act` / `record_check` / `ack_deferred` и блокирует `upsert` / `set_mode` / `pause` / `delete`, а также любые мутации в `memory` / `tasks` / `trust` / `schedule`.
- `perry_automerge.yml`: пропускает `vault/events/watcher/...` и `vault/events/watcher_state/...` (включая регрессионный тест извлечённого валидатора).
- `hooks-runner.ts`: fail-closed `ask` для `perry_watchers` с `auto_act` и `delete`; потребление одноразового гранта `auto_act` при глобальном `ask`.
- `due()` с `platform`: пропускает покрытые нативным event-триггером `auto`-наблюдатели на `codex`/`claude`; `runRitual("reminders")` сбрасывает готовые `deferred_alerts`.
- `assets.test.ts`: 9 скиллов, `PERRY_CORE.md` `< 4000` байт, согласованность имён инструментов/экшенов; обновление `tests/mcp/protocol.test.ts` (независимость `SAFE_READ_ONLY_PERRY_TOOLS` от `READ_ONLY_MCP_ACTIONS`).

---

## 9. Принятые автором спеки решения и что оставлено разработчику

### Решения, подтверждённые пользователем после builder-check
1. **Ночное поведение `auto_act`:** в тихие часы (и вне `active_hours`) одобренное действие выполняется сразу, а отчёт о нём откладывается в `deferred_alerts` до утра.
2. **Включение `auto_act` в облачной CLI-only песочнице (без MCP и без TTY):** запрещено; включить `auto_act` можно только через интерактивный MCP-чат (`confirmed_auto_act: true`) либо локальный терминал (`perry watchers set-mode ... --interactive`).
3. **Прохождение локального `PreToolUse` guard hook на десктопе:** одноразовый короткоживущий локальный грант (TTL `120` сек) от `can_auto_act` строго под `(watcher_id, category, allowed_tools)`; глобальное `"ask"` для обычных чатов не ослабляется, а глобальный `"deny"` действует как kill-switch.

### Решения автора спеки (можете скорректировать при чтении)
1. **Раздельные `RecordKind`: `watcher` и `watcher_state`** с общим `watcher_uuid` и сохранением `schema_ver: 1`; специальная union-редукция для `watcher_state` прямо в `VaultStore.reduceRevisions` (включая `acked_deferred_hashes` и `recent_notification_timestamps_ms`).
2. **Принцип Silence-on-Git** — `ok_silent` без новых событий не создаёт `.enc`-файлы и не вызывает `afterWrite()` / `autoCommit` (осознанный компромисс для `interval_minutes > 15`).
3. **Узкое исключение `auto_act` на наблюдателя** + жёсткий запрет `payments` + правила повторного подтверждения при `upsert` (опущенный `action_mode` сохраняется; расширение прав требует свежего согласия).
4. **Новый режим `perry mcp --watcher-mode`** при сохранении узкого `SAFE_READ_ONLY_PERRY_TOOLS` для существующих ритуальных sidecar-ов (честная граница изоляции без завышенных обещаний).
5. **Лимиты по умолчанию:** `interval_minutes = 15` (диапазон `5..1440`), `seen_hashes <= 500`, `acked_deferred_hashes <= 500`, `deferred_alerts <= 50`, `max_actions_per_hour = 5` (диапазон `1..20`), `notify_on_action = true`, `urgency = "normal"`, общий бюджет уведомлений — `ScheduleConfig.max_notifications_per_hour`.
6. **Обязательный аудит `auto_act` через `TrustManager.recordDirectOutcome`** (1 событие вместо фиктивной пары `pending → executed`; следы внешних действий сохраняются даже при гонке паузы/даунгрейда).
7. **Десктопный сброс `deferred_alerts`** встроен в существующий почасовой `runRitual("reminders")` (без новых задач ОС-планировщика) + ручная команда `perry watchers flush-deferred`.
8. **`autoCommit` и `committed`:** CLI/MCP остаются с `autoCommit: false`; `afterWrite()` возвращает `Promise<boolean>`.
9. **Единый сводный `sidecar.json` `perry-agent-watchers`** в Antigravity (выключенный по умолчанию), включающий точные `auto_action.allowed_tools` для одобренных `auto_act`-наблюдателей, и параметр `platform` в `due()` для исключения дублирования event-триггеров на Codex/Claude.
10. **Совет про штатные email-уведомления** в `render_setup("codex")` как опциональный способ получить секундную задержку без скриптов.

### Оставлено на усмотрение разработчика (этап планирования)
- Точная файловая структура (например, выделение `src/core/watchers.ts` и вспомогательных валидаторов без дублирования).
- Подробный текст промптов внутри `render_setup` и `sidecar.json` (при сохранении всех ограничений `--watcher-mode`, Silence-on-Git, тихих часов и `can_auto_act`).
- Детали обновления `tests/template/bundle-and-workflow.test.ts` (количество скиллов `8 -> 9`, `EVENT_RE`) и `tests/assets/assets.test.ts`.
- Уточнение формата `sidecar.json` Antigravity (совмещение `display_name`/`workspace_uris`/`access_grants` с существующими тестами `tests/proactive/scheduler.test.ts`).
- Детали CLI-алиасов и человекочитаемого вывода `formatHuman` для `perry watchers`.
