# Conclave × Demiurge — уточнение целевой архитектуры

> **R3 technical alignment (29.12.2026):** [ответ Conclave](DEMIURGE_R3_TECHNICAL_RESPONSE.md) уточняет прежние технические контракты; D3 не выдан.

> **Актуализация PO ADR-16–18 (29.12.2026):** [дополнение R3](DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) имеет приоритет над прежними предложениями хранения, Queue, Ignore и мониторинга. D3 не выдан.

> **PO UX R1 (29.12.2026):** [ревизия](UX_REVISION_R1.md) уточняет и при конфликте заменяет прежнюю модель групп, членства и подписок. Технические детали предложены; D3 и Integration Spike без изменений.

23.12.2026 · Решение PO: UI только в Demiurge. Контракты ниже PROPOSED, не разрешение реализации.

Источники: [R1](https://drive.google.com/open?id=14q6gWqb2f03XHdFFXV5kch4BjNZPxmG8), [R2](https://drive.google.com/open?id=1VhRX8Kayt7-enJJ8Vc6buZxfJrdHtmVE), [R3](https://drive.google.com/open?id=1a0w3hgdQARUDGX_lKDSy7dLNCByySfYJ), [архитектура Demiurge](https://drive.google.com/open?id=1bPTUlQvaekhq5zKWjf_BgcnG1P_fxIl8), [интеграционный план](https://drive.google.com/open?id=1nojZeD-jMJbNrUGTrsd-hXVSjsR76UtB). Аудит Conclave: ветка spike/ARCH-003.3-session-resume, базовый e3bcade; Specs/ARCHITECTURE.md, IMPLEMENTATION_PLAN.md, docs/ROADMAP.md, src/dialogue.ts, src/room.ts. 

## Границы
Conclave владеет сообщениями, участниками, каналами, доставкой, сигналами, собственной SQLite и ACL. Demiurge владеет UX, навигацией, BFF и проекциями. Browser → Demiurge BFF → loopback Conclave HTTP/JSON + SSE; агенты → MCP → те же доменные операции. Runner/Controller владеют процессами и workflow. Отсутствие Demiurge не меняет работу Conclave; закрытие UI не отменяет доставку. Нет общей БД, SDK, центральной шины, remote MCP в MVP. Не вводить обязательную зависимость от Task Tracker. Независимость предметов не требует отдельного процесса для каждого будущего редактора.

## Аудит
CODE: dialogue.ts реализует brief/send/inbox, фиксированные A/B, один вопрос/ответ, профиль из окружения; room.ts — listMessages/readMessage, публикация и claims файлов. Это эксперимент, не production API, нет произвольных каналов, ACL человека, истории с курсором, SSE, команд оператора или типизированного производственного контекста. S6/D6 ранее PASS; S4 INCONCLUSIVE, FIX-01 отдельно. DOC: ARCH-001 уже предлагает workspace/channel/thread, participant/session/grant, ArtifactRef, Event, seq, HTTP /v1/events, ACL, idempotency, pause и owner port. Поэтому смена UI не требует переделки ядра или MCP; нужны уточнение контрактов и реализация ранее запланированных возможностей после D3. Не удалять диагностические scripts, fixtures, отчёты и CLI; полноценного UI в проверенном дереве src нет. Read-only диагностическая проекция допустима только через явный экспорт/интерфейс Conclave, не прямое чтение внутреннего хранилища Demiurge; синтетические данные маркировать.

## Контракт v1 (предложение)
Все ресурсы scoped workspace; projectId внешнего контекста не заменяет wid. Пагинация ограничена, курсоры opaque, ошибки 401/403/404/409/410/422/503 с machine code, без утечки чужих данных. Версия /v1 и schemaVersion для событий/ссылок. Имена маршрутов согласовать с Demiurge.
| Потребность | Предлагаемый интерфейс | Сегодня |
|---|---|---|
| Обсуждения и участники | GET /v1/workspaces; /workspaces/{wid}/channels, /participants, /channels/{cid}/threads (с фильтром refs) | только фиксированные профили/room |
| История | GET /v1/workspaces/{wid}/channels/{cid}/messages?threadId=&before=&limit=; GET message by mid | локальный listMessages/readMessage |
| Snapshot | GET /v1/workspaces/{wid}/snapshot?channelId= возвращает состояние, bounded history, capabilities, watermark | нет |
| Live | GET /v1/events?workspaceId=, SSE Last-Event-ID; eventId, sequence, type, entityRef, correlationId?, producedAt, schemaVersion | нет |
| Публикация | POST /v1/workspaces/{wid}/channels/{cid}/messages: clientId, body, mentions, replyTo?, expectsReply?, refs; mid/tid/seq | send только A/B |
| Управление | POST /v1/workspaces/{wid}/commands: commandId, action, target, expectedRevision, payload; GET operation by ID | нет production |
| Контекст | refs в thread/message; фильтр по project/source/kind/nativeId, reverse lookup по ref | нет |

Snapshot и watermark из согласованного состояния; SSE replay после watermark, at-least-once, dedup по sourceId/eventId, gap/expired cursor → новый snapshot, не выводить отсутствие событий из polling. Message seq отдельно от event cursor. Авторизация на каждом чтении/событии, отзыв закрывает подписку. UI read не ACK. BFF хранит cursor, выбранную ветку, drafts; после reconnect сверяет pending command по тому же ID. Никаких повторных эффектов при timeout. Публикация атомарна с delivery/event; actor определяется сервером из grant, не JSON. Команды возвращают accepted/rejected и operationRef; succeeded/failed/unknown отдельно с evidence. Capabilities и права определяют доступность действий. Pause/resume dispatch, membership, archive принадлежат Conclave; отмена процесса/запуск/бюджет/Gate — внешнему владельцу, не чату. Stop не обещает прекращение активной модели. Loopback, Host/Origin, локальное сопряжение BFF, scoped credential вне браузера, CSRF для browser/BFF; без открытого CORS. Не доверять localhost сам по себе.

## Производственный контекст
Минимальный ExternalRef {schemaVersion:1, projectId, sourceId, kind, nativeId, revision?, href?, label?}. kind расширяемый namespaced string; sourceId устойчив к переносу машины. Identity = projectId/sourceId/kind/nativeId; revision определяет конкретную версию. href подсказка навигации, не identity, label snapshot, не авторитетное имя. Для документа допускается section/fragment; для отчёта nativeId конкретного run/report и revision/digest, не latest. Неизвестные виды сохранять/отображать без резолвера. refs у обсуждения и сообщения, relation (context/evidence/result/related), несколько задач допустимы, явный general context. Агент pid/sid/role из доверенного контекста, внешние pipelineRun/stage refs отдельно; не путать session_id MCP, внешний thread и run. Хранить индекс refs в собственной БД, не центральный граф. Внешняя сущность не FK, удаление/закрытие задачи не удаляет историю. Проверка структуры/размеров и доступа к workspace; не проверять существование внешней сущности синхронно при send. Разрешение ссылки в Demiurge через адаптер источника, при отсутствии модуля безопасный href или отображение ID/unresolved; запрет произвольного shell, javascript/file URI, SSRF, traversal; локальные файлы только через проверенный root/relative path и права. Обратная навигация через историю маршрутов UI и reverse lookup Conclave; не требовать копии связей в чужих системах. Версионные ссылки не заменять latest.

## Минимальный план после D3
1. Завершить Integration Spike и FIX-01 без изменения scope; S4 только по прежнему gate.
2. A1–A5: независимый сервис, SQLite, ACL, MCP, owner API; добавить структурированные refs и read contracts к существующим доменным срезам, не переписывать эксперимент.
3. A6: вместо страницы ветки — API snapshot/history/SSE и contract tests; UX/вертикальный срез реализует Demiurge после UX discovery. Вначале polling допустим как явно ограниченная проекция, live SSE нужен для полной приёмки.
4. B1–B4: адресация, лимиты, wake/resume, восстановление без UI.
5. C1–C4: owner actions, refs/reverse lookup, архив/журнал, интеграционные тесты Demiurge; UI не в Conclave. R1 release на macOS/Windows. First Useful Version требует реальный обмен и отображение в Demiurge либо явно ограниченный headless прототип; Business MVP сохраняет TC-01–14, совместная приёмка UI, не присваивать PASS по mock.
6. Дополнительные проверки: отключение/рестарт Demiurge при активной доставке; gap/replay и отзыв ACL; concurrent UI/MCP, duplicate clientId/commandId; неизвестный тип refs и отсутствующий модуль; переход задача → диалог QA/DEV → точный отчёт/PR → назад; перенос workspace между ОС без абсолютных путей; неподдерживаемые команды не выполняются. Без реализации будущих редакторов.

## Handoff Demiurge
Согласовать namespace project/source/nativeId и revision, taskRef ручного MVP, routing и обратные ссылки, владение настройкой endpoint и lifecycle, pairing/credential BFF, контракт snapshot/cursor и retention, capabilities и перечень разрешённых команд, критерии stale/unavailable, UX discovery до оболочки. Отдельно решить кто запускает Conclave при отсутствии UI (владелец/локальный сервис), порт discovery и backup/portable workspace. Не включать Wiki/Task Tracker/RMS/TMS/GCE в MVP ради ссылок. Согласовать минимальный совместный сценарий и версионирование контракта; до этого маршруты и поля предложены, не реализованы.


## UX R1 — дополнение
HTTP v1: GET /v1/groups, /v1/groups/:gid/channels, /participants (в контексте группы), /v1/questions, /v1/mentions, /v1/deliveries; scoped wid, pagination. POST /v1/commands group.ensure/transferOwner/join/leave/archive, channel.create; commandId, expectedRevision, receipt. PUT /v1/channels/:cid/read-cursor, PUT/DELETE /v1/subscriptions/:id human only. Answer через POST /v1/messages replyTo. Snapshot/SSE включает groups/owner/membership/human state/questions, ACL/replay. Queue агрегирует предметные API, без attention endpoint; Hide локален. G1/G2 preview, Business MVP реальный ответ человеку. [Handoff](DEMIURGE_UX_HANDOFF_R1.md).


## ADR-16–18 — актуальный контракт
Demiurge UI/BFF/launcher/seal; Cerberus отдельный API/MCP и authoritative Queue journal. Conclave JSON export/restore из общего checkpoint, локальная SQLite не tracked. W-scoped monitoring descriptor/rules/facts, operations reconciliation; canonical SHA-256 rules, full load only, same hash resume, changed hash reset source rules/progress, error Critical, no rollback. Cerberus проверяет queue.create по текущему профилю и scope; Conclave не предоставляет queue tools. Answer через Cerberus intent и Conclave atomic receipt, Queue journal обновляет Cerberus; Ignore Question запрещён. События durable, не создавать тикет из mention.


## R3 — техническое уточнение
R3 technical alignment: W=/v1/workspaces/{wid}; initial SSE cursor from snapshot, reconnect Last-Event-ID, mismatch reject; exact source/wid route. Checkpoint prepare/freeze/export/release/abort with durable phase, coordinated cut and restore barrier. GET operations by original K mandatory, POST reconcile reserves K before safe retry; late original fenced. Three Answer paths: Conclave-only, Queue-only (Cerberus), linked (Conclave sole chat sender, Cerberus durable projection). Stable questionId/assignmentRevision, explicit acceptance separate from owner transfer. No Ignore Question. Monitoring descriptor/rules instance/hash match. TT guard and profile issuer OPEN; see response.
