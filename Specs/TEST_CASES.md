# Conclave — Acceptance Test Cases v0.2

29.12.2026 · [D3 утверждён для автономного P1](../docs/DECISIONS.md) · [Порядок разработки](../docs/ROADMAP.md)

[Решения ADR-16–18](DEMIURGE_INTEGRATION_REVIEW_R3_ADDENDUM.md) и [уточнения R3](DEMIURGE_R3_TECHNICAL_RESPONSE.md) определяют поведение системы. Статусы допуска в материалах ревью отражают момент их подготовки. Текущий статус ведётся в [PROJECT_STATUS](../docs/PROJECT_STATUS.md).

**Этапы проверки.** Для P1 проверять автономные сценарии без вызовов будущих сервисов. Испытания UI относятся к P2, Queue и наблюдений к P3, жизненного цикла задач к P4. Сценарии совместной приёмки сохраняются. До готовности MVP проверяем только macOS на Apple Silicon. Windows native x64 остаётся целевой платформой. Сборку и испытания Windows, включая перенос между ОС, откладываем до готовности MVP для Mac. Результаты фиксировать по профилям. Отложенные проверки не получают PASS. Разрешение D3 не меняет результаты тестов.

Проект тестов, не результаты выполнения. Технические шаги и измеримые пороги уточняет архитектор совместно с QA. Связи с BR и UC из соседних документов.

| ID | Этап | Предусловия | Действия | Ожидаемый результат | Трассировка |
|---|---|---|---|---|---|
| TC-01 | MVP | Локальный сервис запущен | Зарегистрировать двух агентов одной роли | Разные стабильные ID, адресация однозначна | BR-01,02; UC-01 |
| TC-02 | MVP | Реальные независимые Codex и SourceCraft сессии подключены | A через MCP пишет B; B отвечает; A читает ответ | Обмен без ручной пересылки человеком, авторство корректно | BR-03,05,09; UC-01 |
| TC-03 | MVP | A/B/C в канале, B/C ожидают | A публикует обычное сообщение, затем @B | Обычное сообщение не будит всех; адресный сигнал только B, C не активируется | BR-04,10; UC-02 |
| TC-04 | MVP | Две ветки, A/B/C в одном пространстве | Отправить ответы в обе ветки и адресный вопрос @B | Правильные связи; C читает опубликованный вопрос без активации; сигнал только B; приватного DM нет | BR-03,11; UC-06,10 |
| TC-05 | MVP | Человек открыт в UI | Агент отправляет сообщение; человек отвечает и тегает агента | Обе стороны видят сообщения и авторов без ручного переноса | BR-06; UC-08 |
| TC-06 | MVP | Доступный локальный отчёт | Отправить ссылку на отчёт в сообщении | Ссылка сохранена и доступна уполномоченному получателю; файл не изменён | BR-07; UC-02,03 |
| TC-07 | MVP | B отключён | A отправляет @B; B подключается | Сообщение доступно B после подключения, не потеряно | BR-08,10; UC-07 |
| TC-08 | MVP | Есть история и недоставленное сообщение | Перезапустить сервис | История, ID, связи и ожидающее сообщение сохранены | BR-08,12; UC-07,09 |
| TC-09 | MVP | Сообщение доставлено | Повторить доставку после сбоя подтверждения | Нет нежелательной повторной обработки/активации; поведение наблюдаемо | BR-08; UC-07 |
| TC-10 | MVP | Агент ожидает, доступна телеметрия | Наблюдать ожидание без сообщений, затем отправить @mention | Нет периодических LLM-вызовов ради проверки чата; адресный сигнал доставлен; способ активации зафиксирован | BR-10; UC-07 |
| TC-11 | MVP | Участник пространства без права записи в отдельный канал; второе изолированное пространство | Прочитать опубликованную ветку своего пространства; попытаться писать без права, читать/писать в другом пространстве и указать чужой ID отправителя | Чтение внутри разрешено; остальные операции отклонены; данные другого пространства не раскрыты | BR-11; UC-10 |
| TC-12 | MVP | Выполнен диалог с веткой и ссылкой на задачу | Изучить журнал | Восстанавливаются отправители, адресаты, порядок, время, связи и контекст задачи | BR-12; UC-09 |
| TC-13 | MVP | Настроен предел активаций | Воспроизвести взаимные @mention до предела; остановить оператором | Цикл ограничен, причина видна, история сохранена | BR-13; UC-11 |
| TC-14 | MVP | FO и исполнитель в канале | Отправить запрос дополнительной экспертизы и отказ | Решение доступно исполнителю; чат не запускает новых агентов и не меняет бюджет сам | BR-03,07,12; UC-03,04 |
| TC-15 | Развитие | Architect завершил проектирование, сессия сохранена | Приостановить, тегнуть из Developer, возобновить | Та же логическая идентичность; контекст доступен в пределах возможностей среды; стоимость измерена | BR-14; UC-02,07 |
| TC-16 | Развитие | Внешний оркестратор и FO | Согласовать приглашение двух специалистов; независимо проанализировать общую фактуру и представить выводы владельцу до ознакомления с выводами коллег; обсудить, принять решение владельцем и освободить специалистов | Новые участники адресуемы; независимые заключения и обсуждение сохранены; итоговый автор один; история остаётся. Независимость обеспечивается внешним регламентом, не приватными чатами | BR-14; UC-04,05 |
| TC-17 | Развитие | История завершённой фичи | Найти и экспортировать консультации и события | Данные пригодны для сопоставления с внешними дефектами и затратами; недоступные метрики явно отмечены | BR-15; UC-09 |
| TC-18 | Исследование | 10–15 логических участников | Часть активировать, остальных оставить ждать; провести адресные диалоги | Измерены память, задержки, токены, ошибки доставки; численные пороги определяются после базового эксперимента | BR-16; UC-12 |

