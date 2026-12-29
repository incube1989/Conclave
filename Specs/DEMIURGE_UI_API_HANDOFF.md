# Conclave → Demiurge · API для параллельной разработки UI

29.12.2026 · P2 · Проект v1 для моков по закрытому R3. Маршруты и JSON ниже предлагаются для реализации. Сейчас продуктового API в GitHub нет. Источник семантики — [R3](https://github.com/incube1989/Conclave/blob/85693ea0e17c45e6a1afb23495a1553bd8ca0003/Specs/DEMIURGE_R3_TECHNICAL_RESPONSE.md).

**Начать с экрана ветки** — выбор workspace и группы, список каналов, история, composer с @, открытые вопросы и Answer. Для макета достаточно snapshot, messages, operations и SSE. Поставки Conclave 009–010, полная сверка в 012. BFF хранит допуск локально, черновик, маршрут, позицию и cursor. Браузер не получает служебный секрет и не читает SQLite. Сервер определяет actor из grant, проверяет scope и профиль на каждом действии. Недоступные возможности скрывать по capabilities.

## Поверхность

W = /v1/workspaces/{wid}. В таблице относительные пути начинаются после W, кроме первых двух абсолютных. Идентификаторы непрозрачны. Время UTC ISO 8601. Списки возвращают {items,nextCursor}, null завершает обход. История упорядочена по seq внутри канала.

| Метод и путь | Для чего нужен |
|---|---|
| GET /health, GET /v1/workspaces | Состояние процесса, доступные wid, projectId, sourceId, имя. При недоступности сохранить черновик и пометить данные устаревшими |
| GET /snapshot?channelId=c1 | Одна согласованная версия участников, группы, канала, последних сообщений, вопросов, возможностей и watermark |
| GET /groups, /groups/{gid}/channels, /groups/{gid}/participants, /participants | Навигация и выбор адресата по pid. Показывать роль и имя. General без owner |
| GET /channels/{cid}/threads, /channels/{cid}/messages?threadId=t1&before=…&limit=50, /messages/{mid} | Ветки, ранняя история, точный переход. Фильтры refs по projectId, sourceId, kind, nativeId и revision при наличии |
| GET /questions, /mentions, /deliveries | Фильтры channelId, pid, state и cursor. Отдельно показывать обязательство, доставку и подтверждённую активацию |
| POST /channels/{cid}/messages | clientId, body, mentions, expectsReply, replyTo?, answerTo?, refs. Вернуть receipt с mid, tid, seq и operationRef |
| POST /commands | commandId, action, target, expectedRevision, payload. group.ensure/transferOwner/join/leave/archive, channel.create, question.acceptAssignment и доступные pause/stop. Сервер возвращает receipt |
| PUT /channels/{cid}/read-cursor, PUT или DELETE /subscriptions/{id} | Человек. Монотонная позиция чтения и подписка. Не ACK и не активация |
| GET /events?cursor=… | SSE после watermark. Для reconnect использовать Last-Event-ID |
| GET /operations/{operationRef}, GET /operations?actorPid=…&kind=…&originalId=…, POST /operations/reconcile | Получение квитанции и безопасная сверка при потере ответа |

## Фикстура ветки

```json
{
  "projectId":"p1","sourceId":"conclave","wid":"w1","epoch":"e1","watermark":"cur40",
  "actorPid":"h1","capabilities":["message.send","question.answer"],
  "groups":[{"gid":"g1","name":"Review","ownerPid":"a1","ownerRevision":2}],
  "channels":[{"gid":"g1","cid":"c1","name":"Design"}],
  "participants":[{"pid":"h1","name":"Иван"},{"pid":"a1","name":"Архитектор"}],
  "messages":[{"mid":"m8","tid":"t1","cid":"c1","seq":8,"senderPid":"a1","body":"Принимаем вариант А?","mentions":["h1"],"expectsReply":true,"refs":[]}],
  "questions":[{"questionId":"q1","questionMid":"m8","requesterPid":"a1","originalRespondentPid":"h1","activeAssigneePid":"h1","assignmentRevision":1,"revision":3,"state":"open"}]
}
```

POST W/channels/c1/messages от h1 и ожидаемый ответ сервера

```json
{"clientId":"c7","body":"Да, вариант А.","replyTo":"m8","answerTo":{"questionId":"q1","expectedRevision":3,"expectedAssignmentRevision":1},"mentions":[],"expectsReply":false,"refs":[]}
```

```json
{"operationRef":"op7","outcome":"applied","mid":"m9","tid":"t1","seq":9,"questionId":"q1","revision":4}
```

Возможное событие SSE имеет id cur41 и data

```json
{"eventId":"ev41","sequence":41,"type":"message.created","sourceId":"conclave","wid":"w1","epoch":"e1","entityRef":{"cid":"c1","tid":"t1","mid":"m9"},"correlationId":"c7","producedAt":"2026-12-29T12:00:00Z","schemaVersion":1}
```

- Объединять receipt и SSE по mid, событие обрабатывать один раз по sourceId/wid/epoch/eventId. При событии перечитать сущность и связанные вопросы. seq сообщения не годится как cursor. Если переданы оба курсора, они должны совпадать. При gap, reset, истечении или смене scope/epoch заново загрузить snapshot. Отзыв ACL закрывает поток и скрывает недоступные данные.
- До отправки сохранить K=(wid,actorPid,operationKind,originalId) и точный intent. Для примера originalId=c7. При таймауте искать receipt по K. UNKNOWN/404 оставляет pending. Reconcile с K, intentHash и target/revision возвращает прежний результат или резервирует K. Повтор только при not_applied и retrySafe с токеном той же операции. Поздний оригинал отсечён generation. Изменение полномочий, owner или версии требует новой проверки. Автоповтор при unknown запрещён.
- Предлагаемые ошибки {code,message,correlationId}. 401/403 — обновить доступ, 404 — объект недоступен, 409 — перечитать конфликтующую ревизию, 410 для cursor — snapshot, 422 — показать ошибку формы, 503 — offline или проект заморожен. При неопределённом исходе записи сначала сверить K.
- Для перехода сохранять projectId/sourceId/wid/gid/cid/tid/mid/revision. Back восстанавливает фильтр и прокрутку. При отсутствии точной цели показать недоступность. Сходное имя не основание для подстановки.

## Правила экрана

Вопрос закрывается только Answer активного исполнителя. Reply, read, ACK, Hide оставляют его открытым. question.ignore исключён из всех поверхностей. @owner разрешается атомарно в конкретный pid. Смена владельца не меняет вопрос. Для принятия нужен question.acceptAssignment с target=q1, expectedRevision и payload {expectedAssignmentRevision,newAssigneePid}, полномочие и согласие нового исполнителя. Устаревший Answer отклоняется.

| Сценарий | Команда UI и подтверждение |
|---|---|
| Только Conclave, P1/P2 | Один POST сообщения с answerTo. Атомарно записаны ответ, доставка, переход вопроса, событие и receipt. Автотикета нет |
| Только Queue, P3 | Отвечать через Cerberus. Он фиксирует ответ, доставку, журнал и Resolved. Сообщение в Conclave не создавать |
| Связанный, P3 | Из Queue отправлять один intent в Cerberus. Единственный ответ в чате создаёт Conclave. До receipt Queue показывает pending, после него Cerberus обновляет проекцию и журнал. Из чата не дублировать отправку в Queue |

Проверки на моках — событие до HTTP-ответа, дубль после reconnect, пропуск, отзыв доступа, потеря operationRef, одновременная передача и ответ, закрытый сервис, две одинаковые роли. Критерий P2 — реальный адресный ответ человеку и восстановление ветки. Queue и Task Tracker в P2 не обязательны.
