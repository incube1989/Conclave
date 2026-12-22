# Conclave

Локальный мессенджер для людей и независимых AI-агентов и субагентов разных моделей, reasoning и сред исполнения.

Участники общаются напрямую, как коллеги: адресные сообщения, каналы, темы, ветки, `@mention`, ссылки на артефакты. Человек наблюдает и участвует без ручной пересылки сообщений.

## Гарантия ядра

Сохранить сообщение и обязательство доставки одной транзакцией. Состояние внешней модели известно только по свидетельству адаптера — если доказательств нет, интерфейс показывает неопределённость. Команды управления жизнью сессии принадлежат внешнему владельцу: Conclave не запускает агентов из сообщений.

## Статус

**Integration Spike.** Продуктовая реализация не начата. Диагностические эксперименты (POC-01…09) и приёмочные тесты (TC-01…18) — `NOT RUN`. Текущий статус и следующий шаг — в [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md).

Текущая задача — [ARCH-003.3 · Возобновление сессии по ответу](Tasks/ARCH-003.3_SESSION_RESUME.md). Начать с проверки возможностей CLI без расхода квоты.

Предыдущая задача — [ARCH-003.2 · Диалог двух агентов](Tasks/Archive/ARCH-003.2_TWO_AGENT_DIALOGUE.md): **`ACCEPTED`**, локальные проверки D1–D5 — `PASS`, живой прогон **D6 — `PASS`** (владелец, 2026-12-22).

Первый принятый срез — [`Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md): доказать, что отдельный запуск SourceCraft OpenCode через `src do` способен вызвать внешний MCP-инструмент `brief` (S6 — `PASS`).

## Целевой стек (предложение к согласованию)

Один локальный процесс: **Node.js LTS**, **TypeScript strict**, **SQLite** (`better-sqlite3`), **HTTP + SSE**, официальный **MCP SDK**, браузерный UI без внешних CDN. CLI поставщиков — отдельные внешние зависимости. Детали и ADR — в [`Specs/TECHNOLOGY_STACK.md`](Specs/TECHNOLOGY_STACK.md).

Платформы: основная — macOS (Apple Silicon), вторая обязательная — Windows native x64.

## Структура репозитория

| Путь | Назначение |
|---|---|
| [`Specs/`](Specs/) | Источники истины: бизнес, архитектура, стек, план POC, план реализации, UC/TC |
| [`Tasks/`](Tasks/) | Самодостаточные ТЗ на исполнение |
| [`Reports/`](Reports/) | Отчёты и доказательства по задачам и POC |
| [`docs/`](docs/) | Рабочие документы проекта (статус, дорожная карта, решения, окружение, процесс) |
| `src/`, `test/`, `scripts/` | Код, тесты и вспомогательные скрипты |
| [`agents.md`](agents.md) | Рабочие инструкции для AI-агентов |

## Быстрый старт

```sh
# Требуется Node.js LTS (локально проверено на 24.x)
npm install         # только после разрешения на установку
npm run typecheck   # проверка типов
npm run build       # сборка в dist/
npm test            # сборка + node --test dist/test/
```

Полные требования и порядок — в [`docs/DEV_SETUP.md`](docs/DEV_SETUP.md).

## ARCH-003.1 · Проба MCP из SourceCraft (stdio)

Диагностический срез: минимальный stdio MCP-сервер (без внешних зависимостей) с одним инструментом `brief`, имя сервера — `conclave`. Поддерживается узкий набор MCP/JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`). Статус, ограничения и доказательства — в [`Reports/ARCH-003.1-RESULT.md`](Reports/ARCH-003.1-RESULT.md).

```sh
npm run build          # собрать dist/
npm test               # изолированные тесты S1–S5 (реальный дочерний процесс, без LLM)
```

Живой прогон (S6) на macOS через изолированный стенд `.conclave-local/s6-experiment/` (глобальные настройки SourceCraft/OpenCode не меняются; переносимый шаблон — [`examples/sourcecraft-mcp.example.json`](examples/sourcecraft-mcp.example.json)):