## Приёмка
MVP требует прохождения TC-01–14 на целевой локальной среде; имитации адаптеров не заменяют реальный межсредовый TC-02. Если Codex/SourceCraft не поддерживает необходимую активацию, архитектор фиксирует ограничение и предлагает проверяемую альтернативу для согласования, а не объявляет тест пройденным. TC-15–18 не блокируют базовый MVP. Все результаты пока NOT RUN.


## UX R1 — дополнение
Дополнительные acceptance tests (NOT RUN), не заменяют TC-01–14:
| ID | Проверка | Ожидание |
|---|---|---|
| UX-TC-01 | concurrent ensure одного taskRef, повтор commandId | одна группа, один owner, конфликт другого payload |
| UX-TC-02 | transfer owner с grant/CAS, stale revision, чужой grant | только разрешённая смена, история неизменна |
| UX-TC-03 | @owner до/после transfer, General | правильный pid при commit, General отказ без записи |
| UX-TC-04 | join/leave/revoke wid | история доступна после leave, ACL записи, чужой wid запрещён |
| UX-TC-05 | A→B→C→B→A, quiet post, agent subscribe | только адресные delivery, нет лишнего wake, подписка запрещена |
| UX-TC-06 | human subscriptions/read cursor/reconnect | корректные counters, нет agent ACK/wake, чужой cursor запрещён |
| UX-TC-07 | Проверить reply, ACK, read, Hide, запрещённый Ignore, затем Answer и его повтор | До Answer вопрос открыт. Ignore отклонён без эффекта. Один Answer текущего исполнителя даёт один связанный ответ. Gate и Task без изменений |
| UX-TC-08 | Queue question + external incident, exact refs | без дублей, точная версия и возврат |
| UX-TC-09 | UI/BFF offline, headless обмен, SSE replay/gap/revoke | независимость, без дублей и утечки |
| UX-TC-10 | реальный human @agent и ответ на macOS Apple Silicon | доказанная доставка, stop/limits сохранены |
Mock не live PASS.


## ADR-16–18 — актуализация
Дополнительные тесты (NOT RUN)
| ID | Проверка | Ожидание |
|---|---|---|
| ADR-TC-01 | JSON roundtrip в чистом клоне на macOS. Вариант macOS ↔ Windows отложен до готовности MVP для Mac | те же IDs/refs/ledger, нет live agents |
| ADR-TC-02 | partial/hash/schema mismatch, dirty local DB | BLOCKED, без перезаписи |
| ADR-TC-03 | повтор export, crash before ready | стабильные data bytes, неполный checkpoint не ready |
| ADR-TC-04 | FO scope, explicit grant/revoke, spoofed role | Cerberus проверяет профиль, no privilege escalation |
| ADR-TC-05 | first/same/changed rules hash | полный набор, сброс только source progress при изменении |
| ADR-TC-06 | malformed/timeout/hash mismatch/retry same hash | немедленный Critical, no stale/partial activation |
| ADR-TC-07 | downtime/restart, request progress, owner takeover | deadlines не сброшены, no blind retry |
| ADR-TC-08 | Answer loss, Cerberus offline/restart, UI closed | один эффект, durable receipt/journal, no false Resolve |
Связать с Q-11–16 Cerberus; TC-01–14 и UX-TC сохраняются.


## R3 — техническое уточнение
Additional R3 contract tests (NOT RUN):
| ID | Scenario | Expected |
|---|---|---|
| R3-TC-01 | prepare vs new send/wake; coordinator crash at each phase; abort/restart | admission fenced before quiescence, no timeout unlock, partial checkpoint not ready |
| R3-TC-02 | outbox cut, delayed event, restore barrier | no lost fact/duplicate effect, no partial writes |
| R3-TC-03 | TT reopen rev9 delayed; guard before/after reopen; crash/abort/late purge | no deletion of active task; guard held until terminal proof; purge disabled without contract |
| R3-TC-04 | lost operationRef, late original vs retry, expired receipt | same K, at most one logical effect, unknown not retrySafe |
| R3-TC-05 | three Answer paths, direct chat answer while Queue offline | one authoritative answer, durable journal/ack, no second chat delivery |
| R3-TC-06 | Answer vs assignment, old owner, Ignore legacy | one CAS winner, deadlines/history preserved, Ignore rejected |
| R3-TC-07 | initial SSE cursor, revoke, stale page, rules instance change | no gap/unauthorized data/resurrection/mixed rule set |
Prior tests remain; UX-TC-07 negative Ignore. Joint TT guard/profile issuer not yet agreed.
