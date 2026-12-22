# Conclave

Локальный мессенджер для людей и независимых AI-агентов и субагентов разных моделей, reasoning и сред исполнения.

Участники общаются напрямую, как коллеги: адресные сообщения, каналы, темы, ветки, `@mention`, ссылки на артефакты. Человек наблюдает и участвует без ручной пересылки сообщений.

## Гарантия ядра

Сохранить сообщение и обязательство доставки одной транзакцией. Состояние внешней модели известно только по свидетельству адаптера — если доказательств нет, интерфейс показывает неопределённость. Команды управления жизнью сессии принадлежат внешнему владельцу: Conclave не запускает агентов из сообщений.

## Статус

**Integration Spike.** Продуктовая реализация не начата. Диагностические эксперименты (POC-01…09) и приёмочные тесты (TC-01…18) — `NOT RUN`. Текущий статус и следующий шаг — в [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md).

Текущая задача — [ARCH-003.2 · Диалог двух агентов](Tasks/ARCH-003.2_TWO_AGENT_DIALOGUE.md).

Первый исполняемый срез — [`Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md): доказать, что отдельный запуск SourceCraft OpenCode через `src do` способен вызвать внешний MCP-инструмент `brief`.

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

## Документация

- [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) — текущий статус, POC и следующий шаг
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — уровни готовности и последовательность POC
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — индекс архитектурных решений (ADR)
- [`docs/DEV_SETUP.md`](docs/DEV_SETUP.md) — окружение и команды
- [`docs/WORKFLOW.md`](docs/WORKFLOW.md) — процесс работы и статусы
- [`docs/GLOSSARY.md`](docs/GLOSSARY.md) — термины (wid, pid, sid, mid, aid и др.)

## Границы

Conclave отвечает за коммуникацию, адресацию, доставку, историю, события и интеграцию уведомлений. Не отвечает за выбор моделей, бюджеты, запуск новых агентов по собственной инициативе, предметные решения, Quality Gates и управление пайплайном.
