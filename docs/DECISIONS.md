# DECISIONS · Журнал архитектурных решений (ADR)

> **R3 technical alignment:** [ответ Conclave](../Specs/DEMIURGE_R3_TECHNICAL_RESPONSE.md). R3-01/02/03/05/06/08/09 AGREE; R3-04/07 CHANGE with proposed durable guard/reservation; R3-10 OPEN. No product decisions reopened.

> **ADR-16–18:** [дополнение R3](../Specs/DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) имеет приоритет. PO принял ADR-16–18 Demiurge: Git JSON, автоматический export/restore, Cerberus самостоятельный владелец Queue, queue.create по профилю, dynamic declarative rules with hash lifecycle. Технические схемы и SQLite binding требуют согласования/проверки. Question.ignore отменён поздним ADR-10. D3 не выдан.

> **PO UX R1 (29.12.2026):** [ревизия](../Specs/UX_REVISION_R1.md) уточняет прежнюю модель. Технические детали предложены; D3 и Integration Spike без изменений.

Обновлено: 2026-12-21

> Источник истины по уже предложенным решениям — [`Specs/TECHNOLOGY_STACK.md`](../Specs/TECHNOLOGY_STACK.md) и [`Specs/ARCHITECTURE.md`](../Specs/ARCHITECTURE.md).
> Изменения требований и архитектуры проходят через владельца продукта. Не редактировать `Specs/` по своей инициативе.

## Индекс ADR

| ADR | Решение | Статус |
|---|---|---|
| ADR-01 | Один язык на границе браузера и агентов (TypeScript) | Предложено |
| ADR-02 | Транзакция вместо брокера (SQLite, один писатель) | Предложено |
| ADR-03 | Web UI и простой поток событий (HTTP + SSE) | Предложено |
| ADR-04 | Поставщик за узким адаптером (один путь MCP на среду) | Предложено |
| ADR-05 | Собственное ядро и точечные заимствования (не форк Beacon) | Предложено |
| ADR-06 | Зрелость стека и Mac с 8 ГБ (better-sqlite3, Node 26 LTS) | Предложено |

Полные тексты — в [`Specs/TECHNOLOGY_STACK.md`](../Specs/TECHNOLOGY_STACK.md).

## Шаблон нового ADR

```md
### ADR-NN · Краткое название

**Статус.** Предложено / Принято / Отклонено / Заменено (ADR-XX).
**Контекст.** Какая проблема и какие ограничения.
**Решение.** Что выбрано и границы.
**Альтернативы.** Что рассмотрено и почему отложено.
**Последствия.** Цена, риски, что пересмотреть и когда.
**Основание.** Ссылки на доказательства (POC, TC, отчёты).
```

## Решения, ожидающие владельца продукта

- D0 — направление, допустимая пара сред и пределы эксперимента.
- D2 — выбор собственного ядра.
- D3 — допуск к полноценной реализации.


## UX R1 — дополнение
Приняты PO: группы, taskRef, один owner рабочей группы, General без owner, @owner, FO организует команду через Runner, открытая история wid, group membership, подписки только human, Answer/Ignore, Queue/аватары в Demiurge, read-only не Business MVP, разделение модерации и предметной приёмки. CAS/grants/idempotency/bootstrap/ignore event/API — технические предложения, не разрешение реализации.
