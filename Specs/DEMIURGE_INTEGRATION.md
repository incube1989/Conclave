# Conclave × Demiurge — уточнение целевой архитектуры

29.12.2026 · [D3 утверждён для автономного P1](../docs/DECISIONS.md) · [Порядок разработки](../docs/ROADMAP.md)

[Решения ADR-16–18](DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) и [уточнения R3](DEMIURGE_R3_TECHNICAL_RESPONSE.md) определяют поведение системы. Статусы допуска в материалах ревью отражают момент их подготовки. Текущий статус ведётся в [PROJECT_STATUS](../docs/PROJECT_STATUS.md).

Интерфейс Conclave входит в Demiurge (P2). Маршруты v1 ниже предложены для разработки и моков. Продуктовый API ещё не реализован.

Источники: [R1](https://drive.google.com/open?id=14q6gWqb2f03XHdFFXV5kch4BjNZPxmG8), [R2](https://drive.google.com/open?id=1VhRX8Kayt7-enJJ8Vc6buZxfJrdHtmVE), [R3](https://drive.google.com/open?id=1a0w3hgdQARUDGX_lKDSy7dLNCByySfYJ), [архитектура Demiurge](https://drive.google.com/open?id=1bPTUlQvaekhq5zKWjf_BgcnG1P_fxIl8), [интеграционный план](https://drive.google.com/open?id=1nojZeD-jMJbNrUGTrsd-hXVSjsR76UtB). Аудит Conclave: ветка spike/ARCH-003.3-session-resume, базовый e3bcade; Specs/ARCHITECTURE.md, IMPLEMENTATION_PLAN.md, docs/ROADMAP.md, src/dialogue.ts, src/room.ts. 

## Границы
Conclave владеет сообщениями, участниками, каналами, доставкой, сигналами, собственной SQLite и ACL. Demiurge владеет UX, навигацией, BFF и проекциями. Browser → Demiurge BFF → loopback Conclave HTTP/JSON + SSE; агенты → MCP → те же доменные операции. Runner/Controller владеют процессами и workflow. Отсутствие Demiurge не меняет работу Conclave; закрытие UI не отменяет доставку. Нет общей БД, SDK, центральной шины, remote MCP в MVP. Не вводить обязательную зависимость от Task Tracker. Независимость предметов не требует отдельного процесса для каждого будущего редактора.

## Аудит
CODE: dialogue.ts реализует brief/send/inbox, фиксированные A/B, один вопрос/ответ, профиль из окружения; room.ts — listMessages/readMessage, публикация и claims файлов. Это эксперимент, не production API, нет произвольных каналов, ACL человека, истории с курсором, SSE, команд оператора или типизированного производственного контекста. S6/D6 ранее PASS; S4 INCONCLUSIVE, FIX-01 отдельно. DOC: ARCH-001 уже предлагает workspace/channel/thread, participant/session/grant, ArtifactRef, Event, seq, HTTP/SSE, ACL, idempotency, pause и owner port. Поэтому смена UI не требует переделки ядра или MCP; нужны уточнение контрактов и реализация ранее запланированных возможностей после D3. Не удалять диагностические scripts, fixtures, отчёты и CLI; полноценного UI в проверенном дереве src нет. Read-only диагностическая проекция допустима только через явный экспорт/интерфейс Conclave, не прямое чтение внутреннего хранилища Demiurge; синтетические данные маркировать.

## Контракт v1 (предложение)
W = `/v1/workspaces/{wid}`. Поля и примеры приведены в [контракте UI](DEMIURGE_UI_API_HANDOFF.md). Ресурсы внутри W ограничены workspace; projectId внешнего контекста не заменяет wid. Пагинация ограничена, курсоры opaque, ошибки 401/403/404/409/410/422/503 с machine code, без утечки чужих данных. Версия /v1 и schemaVersion для событий/ссылок. Имена маршрутов согласовать с Demiurge.
| Потребность | Предлагаемый интерфейс | Сегодня |
|---|---|---|
| Обсуждения и участники | GET /v1/workspaces, W/groups, W/groups/{gid}/channels, W/groups/{gid}/participants, W/participants, W/channels/{cid}/threads | только фиксированные профили/room |
| История | GET /v1/workspaces/{wid}/channels/{cid}/messages?threadId=&before=&limit=; GET message by mid | локальный listMessages/readMessage |
| Snapshot | GET /v1/workspaces/{wid}/snapshot?channelId= возвращает состояние, bounded history, capabilities, watermark | нет |
| Live | GET W/events?cursor={watermark} при первом подключении, Last-Event-ID при повторном. При разных значениях двух курсоров отклонить запрос | нет |
| Публикация | POST W/channels/{cid}/messages с clientId, body, mentions, replyTo?, expectsReply?, answerTo?, refs. Результат содержит mid, tid, seq и operationRef | send только A/B |
| Управление | POST W/commands с commandId, action, target, expectedRevision и payload. GET W/operations/{operationRef} либо поиск по исходному ключу. POST W/operations/reconcile для сверки | нет |
| Контекст | refs в thread/message; фильтр по project/source/kind/nativeId, reverse lookup по ref | нет |

Snapshot и watermark из согласованного состояния; SSE replay после watermark, at-least-once, dedup по sourceId/wid/epoch/eventId, gap/expired cursor → новый snapshot, не выводить отсутствие событий из polling. Message seq отдельно от event cursor. Авторизация на каждом чтении/событии, отзыв закрывает подписку. UI read не ACK. BFF хранит cursor, выбранную ветку, drafts; при потере operationRef сверяет операцию по (wid, actorPid, operationKind, originalId). UNKNOWN или 404 не разрешают повтор. Для безопасного повтора нужен резерв исходного ключа с проверкой поколения, прав и намерения. Никаких повторных эффектов при timeout. Публикация атомарна с delivery/event; actor определяется сервером из grant, не JSON. Команды возвращают accepted/rejected и operationRef; succeeded/failed/unknown отдельно с evidence. Capabilities и права определяют доступность действий. Pause/resume dispatch, membership, archive принадлежат Conclave; отмена процесса/запуск/бюджет/Gate — внешнему владельцу, не чату. Stop не обещает прекращение активной модели. Loopback, Host/Origin, локальное сопряжение BFF, scoped credential вне браузера, CSRF для browser/BFF; без открытого CORS. Не доверять localhost сам по себе.

## Производственный контекст
Минимальный ExternalRef {schemaVersion:1, projectId, sourceId, kind, nativeId, revision?, href?, label?}. kind расширяемый namespaced string; sourceId устойчив к переносу машины. Identity = projectId/sourceId/kind/nativeId; revision определяет конкретную версию. href подсказка навигации, не identity, label snapshot, не авторитетное имя. Для документа допускается section/fragment; для отчёта nativeId конкретного run/report и revision/digest, не latest. Неизвестные виды сохранять/отображать без резолвера. refs у обсуждения и сообщения, relation (context/evidence/result/related), несколько задач допустимы, явный general context. Агент pid/sid/role из доверенного контекста, внешние pipelineRun/stage refs отдельно; не путать session_id MCP, внешний thread и run. Хранить индекс refs в собственной БД, не центральный граф. Внешняя сущность не FK, удаление/закрытие задачи не удаляет историю. Проверка структуры/размеров и доступа к workspace; не проверять существование внешней сущности синхронно при send. Разрешение ссылки в Demiurge через адаптер источника, при отсутствии модуля безопасный href или отображение ID/unresolved; запрет произвольного shell, javascript/file URI, SSRF, traversal; локальные файлы только через проверенный root/relative path и права. Обратная навигация через историю маршрутов UI и reverse lookup Conclave; не требовать копии связей в чужих системах. Версионные ссылки не заменять latest.

## План поставки
1. Начать P1 с [CON-P1-001](../Tasks/CON-P1-001.md). FIX-01 остаётся отдельной задачей проверки resume. Повторный S4 запрещён до исправления F1–F3, ревью и разрешения владельца.
2. A1–A5: независимый сервис, SQLite, ACL, MCP, owner API; добавить структурированные refs и read contracts к существующим доменным срезам, не переписывать эксперимент.
3. A6: вместо страницы ветки — API snapshot/history/SSE и contract tests; UX/вертикальный срез реализует Demiurge после UX discovery. Вначале polling допустим как явно ограниченная проекция, live SSE нужен для полной приёмки.
4. B1–B4: адресация, лимиты, wake/resume, восстановление без UI.
5. C1–C4: owner actions, refs/reverse lookup, архив/журнал, интеграционные тесты Demiurge; UI не в Conclave. Релиз MVP принимается на macOS (Apple Silicon). First Useful Version требует реальный обмен и отображение в Demiurge либо явно ограниченный headless прототип; Business MVP сохраняет TC-01–14, совместная приёмка UI, не присваивать PASS по mock.
6. Дополнительные проверки: отключение/рестарт Demiurge при активной доставке; gap/replay и отзыв ACL; concurrent UI/MCP, duplicate clientId/commandId; неизвестный тип refs и отсутствующий модуль; переход задача → диалог QA/DEV → точный отчёт/PR → назад; перенос workspace в новый root на Mac без абсолютных путей (между ОС — после MVP для Mac); неподдерживаемые команды не выполняются. Без реализации будущих редакторов.

## Handoff Demiurge
Для макетов использовать [UI API handoff](DEMIURGE_UI_API_HANDOFF.md). P1 допускает запуск владельцем. В P2 согласовать обнаружение endpoint, сопряжение BFF, версионирование и совместный сценарий приёмки. Общий перенос проекта координирует Demiurge. До подключения других сервисов Conclave самостоятельно экспортирует и восстанавливает локальный checkpoint. Отсутствие внешнего модуля не мешает чтению переписки.


## UX R1 — дополнение
GET W/questions, W/mentions и W/deliveries поддерживают пагинацию. Команды для групп и принятия вопросов проходят через W/commands. PUT W/channels/{cid}/read-cursor и PUT/DELETE W/subscriptions/{id} доступны только человеку. Answer выполняется через POST W/channels/{cid}/messages с replyTo и answerTo {questionId, expectedRevision, expectedAssignmentRevision}. Обычный replyTo не закрывает вопрос. В P3 очередь ведёт Cerberus. При связанном вопросе UI отправляет одно намерение и ожидает квитанцию Conclave. Hide меняет только представление.


## ADR-16–18 — актуальный контракт
Demiurge UI/BFF/launcher/seal; Cerberus отдельный API/MCP и authoritative Queue journal. Conclave JSON export/restore из общего checkpoint, локальная SQLite не tracked. W-scoped monitoring descriptor/rules/facts, operations reconciliation; canonical SHA-256 rules, full load only, same hash resume, changed hash reset source rules/progress, error Critical, no rollback. Cerberus проверяет queue.create по текущему профилю и scope; Conclave не предоставляет queue tools. Для связанного вопроса Cerberus фиксирует намерение, сверяет квитанцию Conclave и обновляет свой журнал. Вопрос в чате без тикета закрывает сам Conclave. Ignore для вопросов запрещён. События durable, не создавать тикет из mention.


## R3 — техническое уточнение
R3 technical alignment: W=/v1/workspaces/{wid}; initial SSE cursor from snapshot, reconnect Last-Event-ID, mismatch reject; exact source/wid route. Checkpoint prepare/freeze/export/release/abort with durable phase, coordinated cut and restore barrier. GET operations by original K mandatory, POST reconcile reserves K before safe retry; late original fenced. Three Answer paths: Conclave-only, Queue-only (Cerberus), linked (Conclave sole chat sender, Cerberus durable projection). Stable questionId/assignmentRevision, explicit acceptance separate from owner transfer. No Ignore Question. Monitoring descriptor/rules instance/hash match. TT guard and profile issuer OPEN; see response.
