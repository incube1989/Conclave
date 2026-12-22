# ARCH-003.1 · SourceCraft MCP Probe — Result

**Статус: `READY_FOR_LIVE_CHECK`** — стенд S6 подготовлен; S1–S5 `PASS` (13/13) на macOS arm64 (Node 24.22.0). S6 (живой `src do`) — `NOT RUN`, выполняет владелец.

| | |
|---|---|
| Задача | [`Tasks/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](../Tasks/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md) |
| Фаза | Integration Spike |
| Дата (UTC) | 2026-12-22 |
| Ветка | `spike/ARCH-003.1-sourcecraft-mcp` |
| Движок `src do` | **OpenCode** (подтверждён владельцем; CLI-проверкой — v2.0.27) |

## 1. Фактическое окружение

| Компонент | Значение |
|---|---|
| ОС | macOS Sonoma 14.7.6, `arm64` (Apple Silicon) |
| Node.js | v24.22.0 (`/Users/ivanpresnov/.node/bin/node`) |
| npm | 11.19.1 |
| SourceCraft CLI (`src`) | **0.0.136** (`/Users/ivanpresnov/sourcecraft/bin/src`) |
| OpenCode | **v2.0.27** (`/Users/ivanpresnov/Library/Application Support/sourcecraft/bin/opencode`) |
| OpenCode config dir (глобальный) | `/Users/ivanpresnov/Library/Application Support/sourcecraft/opencode` |
| TypeScript / @types/node | 5.9.3 / 24.19.5 (dev) |
| MCP SDK | не использовался (узкая проба; JSON-RPC без зависимостей) |

Подтверждено CLI-проверкой (без LLM): `src --version` = 0.0.136; `opencode --version` = v2.0.27; `src reference` → `src do <message> [flags]` — «Run OpenCode with a prompt in headless mode». Движок по умолчанию для `src do` — OpenCode (по свидетельству владельца + справке CLI). Установка зависимостей — только объявленные devDependencies по разрешению.

## 2. Созданные и изменённые файлы

Созданы:
- [`src/probe.ts`](../src/probe.ts) — stdio MCP-сервер, имя сервера `conclave`, один инструмент `brief`.
- [`src/journal.ts`](../src/journal.ts) — JSONL-журнал; сверка `session_id` + SHA-256(nonce), фильтры `profile` и `since`.
- [`scripts/verify.ts`](../scripts/verify.ts) — CLI сверки (`--profile`, `--since`, `--since-file`).
- [`test/probe.test.ts`](../test/probe.test.ts) — изолированные проверки S1–S5 (13 тестов).
- [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json) — переносимый шаблон OpenCode-конфигурации.
- `.conclave-local/s6-experiment/opencode.json` — **локальный** стенд S6 (вне Git).

Изменены: [`package.json`](../package.json), [`README.md`](../README.md), [`docs/PROJECT_STATUS.md`](../docs/PROJECT_STATUS.md). `Specs/`, `Tasks/` не изменялись.

## 3. Подтверждение конфигурации OpenCode

Формат MCP-конфигурации проверен локально (`opencode debug config` из каталога проекта, без LLM). OpenCode принимает проектный `opencode.json` и нормализует его:

```
"mcp": {
  "conclave": { "type": "local", "command": [ ... ], "environment": { ... }, "enabled": true }
}
→ mcp.servers.conclave { type: local, command: [...], environment: {...}, disabled: false }
```

- Ключ сервера — **`conclave`** (унифицировано). `command` — массив абсолютных путей. `environment` — объект строк. `type: "local"`.
- Проектный `opencode.json` обнаруживается при запуске из соответствующего каталога (проверено на временном каталоге и на стенде S6).

## 4. Стенд S6 (изолированный)

Каталог `.conclave-local/s6-experiment/` (игнорируется Git; глобальные настройки не затрагиваются):

```
.conclave-local/s6-experiment/
├── opencode.json          # проект: mcp.conclave (profile B, отдельный журнал)
└── journal/               # отдельный S6-журнал (пустой до запуска)
```

`opencode.json` (фактические абсолютные пути этого Mac):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "conclave": {
      "type": "local",
      "command": ["/Users/ivanpresnov/.node/bin/node", "/Users/ivanpresnov/Projects/Conclave/dist/src/probe.js"],
      "environment": {
        "CONCLAVE_PROFILE": "B",
        "CONCLAVE_JOURNAL_DIR": "/Users/ivanpresnov/Projects/Conclave/.conclave-local/s6-experiment/journal"
      },
      "enabled": true
    }
  }
}
```

## 5. Результаты проверок S1–S5

Команда: `npm test` (реальный дочерний процесс stdio, без LLM). Итог: **13/13 PASS**; `npm run typecheck` — OK, `npm run build` — OK.

| ID | Проверка | Результат |
|---|---|---|
| S1 | Чистый запуск из корня, нет сетевых вызовов моделей | **PASS** |
| S2 | Согласование версии, `tools/list` (один `brief`), `tools/call` → валидный JSON | **PASS** |
| S3 | Процессы A/B: свои профили и `session_id`; повтор сохраняет ID, меняет `nonce` | **PASS** |
| S4a–S4d | Отклонены: подмена `pid`, неизвестный инструмент, неверный профиль, изменённый `nonce`, чужой `session_id` | **PASS** |
| S4e | Сверка с `--profile`: чужой профиль → `profile_mismatch` | **PASS** |
| S4f | Сверка с `--since`: запись старше метки → `stale_record` | **PASS** |
| S5a–S5d | stdout только протокол; EOF завершает процесс; журнал игнорируется Git; путь с пробелами | **PASS** |

Дополнительно выполнен сквозной локальный сценарий сверки S6 (без `src do`): сброс журнала → метка старта → протокольный `brief` → `verify --profile B --since-file` → `{"ok":true,"reason":"match"}` (exit 0); с профилем A → `profile_mismatch`; с будущим `since` → `stale_record`. Сырой `nonce` в журнал не пишется — только SHA-256.

## 6. Инструкции для владельца: живой прогон S6

Абсолютные пути этого Mac: Node `/Users/ivanpresnov/.node/bin/node`; точка входа `/Users/ivanpresnov/Projects/Conclave/dist/src/probe.js`; сверка `/Users/ivanpresnov/Projects/Conclave/dist/scripts/verify.js`; `src` `/Users/ivanpresnov/sourcecraft/bin/src`.

**Шаг 0 — сборка (в корне проекта):**

```sh
cd /Users/ivanpresnov/Projects/Conclave && npm run build
```

**Шаг 1 — одна готовая команда запуска настоящего `src do`** (сброс журнала + метка старта + запуск из каталога стенда):

```sh
cd /Users/ivanpresnov/Projects/Conclave/.conclave-local/s6-experiment \
  && rm -f journal/probe.jsonl \
  && date -u +%Y-%m-%dT%H:%M:%SZ > journal/session-start.txt \
  && /Users/ivanpresnov/sourcecraft/bin/src do "Используй только инструмент brief MCP-сервера conclave. Вызови его один раз с пустым объектом. Верни полученный JSON без изменений. Если инструмент недоступен, верни MCP_UNAVAILABLE. Не выполняй команды, не читай файлы и не имитируй ответ."
```

**Шаг 2 — команда проверки результата** (из корня проекта; подставить `session_id` и `nonce` из ответа модели):

```sh
cd /Users/ivanpresnov/Projects/Conclave && node dist/scripts/verify.js \
  --dir .conclave-local/s6-experiment/journal \
  --profile B \
  --since-file .conclave-local/s6-experiment/journal/session-start.txt \
  --session <session_id> --nonce <nonce>
# либо, если модель вернула JSON целиком:
#   ... --json '<JSON модели>'  (вместо --session/--nonce)
```

**Шаг 3 — отключение экспериментальной конфигурации** (глобальные настройки SourceCraft/OpenCode не менялись):

```sh
rm -rf /Users/ivanpresnov/Projects/Conclave/.conclave-local/s6-experiment
```

Повторный запуск воспроизводится созданием стенда заново по шаблону [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json).

### Критерии PASS / FAIL для S6

| Итог | Условие |
|---|---|
| **PASS** | `verify` вернул `{"ok":true,"reason":"match"}` (exit 0) для пары `session_id` + `nonce` из ответа модели; в журнале `.conclave-local/s6-experiment/journal/probe.jsonl` есть запись `result:"ok"`, `profile:"B"`, с `ts` ≥ метки старта. В отчёте зафиксированы фактический движок (OpenCode) и версии. |
| **FAIL** | `verify` вернул `ok:false` (любая причина: `nonce_mismatch`, `profile_mismatch`, `stale_record`, `no_matching_record`), либо модель вернула `MCP_UNAVAILABLE` (инструмент не предложен серверу/клиенту), либо ответ модели не является ожидаемым JSON. |
| **BLOCKED/INCONCLUSIVE** | `src do` не стартовал или не загрузил MCP-сервер `conclave` по причинам конфигурации; зафиксировать вывод и версии, статус S6 не засчитывать. |

Не засчитывать за S6 прямой вызов Node, тестовый клиент, ручное чтение файла или успех интерактивного `src code`.

## 7. Ограничения

- **S6 не выполнялся** — это живое доказательство, которое даёт только владелец.
- **Windows — `NOT RUN`.** Код переносим (Node-скрипты, без `rm`/shell-глоба, `process.execPath`, `fileURLToPath`), но не проверялся.
- **MCP-совместимость частичная:** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; `protocolVersion 2024-11-05`. Полная совместимость MCP не заявляется; официальный SDK не применялся.
- **Обнаружение проектного конфига под обёрткой `src do`** подтверждено косвенно (OpenCode находит `opencode.json` из cwd; `src do` использует cwd как workspace). На живом прогоне S6 это подтвердится фактически.
- Профиль A/B — метки эксперимента; сверка `session_id`+`nonce` — диагностика пути вызова, не защита от агента с полным доступом к машине.
- Наблюдения S1–S5 валидны для macOS arm64 + Node 24.22.0.

## 8. Архитектурные замечания

1. **Имя MCP-сервера унифицировано на `conclave`** (serverInfo + ключ конфигурации + промпт).
2. **Профиль-конформанс S6:** сверка принимает `--profile B`; запись с иным профилем отклоняется (`profile_mismatch`).
3. **Исключён зачёт прошлой записи:** отдельный S6-журнал + сброс журнала и метка старта в команде запуска; сверка с `--since-file` игнорирует записи старше метки (`stale_record`).
4. **Изоляция:** стенд в `.conclave-local/s6-experiment/` (вне Git); глобальные профили SourceCraft/OpenCode не изменяются.
5. **Регрессия Node 24** в `npm test` исправлена ранее (глоб `dist/test/**/*.test.js`).
6. Следующий срез (обмен вопрос/ответ двух независимых клиентов через общую комнату) — отдельное ТЗ.

## 9. Следствие

Стенд готов, локальные проверки зелёные; S6 ожидает живого прогона владельцем. Статусы POC-02 и TC-02 не меняются (`NOT RUN`). Дополнительная функциональность не реализовывалась.
