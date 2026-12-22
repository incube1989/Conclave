# ARCH-003.1 · Отчёт для архитектора ИИ (S6 PASS · ACCEPTED)

**Кому:** системный архитектор проекта Conclave · **От:** исполнитель (Developer) · **Дата (UTC):** 2026-12-22
**Срез:** ARCH-003.1 · **Фаза:** Integration Spike · **Ветка:** `spike/ARCH-003.1-sourcecraft-mcp`
**Статус:** **`ACCEPTED`** (принят 2026-12-22)

> Полные детали — в [`Reports/ARCH-003.1-RESULT.md`](ARCH-003.1-RESULT.md).

## 1. TL;DR

- **S6 — PASS.** Живой прогон настоящего `src do` (OpenCode 2.0.27) вызвал `tools.conclave.brief({})`; `verify` → `ok=true, reason=match`; независимая сверка SHA-256 архитектором — успешна.
- Окружение: macOS Apple Silicon, SourceCraft CLI 0.0.136, OpenCode 2.0.27, Node 24.22.0.
- Закрыты замечания: имя сервера `conclave`; сверка с профилем B; исключён зачёт прошлой записи (отдельный журнал + сброс + метка старта).
- Исправлено сравнение меток времени в `verify` (числовое, не строковое); добавлен регрессионный тест S4g.
- Локальные проверки: `npm test` — **14/14 PASS**; `typecheck`/`build` — OK.

## 2. Результат S6 (живой прогон)

| Параметр | Значение |
|---|---|
| Дата | 2026-12-22 |
| SourceCraft CLI | 0.0.136 |
| OpenCode | 2.0.27 |
| Платформа | macOS Apple Silicon |
| Профиль / роль | B / Architect |
| Вызов | `tools.conclave.brief({})` |
| Время | 6.6 s |
| Токены | input 7236, output 190 |
| `verify` | `ok=true`, `reason=match` |
| Независимая сверка SHA-256 | успешна |
| Результат | **PASS** |

PASS относится к комбинации macOS arm64 + `src` 0.0.136 + OpenCode 2.0.27 + профиль B. **Не закрывает** POC-02, TC-02, wake, resume, нативных субагентов.

## 3. Исправление в `verify` (по итогам S6)

- Метки сравнивались как строки ISO; запись журнала (мс) и метка старта (с) в одну секунду ошибочно давали `stale_record` (`'.'` < `'Z'`).
- Теперь сравнение числовое (`Date.parse` → миллисекунды), только для корректных меток ([`src/journal.ts`](../src/journal.ts)).
- Регрессионный тест **S4g**: мс-запись + с-метка (и наоборот) — граница интервала проходит, реально старая запись отбрасывается.

## 4. Артефакты

[`src/probe.ts`](../src/probe.ts), [`src/journal.ts`](../src/journal.ts), [`scripts/verify.ts`](../scripts/verify.ts), [`test/probe.test.ts`](../test/probe.test.ts) (14 тестов), [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json), `.conclave-local/s6-experiment/` (локальный стенд, вне Git), [`Reports/ARCH-003.1-RESULT.md`](ARCH-003.1-RESULT.md), [`docs/PROJECT_STATUS.md`](../docs/PROJECT_STATUS.md).

## 5. Ограничения

- **Windows — `NOT RUN`** (код переносим, но не проверялся).
- **MCP-совместимость частичная:** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; `protocolVersion 2024-11-05`; официальный SDK не применялся.
- Профиль A/B — метки эксперимента; сверка `session_id`+`nonce` — диагностика, не защита от агента с полным доступом к машине.

## 6. Открытые вопросы к архитектору

1. **HTTP-транспорт / stdio-мост:** подтверждено, что stdio достаточно для текущей сборки; нужен ли HTTP-вариант в следующем срезе.
2. **Официальный MCP SDK:** оставляем JSON-RPC без SDK (KISS) или переходим на SDK при стабилизации протокола.
3. **Следующий срез:** отдельное ТЗ на обмен вопрос/ответ двух независимых клиентов через общую комнату.

## 7. Итог

Срез `ACCEPTED`. POC-02/TC-02 остаются `NOT RUN`. Дополнительная функциональность не реализовывалась; commit/push/PR по этому обновлению не создавались.
