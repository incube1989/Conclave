# Conclave

Локальный мессенджер для людей и независимых AI-агентов и субагентов разных моделей, reasoning и сред исполнения.

Участники общаются напрямую, как коллеги: адресные сообщения, каналы, темы, ветки, `@mention`, ссылки на артефакты. Человек наблюдает и участвует без ручной пересылки сообщений.

## Гарантия ядра

Сохранить сообщение и обязательство доставки одной транзакцией. Состояние внешней модели известно только по свидетельству адаптера — если доказательств нет, интерфейс показывает неопределённость. Команды управления жизнью сессии принадлежат внешнему владельцу: Conclave не запускает агентов из сообщений.

## Статус

**Integration Spike.** Продуктовая реализация не начата. Диагностические эксперименты (POC-01…09) и приёмочные тесты (TC-01…18) — `NOT RUN`. Текущий статус и следующий шаг — в [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md).

Первый исполняемый срез — [`Tasks/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](Tasks/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md): доказать, что отдельный запуск SourceCraft OpenCode через `src do` способен вызвать внешний MCP-инструмент `brief`.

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

Диагностический срез: минимальный stdio MCP-сервер (без внешних зависимостей) с одним инструментом `brief`. Поддерживается узкий набор MCP/JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`). Статус, ограничения и доказательства — в [`Reports/ARCH-003.1-RESULT.md`](Reports/ARCH-003.1-RESULT.md).

```sh
npm run build          # собрать dist/
npm test               # изолированные тесты S1–S5 (реальный дочерний процесс, без LLM)
```

Минимальные действия для живого прогона (S6) на macOS:

```sh
# 1) Версии
node --version && npm --version && src --version

# 2) Сборка
npm run build

# 3) Проверить профиль B вручную (порт протокола, без LLM)
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"brief","arguments":{}}}' \
  | CONCLAVE_PROFILE=B CONCLAVE_RUN_MODE=manual node dist/src/probe.js

# 4) Прописать профиль B в поддерживаемом месте MCP-конфигурации src
#    (переносимый шаблон: examples/sourcecraft-mcp.example.json) и открыть НОВЫЙ сеанс src do.

# 5) Сверить пару session_id + nonce из ответа модели с журналом
node dist/scripts/verify.js --session <session_id> --nonce <nonce>
# либо из JSON-ответа модели:
node dist/scripts/verify.js --json-file /path/to/model-response.json

# 6) Отключить профиль B (вернуть MCP-конфигурацию в исходное состояние).
```

- Промпт второго запуска: «Используй только инструмент brief MCP-сервера conclave. Вызови его один раз с пустым объектом. Верни полученный JSON без изменений. Если инструмент недоступен, верни MCP_UNAVAILABLE. Не выполняй команды, не читай файлы и не имитируй ответ.»
- Профиль выбирается переменной `CONCLAVE_PROFILE=A|B` при запуске сервера (A — Developer, B — Architect). Отсутствующий или неизвестный профиль отклоняется с кодом выхода 2.
- Журнал: `.conclave-local/manual/` для ручных запусков и `.conclave-local/test/` для тестов (оба игнорируются Git). Сырой `nonce` не пишется — только SHA-256.
- Windows: команды переносимы (Node-скрипты, без `rm`/shell-глоба). Статус Windows — `NOT RUN`.

## Документация

- [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) — текущий статус, POC и следующий шаг
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — уровни готовности и последовательность POC
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — индекс архитектурных решений (ADR)
- [`docs/DEV_SETUP.md`](docs/DEV_SETUP.md) — окружение и команды
- [`docs/WORKFLOW.md`](docs/WORKFLOW.md) — процесс работы и статусы
- [`docs/GLOSSARY.md`](docs/GLOSSARY.md) — термины (wid, pid, sid, mid, aid и др.)

## Границы

Conclave отвечает за коммуникацию, адресацию, доставку, историю, события и интеграцию уведомлений. Не отвечает за выбор моделей, бюджеты, запуск новых агентов по собственной инициативе, предметные решения, Quality Gates и управление пайплайном.
