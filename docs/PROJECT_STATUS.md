# PROJECT_STATUS · Статус проекта Conclave

29.12.2026 · [D3 утверждён](DECISIONS.md) · P1 · реализация разрешена, код ещё не начат

До готовности MVP проверяем только macOS на Apple Silicon. Windows native x64 остаётся целевой платформой. Сборку и испытания Windows, включая перенос между ОС, откладываем до готовности MVP для Mac. Текущий статус Windows — DEFERRED (NOT RUN).

> Этот файл — короткая сводка «где мы сейчас». Источник истины — [`Specs/`](../Specs/).
> Обновляется при изменении статуса POC/TC или при завершении среза.

## 1. Где мы сейчас

Первый срез **ARCH-003.1 принят** (`ACCEPTED`): stdio MCP-сервер `conclave` с инструментом `brief`; проверки S1–S5 — `PASS` (14/14), живой прогон **S6 — `PASS`** на macOS arm64 (Node 24.22.0, `src` 0.0.136, OpenCode 2.0.27, профиль B). Эксперименты POC по-прежнему `NOT RUN`.

Второй срез **ARCH-003.2 принят** (`ACCEPTED`): режим диалога того же сервера (`brief`, `send`, `inbox`) с общей комнатой `lab/general` и обменом A ↔ B. Локальные проверки **D1–D5 — `PASS`** (68/68 тестов, реальные дочерние stdio-процессы, без LLM; включая жизненный цикл стенда с подменным локальным исполнителем и конкурентный запуск); замечания двух раундов ревью **R1–R5** и **R1.1/R1.2/R2.1** исправлены. Живой прогон **D6 — `PASS`** (владелец, 2026-12-22; macOS arm64; цикл консультации 5.343 c; `verify` — `PASS`; содержательность подтверждена независимым ревью). Эксперименты POC и TC по-прежнему `NOT RUN`; Windows — `NOT RUN`.

ARCH-003.3 не принят. Исходный S4 INCONCLUSIVE. Новый S4 NOT RUN, допуск закрыт по [ревью F1–F3](../Reports/D3_READINESS_REVIEW.md).

Диагностический под-срез **ARCH-003.3-FIX-01** (`FIXED local`, без LLM): причина пустой комнаты исходного S4 доказана воспроизводимым контрольным сравнением — клиент OpenCode **не наполняет реестр MCP** из проектного `opencode.json` до `POST /api/location/reload`; путь по умолчанию `src code -- run` reload не выполняет (форма схемы `mcp.servers` vs `mcp.<name>` — **не причина**, обе нормализуются). Стенд теперь прогревает приватный сервер на профиль, форсирует reload, проверяет `GET /api/mcp` и запускает клиентов с `--server` (fail-fast **без расхода квоты** при отсутствии регистрации); парсер принимает реальное событие `text` (`part.text`). Локально — **115/115 тестов `PASS`**; **новый S4 — `NOT RUN`**, срез **не принят**. Отчёт — [`Reports/ARCH-003.3-FIX-01-RESULT.md`](../Reports/ARCH-003.3-FIX-01-RESULT.md).

| Область | Состояние |
|---|---|
| Архитектура | R3 закрыт, D3 утверждён для автономного P1 |
| Стек | Предложен, ADR-01…06 (см. [`Specs/TECHNOLOGY_STACK.md`](../Specs/TECHNOLOGY_STACK.md)) |
| Код Conclave | Продуктовый не начат; диагностический код: ARCH-003.1 принят (S1–S5 + S6 `PASS`); ARCH-003.2 принят (D1–D5 + D6 `PASS`); ARCH-003.3 + FIX-01 — локально `PASS` (115/115), повторный S4 `NO-GO` |
| Диагностика (POC) | `NOT RUN` |
| Приёмочные тесты (TC) | `NOT RUN` |

## 2. Уровни готовности

Определение уровней — [`Specs/IMPLEMENTATION_PLAN.md`](../Specs/IMPLEMENTATION_PLAN.md), Q-11.

| Уровень | Статус | Критерий окончания |
|---|---|---|
| Integration Spike | Частично выполнен, .3 на паузе | POC-01/02/03 на macOS Apple Silicon дают воспроизводимый профиль либо документированный блокер |
| First Useful Version | P1 разрешён, приёмка впереди | Человек подключает двух реальных специалистов, видит обсуждение и получает адресный ответ |
| Business MVP | Не начат | TC-01…14 и UX-TC-01…10 на macOS Apple Silicon |

## 3. Диагностические эксперименты (POC)

План — [`Specs/POC_PLAN.md`](../Specs/POC_PLAN.md). Все статусы `NOT RUN`.

| ID | Проверка | Статус |
|---|---|---|
| POC-01 | Контрольная пара Codex (два pid, nonce, авторство) | NOT RUN |
| POC-02 | Настоящий Codex ↔ Sourcecraft (двусторонний MCP) | NOT RUN |
| POC-03 | Адресное пробуждение без фоновой генерации | NOT RUN |
| POC-04 | Сохранённый контекст / resume | NOT RUN |
| POC-05 | Работающий агент (очередь, граница хода) | NOT RUN |
| POC-06 | Нативные потомки (субагенты) | NOT RUN |
| POC-07 | Три специалиста одной роли (независимость) | NOT RUN |
| POC-08 | Ресурсы и экономика (0/1/3 активных) | NOT RUN |
| POC-09 | Повреждение последовательности доставки | NOT RUN |

Первый срез: [`Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](../Tasks/Archive/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md) — статус `ACCEPTED` (S1–S5 `PASS` 14/14; S6 `PASS` на macOS arm64 / `src` 0.0.136 / OpenCode 2.0.27 / профиль B; Windows `NOT RUN`). Результат — [`Reports/ARCH-003.1-RESULT.md`](../Reports/ARCH-003.1-RESULT.md).

Второй срез: [`Tasks/Archive/ARCH-003.2_TWO_AGENT_DIALOGUE.md`](../Tasks/Archive/ARCH-003.2_TWO_AGENT_DIALOGUE.md) — статус `ACCEPTED` (D1–D5 `PASS` 68/68; D6 `PASS` на macOS arm64; Windows `NOT RUN`). Результат — [`Reports/ARCH-003.2-RESULT.md`](../Reports/ARCH-003.2-RESULT.md).

## 4. Приёмочные тесты

Все TC-01…18 — `NOT RUN`. Трассировка — [`Specs/IMPLEMENTATION_PLAN.md`](../Specs/IMPLEMENTATION_PLAN.md), таблица «Трассировка приёмки».

## 5. Следующий шаг

Передать [CON-P1-001](../Tasks/CON-P1-001.md) разработчику по [промпту](../Tasks/CON-P1-001_SOURCECRAFT.md). Задача READY. Ожидается отчёт о запуске, блокировке root и остановке на macOS Apple Silicon.

## 6. Оставшиеся проверки

D0 — отдельно согласовать среды и расходы перед живыми пробами. D1 — POC-01/02/03 на macOS Apple Silicon при приёмке адаптеров. D2 — собственное ядро выбрано, TC-11 и POC-09 остаются открытыми. [Порядок работ](ROADMAP.md).
