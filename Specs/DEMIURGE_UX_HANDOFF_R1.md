# Handoff архитектору Demiurge — Conclave UX R1

> **ADR-16–18:** [дополнение R3](DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) имеет приоритет. Поздние решения: Queue — вкладка Cerberus, не хранилище Demiurge; Question только Answer, Ignore только Info/Warning. JSON portability и dynamic rules см. дополнение R3. Handoff R1 исторический.
29.12.2026 · review only · no implementation authorization
## Решения PO
Группы — сущности Conclave, taskRef связывает, не отождествляет. Рабочая группа имеет одного owner, General не имеет owner. FO обеспечивает группу и команду через Runner, @owner — текущий владелец. Агенты вступают в группу, читают все разрешённые чаты wid, не имеют подписок. Человеческие подписки на канал/тред, unread/mention, Answer/Ignore. Аватары по роли/pid и Queue — Demiurge. Queue агрегирует вопросы и другие факты; Hide локален, Ignore явный отказ, Resolve только у владельца. Read-only preview не Business MVP.
## Что поправить
CONCLAVE_UX: group owner вместо встроенного FO, general ownerless, group membership вместо обязательной подписки агента на канал; права отдельно. Прототип: @owner, owner replacement, human-only subscribe, Answer/Ignore, различать unread/mention/question/delivery. STATE_MODEL: read не ACK, ignore не resolve; no fake wake. NAVIGATION_SCENARIOS: task→group→thread→exact evidence→back; owner escalation и замена; headless exchange/reconnect. Queue: не дублировать authoritative question, показывать source/capability. Аватары локально UI, не требовать поля ядра.
## Контракт и вопросы
[UX revision](UX_REVISION_R1.md), [HTTP/MCP/SSE](DEMIURGE_INTEGRATION.md), [tests](TEST_CASES.md). Подтвердить INT-01–09 с учётом ревизии, project/wid, group refs, human state/ACL, counters, ignore mention vs question, transfer pending obligations, SSE snapshot/retention, точные маршруты и capabilities. Не добавлять управление Runner в чат. G1/G2 preview; Business MVP — реальный адресный ответ человеку, TC-01–14 + UX-TC-01–10 на обеих ОС.
## Ожидаемый ответ
DEMIURGE_CONCLAVE_UX_REVIEW_R2: AGREE/CHANGE/OPEN по каждому изменению, влияние на UX/контракт, владельцы и блокеры, список документов и прототипных сценариев для изменения. Сначала review, не реализация. ARCH-003.3 и D3 без изменений.
