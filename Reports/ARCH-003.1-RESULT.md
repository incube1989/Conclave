# ARCH-003.1 · SourceCraft MCP Probe — Result

**Статус: `ACCEPTED`** — принят системным архитектором 2026-12-22 после успешного живого прогона S6.

| | |
|---|---|
| Задача | [`Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](../Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md) |
| Фаза | Integration Spike |
| Дата (UTC) | 2026-12-22 |
| Ветка | `spike/ARCH-003.1-sourcecraft-mcp` |
| Движок `src do` | **OpenCode** (подтверждён; v2.0.27) |
| S6 (живой прогон) | **PASS** |

## 1. Фактическое окружение

| Компонент | Значение |
|---|---|
| ОС | macOS Sonoma 14.7.6, `arm64` (Apple Silicon) |
| Node.js | v24.22.0 (`/Users/ivanpresnov/.node/bin/node`) |
| npm | 11.19.1 |
| SourceCraft CLI (`src`) | **0.0.136** (`/Users/ivanpresnov/sourcecraft/bin/src`) |
| OpenCode | **2.0.27** (`/Users/ivanpresnov/Library/Application Support/sourcecraft/bin/opencode`) |
| OpenCode config dir (глобальный) | `/Users/ivanpresnov/Library/Application Support/sourcecraft/opencode` |
| TypeScript / @types/node | 5.9.3 / 24.19.5 (dev) |
| MCP SDK | не использовался (узкая проба; JSON-RPC без зависимостей) |

## 2. Созданные и изменённые файлы

Созданы:
- [`src/probe.ts`](../src/probe.ts) — stdio MCP-сервер, имя сервера `conclave`, один инструмент `brief`.
- [`src/journal.ts`](../src/journal.ts) — JSONL-журнал; сверка `session_id` + SHA-256(nonce), фильтры `profile` и `since` (числовое сравнение времени).
- [`scripts/verify.ts`](../scripts/verify.ts) — CLI сверки (`--profile`, `--since`, `--since-file`).
- [`test/probe.test.ts`](../test/probe.test.ts) — изолированные проверки S1–S5 (14 тестов, включая S4e/S4f/S4g).
- [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json) — переносимый шаблон OpenCode-конфигурации.
- `.conclave-local/s6-experiment/opencode.json` — **локальный** стенд S6 (вне Git).

Изменены: [`package.json`](../package.json), [`README.md`](../README.md), [`docs/PROJECT_STATUS.md`](../docs/PROJECT_STATUS.md). `Specs/`, `Tasks/` не изменялись.

## 3. Подтверждение конфигурации OpenCode

Проверено локально (`opencode debug config` из каталога проекта, без LLM). OpenCode принимает проектный `opencode.json` и нормализует:

```
"mcp": { "conclave": { "type": "local", "command": [...], "environment": {...}, "enabled": true } }
→ mcp.servers.conclave { type: local, command: [...], environment: {...}, disabled: false }
```

Ключ сервера — **`conclave`**; `command` — массив абсолютных путей; `environment` — объект строк; `type: "local"`.

## 4. Стенд S6 (изолированный)

`.conclave-local/s6-experiment/` (вне Git; глобальные настройки не затрагиваются): `opencode.json` (`mcp.conclave`, профиль B, отдельный журнал) и `journal/`. Шаблон — [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json).

## 5. Результаты проверок S1–S5

`npm run typecheck` OK, `npm run build` OK, `npm test` — **14/14 PASS** (реальный дочерний процесс stdio, без LLM).

| ID | Проверка | Результат |
|---|---|---|
| S1 | Чистый запуск из корня, нет сетевых вызовов моделей | **PASS** |
| S2 | Согласование версии, `tools/list` (один `brief`), `tools/call` → валидный JSON | **PASS** |
| S3 | Процессы A/B: свои профили и `session_id`; повтор сохраняет ID, меняет `nonce` | **PASS** |
| S4a–S4d | Отклонены: подмена `pid`, неизвестный инструмент, неверный профиль, изменённый `nonce`, чужой `session_id` | **PASS** |
| S4e | Сверка с `--profile`: чужой профиль → `profile_mismatch` | **PASS** |
| S4f | Сверка с `--since`: запись старше метки → `stale_record` | **PASS** |
| S4g | Сравнение меток числовое (секунды/миллисекунды) | **PASS** |
| S5a–S5d | stdout только протокол; EOF завершает процесс; журнал игнорируется Git; путь с пробелами | **PASS** |

## 6. Живой прогон S6 — PASS

| Параметр | Значение |
|---|---|
| Дата | 2026-12-22 |
| SourceCraft CLI | 0.0.136 |
| OpenCode | 2.0.27 |
| Платформа | macOS Apple Silicon |
| Профиль / роль | B / Architect |
| Вызов | `tools.conclave.brief({})` |
| Время выполнения | 6.6 s |
| Токены | input 7236, output 190 |
| `verify` | `ok=true`, `reason=match` |
| Независимая сверка SHA-256 архитектором | успешна |
| **Результат** | **PASS** |

PASS относится к комбинации macOS arm64 + `src` 0.0.136 + OpenCode 2.0.27 + профиль B. Успешный S6 **не закрывает** POC-02, TC-02, wake, resume и нативных субагентов.

## 7. Исправление сравнения меток времени в `verify`

- **Проблема:** метки сравнивались как строки ISO. Метка старта пишется с точностью до секунд (`…:16Z`), а запись журнала — с миллисекундами (`…:16.049Z`). При лексикографическом сравнении `'.'` < `'Z'`, поэтому запись в ту же секунду ошибочно считалась устаревшей (`stale_record`).
- **Исправление:** в [`src/journal.ts`](../src/journal.ts) время сравнивается числово через `Date.parse` (миллисекунды), только когда обе метки корректны.
- **Регрессия:** добавлен тест S4g (запись с мс + метка с с; и наоборот) — подтверждает, что записи в пределах допустимого интервала не отбрасываются, а реально более старые — отбрасываются.

## 8. Ограничения

- **Windows — `NOT RUN`.** Код переносим (Node-скрипты, без `rm`/shell-глоба, `process.execPath`, `fileURLToPath`), но не проверялся.
- **MCP-совместимость частичная:** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; `protocolVersion 2024-11-05`. Полная совместимость MCP не заявляется; официальный SDK не применялся.
- Профиль A/B — метки эксперимента; сверка `session_id`+`nonce` — диагностика пути вызова, не защита от агента с полным доступом к машине.
- Наблюдения S1–S6 валидны для macOS arm64 + Node 24.22.0 + `src` 0.0.136 + OpenCode 2.0.27.

## 9. Архитектурные замечания

1. **Имя MCP-сервера унифицировано на `conclave`** (serverInfo + ключ конфигурации + промпт).
2. **Профиль-конформанс S6:** `--profile B`; иной профиль → `profile_mismatch`.
3. **Исключён зачёт прошлой записи:** отдельный S6-журнал + сброс журнала и метка старта; сверка с `--since-file` игнорирует записи старше метки.
4. **Корректное сравнение времени** (числовое, не строковое).
5. **Изоляция:** стенд в `.conclave-local/s6-experiment/` (вне Git); глобальные профили SourceCraft/OpenCode не изменяются.
6. **Регрессия Node 24** в `npm test` исправлена ранее (глоб `dist/test/**/*.test.js`).
7. Следующий срез (обмен вопрос/ответ двух независимых клиентов через общую комнату) — отдельное ТЗ.

## 10. Следствие

Срез принят (`ACCEPTED`). S6 подтвердил, что отдельный запуск SourceCraft OpenCode через `src do` способен вызвать внешний MCP-инструмент `brief` в этом проекте. POC-02 и TC-02 не закрываются и остаются `NOT RUN`. Дополнительная функциональность не реализовывалась.
