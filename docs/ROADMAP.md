# ROADMAP · Дорожная карта Conclave

> **R3 technical alignment:** [ответ Conclave](../Specs/DEMIURGE_R3_TECHNICAL_RESPONSE.md). R3 technical alignment: coordinated seal/recovery, original-key reconciliation, three Answer paths, explicit assignment, TT purge guard. Physical purge and privileged profile actions gated by joint contracts. R3-TC-01–07 after D3.

> **ADR-16–18:** [дополнение R3](../Specs/DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) имеет приоритет. После D3: JSON portability (ADR-16), независимый Cerberus/Queue/profile enforcement (ADR-17), dynamic rule registration (ADR-18). ADR-TC-01–08 и Q-11–16 в совместной приёмке. Текущий Integration Spike неизменен.

> **PO UX R1 (29.12.2026):** [ревизия](../Specs/UX_REVISION_R1.md) уточняет прежнюю модель. Технические детали предложены; D3 и Integration Spike без изменений.

> **Решение PO 23.12.2026:** отдельный полноценный UI исключён. A6 — API snapshot/history/SSE и контрактные тесты; UI A6/C1–C4 — модуль Demiurge. После D3 добавить refs и обратный поиск, совместную приёмку и независимость от UI. Текущий Spike не расширяется. См. [DEMIURGE_INTEGRATION.md](../Specs/DEMIURGE_INTEGRATION.md).


Обновлено: 2026-12-21 · Источник истины: [`Specs/IMPLEMENTATION_PLAN.md`](../Specs/IMPLEMENTATION_PLAN.md) и [`Specs/POC_PLAN.md`](../Specs/POC_PLAN.md)

## 1. Уровни готовности

Переход между уровнями не присваивает `PASS` следующей ступени.

### Integration Spike (текущий)

- **Состав:** одноразовый loopback MCP, два разных допуска, одна комната, `brief`/`send`/`inbox`/`ack`, журнал с nonce, контроль остановки. Первые пробы — в памяти; для отказов (POC-09) — временная дисковая БД.
- **Окончание:** POC-01/02/03 на macOS и Windows дают воспроизводимый профиль либо документированный блокер.
- **За пределами:** продуктовый UI, установщик, общий архив, аналитика, управление командой.

### First Useful Version (после D3)

- **Состав:** A1–A6, B1–B4, ручной мастер C2 и базовое членство C1; одна группа с ветками; чтение всеми участниками пространства; отдельные pid; журнал; SQLite; ACL; пауза и восстановление.
- **Окончание:** человек подключает двух реальных специалистов на macOS, видит обсуждение, получает адресный ответ без переноса текста, останавливает цикл и восстанавливает историю. На Windows — сборка и основной обмен.

### Business MVP

- **Состав:** все A–C и R1; полные BR-01…13; безопасные ссылки; рабочие пространства; MCP и UI; права и журнал; подтверждения и остановка.
- **Окончание:** TC-01…14 на macOS Apple Silicon и нативной Windows.

## 2. Порядок POC

Из [`Specs/POC_PLAN.md`](../Specs/POC_PLAN.md). Внутри каждого этапа — сначала macOS (M), затем Windows (W).

1. Нулевой шаг: версии и способы подключения без генерации.
2. Кратчайшая проверка Sourcecraft (Q-05): `src do` с OpenCode.
3. POC-01 → POC-02 → POC-03 → POC-09.
4. POC-04 (сразу после 03, если wake зависит от resume) → 05 → 06 → 07 → 08.

## 3. Вехи решений

| Веха | Содержание |
|---|---|
| D0 | Согласовать направление, допустимую пару сред и пределы эксперимента |
| D1 | POC-01/02/03 на M и W; зафиксировать профиль или конкретный отказ |
| D2 | Выбор собственного ядра (рекомендация ARCH-002); остаются POC-09 и TC-11 |
| D3 | Уточнить ADR и согласовать полноценную реализацию |

## 4. Срезы реализации после D3

A1 (пакет и процесс) → A2 (миграция, workspace/pid/sid/grant) → A3 (канал, send, reply) → A4 (MCP-инструменты) → A5 (адаптеры) → A6 (API ветки, UI в Demiurge) → B1–B4 (адресация, лимиты, wake, восстановление) → C1–C4 (каналы, UI, ссылки, журнал) → R1 (чистая установка и релизная проверка).

Детали и условия завершения каждого среза — в [`Specs/IMPLEMENTATION_PLAN.md`](../Specs/IMPLEMENTATION_PLAN.md).


## UX R1 — дополнение
После D3 включить группы, owner/@owner, group membership, human-only subscriptions/read cursor, Answer/Ignore и предметные API для Queue в существующие A–C срезы. Business MVP требует реальный адресный ответ человеку и UX-TC-01–10 дополнительно к TC-01–14. First Useful Version не заменяется read-only preview. ARCH-003.3 и gate неизменны.