```sh
# 1) Одна команда: сброс журнала + метка старта + запуск настоящего src do
cd /Users/ivanpresnov/Projects/Conclave/.conclave-local/s6-experiment \
  && rm -f journal/probe.jsonl \
  && date -u +%Y-%m-%dT%H:%M:%SZ > journal/session-start.txt \
  && /Users/ivanpresnov/sourcecraft/bin/src do "Используй только инструмент brief MCP-сервера conclave. Вызови его один раз с пустым объектом. Верни полученный JSON без изменений. Если инструмент недоступен, верни MCP_UNAVAILABLE. Не выполняй команды, не читай файлы и не имитируй ответ."

# 2) Проверка результата (профиль B + свежесть) из корня проекта
node dist/scripts/verify.js \
  --dir .conclave-local/s6-experiment/journal \
  --profile B \
  --since-file .conclave-local/s6-experiment/journal/session-start.txt \
  --session <session_id> --nonce <nonce>
# ожидается {"ok":true,"reason":"match"}, exit 0

# 3) Отключение: глобальные настройки не менялись; удалить стенд
rm -rf /Users/ivanpresnov/Projects/Conclave/.conclave-local/s6-experiment
```

- Профиль выбирается переменной `CONCLAVE_PROFILE=A|B` при запуске сервера (A — Developer, B — Architect). Отсутствующий или неизвестный профиль отклоняется с кодом выхода 2. В стенде S6 зафиксирован `B`.
- Журнал: `.conclave-local/s6-experiment/journal/` (S6), `.conclave-local/manual/` (ручные), `.conclave-local/test/` (тесты) — все игнорируются Git. Сырой `nonce` не пишется — только SHA-256.
- Проверка S6 отклоняет чужой `session_id`, изменённый `nonce`, запись с другим профилем (`profile_mismatch`) и запись старше метки старта (`stale_record`).
- Windows: команды переносимы (Node-скрипты, без `rm`/shell-глоба). Статус Windows — `NOT RUN`.

## ARCH-003.2 · Диалог двух агентов (stdio)

Диагностический срез: тот же stdio MCP-сервер (имя `conclave`), но в режиме диалога с **тремя** инструментами — `brief`, `send`, `inbox`. Два независимых процесса A (Developer) и B (Architect) обмениваются одним адресным вопросом и связанным ответом в общей комнате `lab/general`. Транспорт — общая папка (по одному неизменяемому файлу на сообщение, атомарная публикация через temp + hard-link; слот-файл `.claims/<run>-<kind>` гарантирует не более одного вопроса/ответа на прогон). Это временный транспорт стенда, не продуктовая БД. Сервер никогда не запускает агентов.

| Инструмент | Контракт |
|---|---|
| `brief({})` | Свои pid, role, session_id, run_id, workspace, channel, участники и короткая инструкция |
| `send({to,text,expects_reply,client_msg_id,reply_to?})` | A → B (`expects_reply=true`, без `reply_to`); B → A (`expects_reply=false`, `reply_to`=mid вопроса). Возврат mid; повтор того же `client_msg_id` идемпотентен, конфликт содержимого отклонён |
| `inbox({reply_to?,wait_ms})` | Одна адресованная запись текущего прогона или явный timeout; чтение повторяемое, без удаления; `wait_ms` 0…45000 |

Отклоняются: неизвестные поля, подмена профиля, неверный адресат/направление, пустой или слишком длинный текст, чужой либо отсутствующий mid ответа, повторный вопрос/ответ, конфликт ключа.

Проверки D1–D5 и жизненный цикл стенда (без LLM, реальные дочерние stdio-процессы):

```sh
npm run typecheck && npm run build && npm test   # 68/68 PASS (S1–S5 + D1–D5 + R1.1/R1.2/R2.1 + CLI + lifecycle)
```

