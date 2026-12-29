# Conclave UX R1 — 29.12.2026

> **R3 technical alignment (29.12.2026):** [ответ Conclave](DEMIURGE_R3_TECHNICAL_RESPONSE.md) уточняет прежние технические контракты; D3 не выдан.

> **Актуализация PO ADR-16–18 (29.12.2026):** [дополнение R3](DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) имеет приоритет над прежними предложениями хранения, Queue, Ignore и мониторинга. D3 не выдан.
Статус: продуктовые решения PO согласованы; технические детали предложены; D3 не выдан.
Основание: [Demiurge UX v0.4](https://github.com/incube1989/Demiurge/blob/a37f2a08d2ba24804a7e6201286e8d3dc7d69363/docs/ux/CONCLAVE_UX.md).
## Решения
CR-01/02: Workspace → ChannelGroup → Channel → Thread → Message. General без owner, рабочая группа имеет одного owner. FO находит/создаёт группу, связанную с taskRef, принимает владение при замене и запускает специалистов через Runner; они регистрируются и вступают в группу. @owner адресует текущего владельца. Группа не задача, FO не встроенная роль ядра.
CR-03/D1/D2: вся опубликованная история доступна допущенным участникам wid. Членство в группе отдельно от ACL. Подписки только для людей, не для агентов. Агент получает адресные сообщения, сам читает историю. Ответ на явный запрос доставляется автору. Wake только по адресному событию и разрешению внешнего владельца, с прежними лимитами/stop.
CR-04: человек имеет Answer и Ignore, read отдельно от ACK. Ignore не решает внешнюю проблему. CR-05: аватары исключительно Demiurge. CR-06: Queue — проекция вопросов и других фактов, не источник истины. Hide локален, Resolve у предметного владельца. UX-R01 read-only не Business MVP; R02 FO управляет процессом, не предметной приёмкой; R03 связь с задачей через refs; R04 подписки как выше; R05 local/authoritative различаются; R06 изоляция wid; D3 (UX) General без owner. R07 автоматический General/#general — предложение.
## Предлагаемые технические контракты
ChannelGroup(wid,gid,kind,name,state,owner_pid,owner_revision,refs); Channel.gid обязателен; GroupMember(wid,gid,pid,joined_seq,left_seq). General owner null. Scoped grants, CAS owner_revision, идемпотентный ensure по taskRef в профиле RaidLeaderAI. Не разрешать захват по отсутствию heartbeat. @owner разрешается атомарно при send; исторический pid сохраняется. Открытые эскалации видны преемнику; перенос обязательств явный. General alias error. HumanReadCursor(wid,pid,cid,last_read_seq), HumanSubscription(wid,pid,cid или tid), только human. Question разрешается только Answer; Ignore запрещён. Уточнить ignore обычного mention vs Question, counters и перенос pending obligations.
HTTP: GET /v1/groups, /groups/:gid/channels, /groups/:gid/participants, /channels/:cid/messages, /questions, /mentions, /deliveries; scoped wid, pagination. POST /v1/commands group.ensure/transferOwner/join/leave/archive, channel.create; commandId, expectedRevision, receipt/readback. PUT /v1/channels/:cid/read-cursor; PUT/DELETE /v1/subscriptions/:id human only. Answer POST /v1/messages replyTo. Snapshot/SSE группы, owner revision, membership, human state, questions; atomic watermark, ACL/replay, private read state. MCP шесть прежних tools brief/channel/send/inbox/ack/history: compact group context, paginated discovery, scoped join/create/transfer, structured @owner; no agent subscriptions. Регистрация не самовыдача grant.
## Приёмка
G1 read-only и G2 quiet post — preview; Business MVP требует реальный адресный ответ человеку, TC-01–14 + UX-TC-01–10 на обеих ОС. Текущий Integration Spike и D3 не изменяются. Регламент совещаний вне ядра.


## ADR-16–18 — актуальный контракт
Поздние ADR-10/16–18 заменяют CR-04/06 в части Queue: Question только Answer, Ignore только Info/Warning, Hide не снимает блокировку. Queue принадлежит Cerberus, Demiurge отображает вкладку; Conclave владеет вопросами/доставкой. Agent queue.create только через Cerberus по профилю. JSON checkpoint вместо tracked DB; dynamic monitoring rules через API.


## R3 — техническое уточнение
R3-08: Question only Answer; ordinary reply/ACK/read/Hide do not resolve. Ignore only Info/Warning Cerberus. Stable questionId, explicit per-question assignment acceptance separate from owner transfer, CAS against Answer; Queue-only answer does not create chat message. Linked Answer Conclave sole authoritative sender; Cerberus durable projection/ack. No auto ticket.
