# Conclave UX R1 — 29.12.2026

29.12.2026 · [D3 утверждён для автономного P1](../docs/DECISIONS.md) · [Порядок разработки](../docs/ROADMAP.md)

[Решения ADR-16–18](DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) и [уточнения R3](DEMIURGE_R3_TECHNICAL_RESPONSE.md) определяют поведение системы. Статусы допуска в материалах ревью отражают момент их подготовки. Текущий статус ведётся в [PROJECT_STATUS](../docs/PROJECT_STATUS.md).
Основание: [Demiurge UX v0.4](https://github.com/incube1989/Demiurge/blob/a37f2a08d2ba24804a7e6201286e8d3dc7d69363/docs/ux/CONCLAVE_UX.md).
## Решения
CR-01/02: Workspace → ChannelGroup → Channel → Thread → Message. General без owner, рабочая группа имеет одного owner. В профиле RaidLeaderAI FO находит/создаёт группу, связанную с taskRef, принимает владение при замене и запускает специалистов через Runner; они регистрируются и вступают в группу. @owner адресует текущего владельца. Группа не задача, FO не встроенная роль ядра. В автономном P1 группа не требует taskRef, FO или Runner.
CR-03/D1/D2: вся опубликованная история доступна допущенным участникам wid. Членство в группе отдельно от ACL. Подписки только для людей, не для агентов. Агент получает адресные сообщения, сам читает историю. Ответ на явный запрос доставляется автору. Wake только по адресному событию и разрешению внешнего владельца, с прежними лимитами/stop.
CR-04. Человек отвечает через Answer. Чтение и ACK учитываются отдельно. Ignore доступен только для Info и Warning в Cerberus. CR-05. Аватары отображает Demiurge. CR-06. Cerberus владеет Queue и её журналом. Для связанных вопросов источником ответа в чате служит Conclave. Hide локален. UX-R01 read-only не Business MVP; R02 FO управляет процессом, не предметной приёмкой; R03 связь с задачей через refs; R04 подписки как выше; R05 local/authoritative различаются; R06 изоляция wid; D3 (UX) General без owner. R07 автоматический General/#general — предложение.
## Предлагаемые технические контракты
ChannelGroup(wid,gid,kind,name,state,owner_pid,owner_revision,refs); Channel.gid обязателен; GroupMember(wid,gid,pid,joined_seq,left_seq). General owner null. Scoped grants, CAS owner_revision, идемпотентный ensure по taskRef в профиле RaidLeaderAI. Не разрешать захват по отсутствию heartbeat. @owner разрешается атомарно при send; исторический pid сохраняется. Открытые эскалации видны преемнику; перенос обязательств явный. General alias error. HumanReadCursor(wid,pid,cid,last_read_seq), HumanSubscription(wid,pid,cid или tid), только human. Question разрешается только Answer; Ignore запрещён. Передача группы сохраняет прежнего исполнителя до явного принятия каждого вопроса.
W = `/v1/workspaces/{wid}`. Поля и примеры приведены в [контракте UI](DEMIURGE_UI_API_HANDOFF.md). Команды групп и question.acceptAssignment проходят через POST W/commands с commandId и expectedRevision. Для Answer используется POST W/channels/{cid}/messages с replyTo и answerTo {questionId, expectedRevision, expectedAssignmentRevision}. Обычный replyTo не закрывает вопрос. Snapshot/SSE группы, owner revision, membership, human state, questions; atomic watermark, ACL/replay, private read state. MCP шесть прежних tools brief/channel/send/inbox/ack/history: compact group context, paginated discovery, scoped join/create/transfer, structured @owner; no agent subscriptions. Регистрация не самовыдача grant.
## Приёмка
G1 read-only и G2 quiet post — preview; Business MVP требует реальный адресный ответ человеку, TC-01–14 + UX-TC-01–10 на macOS Apple Silicon. Проверки Windows отложены до готовности MVP для Mac. Регламент совещаний вне ядра.


## ADR-16–18 — актуальный контракт
Поздние ADR-10/16–18 заменяют CR-04/06 в части Queue: Question только Answer, Ignore только Info/Warning, Hide не снимает блокировку. Queue принадлежит Cerberus, Demiurge отображает вкладку; Conclave владеет вопросами/доставкой. Agent queue.create только через Cerberus по профилю. JSON checkpoint вместо tracked DB; dynamic monitoring rules через API.


## R3 — техническое уточнение
R3-08: Question only Answer; ordinary reply/ACK/read/Hide do not resolve. Ignore only Info/Warning Cerberus. Stable questionId, explicit per-question assignment acceptance separate from owner transfer, CAS against Answer; Queue-only answer does not create chat message. Linked Answer Conclave sole authoritative sender; Cerberus durable projection/ack. No auto ticket.