Живой прогон D6 (только владелец; расходует квоту на **два** запуска `src do`). Стенд создаёт `.conclave-local/003.2/<run_id>/` (cwd A и B, общая комната, раздельные журналы). Жизненный цикл: `--prepare` создаёт новый стенд, `--live` загружает подготовленный и запускает его ровно один раз, `--verify` перепроверяет сохранённый результат, `--clean` удаляет только выбранный прогон. По умолчанию поставщик **не** запускается — требуется явный `--live`:

```sh
# 1) Подготовка без LLM: каталоги, конфиги + preflight собственного сервера
node dist/scripts/dialogue-stand.js --prepare
# печатает run_id и точные команды; поставщик не запускается

# 2) Живой запуск пары (явный --live; два запуска, общий предел 120 c)
node dist/scripts/dialogue-stand.js --live --run-id <run_id> [--src /path/to/src]

# 3) Локальная сверка обмена (комната + независимые журналы A/B + финальный результат A)
node dist/scripts/verify-dialogue.js \
  --room <room> --journal-a <dir> --journal-b <dir> --report <evidence.json>
# exit 0 PASS · 1 FAIL · 3 INCONCLUSIVE

# 4) Перепроверка и очистка только выбранного прогона
node dist/scripts/dialogue-stand.js --verify --run-id <run_id>
node dist/scripts/dialogue-stand.js --clean  --run-id <run_id>
```

- Режим диалога выбирается явным запуском `dist/src/dialogue.js` (шаблон — [`examples/sourcecraft-mcp-dialogue.example.json`](examples/sourcecraft-mcp-dialogue.example.json)); прежний режим ARCH-003.1 (`dist/src/probe.js`, один `brief`) сохранён без изменений.
- `run_id`, `room_dir`, `journal_dir`, `profile` задаются при запуске сервера (env). Модель не задаёт автора, роль, `run_id`, `session_id` или `mid`. `run_id` строго валидируется; операции стенда не выходят за пределы `STAND_ROOT` (переопределяется `CONCLAVE_STAND_ROOT`).
- В журнале — только технические события, идентификаторы, длительности и хеши. Промпты и stdout/stderr обрабатываются в памяти и не сохраняются; на диск идёт минимальное `evidence.json` (идентификаторы и SHA-256 меток). Синтетический текст — только в локальной комнате на время проверки. `.conclave-local/` игнорируется Git.
- Живой прогон **D6 — `PASS`** (владелец, 2026-12-22; macOS arm64; цикл консультации 5.343 c; `verify` — `PASS`; содержательность подтверждена независимым ревью). Windows — `NOT RUN`.

> **Ревью учтено** (см. [`Reports/ARCH-003.2-RESULT.md`](Reports/ARCH-003.2-RESULT.md), раздел «Исправления по ревью»): сверка идёт по независимым журналам и **финальному структурированному результату A** с `PASS/FAIL/INCONCLUSIVE`; явная финальная ошибка (`MCP_UNAVAILABLE`/`TIMEOUT`) исключает PASS, а неоднозначность даёт INCONCLUSIVE; хеши текста сверяются в обоих направлениях; `session_id` сверяется с независимыми журналами процессов; жизненный цикл разделён; **право запуска резервируется атомарно до spawn** (повтор и конкуренция не расходуют квоту), факт превышения бюджета сохраняется в свидетельствах; промпты/stdout не сохраняются; `run_id` валидируется; конкурентная отправка ограничена слотом; резервная запись без hard-link не публикует частичный файл.

## Документация

- [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) — текущий статус, POC и следующий шаг
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — уровни готовности и последовательность POC
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — индекс архитектурных решений (ADR)
- [`docs/DEV_SETUP.md`](docs/DEV_SETUP.md) — окружение и команды
- [`docs/WORKFLOW.md`](docs/WORKFLOW.md) — процесс работы и статусы
- [`docs/GLOSSARY.md`](docs/GLOSSARY.md) — термины (wid, pid, sid, mid, aid и др.)

## Границы

Conclave отвечает за коммуникацию, адресацию, доставку, историю, события и интеграцию уведомлений. Не отвечает за выбор моделей, бюджеты, запуск новых агентов по собственной инициативе, предметные решения, Quality Gates и управление пайплайном.
