# ARCH-003.3-FIX-01 · Отчёт для архитектора ИИ (MCP registration fixed · parser adapted · local PASS · new S4 NOT RUN)

**Кому:** системный архитектор проекта Conclave · **От:** исполнитель (Developer) · **Дата (UTC):** 2026-12-29
**Срез:** ARCH-003.3-FIX-01 (под-срез ARCH-003.3) · **Фаза:** Integration Spike · **Ветка:** `spike/ARCH-003.3-session-resume`
**Базовый SHA (до фикса):** `573568a` · **Коммит фикса:** `da72842` · **Статус:** **`FIXED (local) · new S4 NOT RUN · срез не принят`**

> Полные детали — в [`Reports/ARCH-003.3-FIX-01-RESULT.md`](ARCH-003.3-FIX-01-RESULT.md) и в addendum [`Reports/ARCH-003.3-ARCHITECT-HANDOFF.md`](ARCH-003.3-ARCHITECT-HANDOFF.md) (§9).
> ТЗ: [`Tasks/ARCH-003.3-FIX-01_MCP_REGISTRATION.md`](../Tasks/ARCH-003.3-FIX-01_MCP_REGISTRATION.md).

## 1. TL;DR

- Исходный S4 (`run-2026-12-22T22-16-21-622Z-3df7b2`) дал **INCONCLUSIVE**: A1 завершился `exit 0`, но получил **0 инструментов `conclave`** (5 вызовов `execute`), комната и журнал MCP пусты.
- **Причина доказана** воспроизводимым контрольным сравнением (без LLM): клиент OpenCode **не наполняет реестр MCP** из проектного `opencode.json` до `POST /api/location/reload`; путь по умолчанию `src code -- run` (фоновая служба) reload не выполняет.
- **Исправлено:** стенд прогревает приватный сервер на профиль, форсирует reload, проверяет `GET /api/mcp` и запускает клиентов с `--server`; **fail-fast без расхода квоты** при отсутствии регистрации. Парсер принимает реальное событие `text` (`part.text`).
- Локально **115/115 `PASS`** (109 прежних сохранены). **Новый S4 — `NOT RUN`**, исходный S4 остаётся `INCONCLUSIVE`, срез **не принят**.
- Затраты модельной квоты — **0**. Коммит запушен в рабочую ветку; merge/PR не выполнялись.

## 2. Причина (гипотезы и контрольное сравнение)

| Гипотеза | Как проверена | Результат |
|---|---|---|
| **A. Форма схемы** (legacy `mcp.<name>` вместо канонической `mcp.servers.<name>`) | Изолированная проба с **обеими** формами; `debug config` | **Опровергнута**: обе формы нормализуются в `mcp.servers.conclave` и после reload регистрируются. Форма схемы — **не причина** (переход на каноническую — выравнивание корректности, её пишет `mcp add`) |
| **B. Нет `location/reload`** | Приватный сервер; `GET /api/mcp` **до** и **после** `POST /api/location/reload` | **Подтверждена** (дважды): до reload `{"data":[]}`, после — `{"name":"conclave","status":{"status":"connected"}}` |

**Вывод:** причина — **отсутствующий `location/reload`**. Путь `src code -- run` не выполняет reload → проектная MCP `conclave` не попадала в реестр клиента → A1 получал 0 инструментов. Успех ARCH-003.2 (`src do`) объясняется иным путём запуска.

Обезличенные свидетельства (значения URL/password не сохраняются):
```text
BEFORE_RELOAD={"location":{...},"data":[]}
AFTER_RELOAD ={"location":{...},"data":[{"name":"conclave","status":{"status":"connected"}}]}
```

## 3. Что изменено (9 файлов, +695/−49; коммит `da72842`)

| Файл | Изменение |
|---|---|
| [`scripts/session-stand.ts`](../scripts/session-stand.ts) | Preflight через реальный клиент: приватный сервер на профиль (`serve --port 0`) + `POST /api/location/reload` + проверка `GET /api/mcp`; клиенты A1/B/A2 — с `--server`; типизированный `WarmupResult` (`spawn failed` vs «не зарегистрирован») → **fail-fast без квоты**; preflight **вне** модельного бюджета; остановка по **группе процессов** (устранена утечка «внучатого» `opencode`) |
| [`src/session-verify.ts`](../src/session-verify.ts) | `ANSWER_ENVELOPE_TYPES = {message, text}` — реальное событие `text` (`part.text`) как подтверждённый носитель; `tool_use`/`reasoning`/`step_*`/неизвестные типы и не-assistant роли — **не источник** |
| [`test/stub-session.ts`](../test/stub-session.ts) | Читает канонический `mcp.servers.conclave`; эмуляция `serve`/`api` (`/api/mcp` пуст до reload); обезличенные фикстуры `NO_MCP`, `MCP_FOREIGN`, `EVENT_FORMAT=opencode`, `FINAL_MODE=opencode\|opencode_error`, `A2_WRONG_ID` |
| [`test/session-verify.test.ts`](../test/session-verify.test.ts) | +1 unit: реальный `text`/`tool_use` (промежуточный `text` игнорируется, tool output не источник, ошибка после текста → `error`, `sessionID` — идентичность, две id → ambiguous) |
| [`test/session-lifecycle.test.ts`](../test/session-lifecycle.test.ts) | +5 lifecycle: реальный формат → `PASS`; ошибка после текста → `FAIL`; неверный ID A2 → `FAIL`; отсутствующий MCP → fail-fast без запусков; частичный (чужой) каталог → fail-fast |
| [`Reports/ARCH-003.3-FIX-01-RESULT.md`](ARCH-003.3-FIX-01-RESULT.md) | Новый отчёт с версиями, SHA, командами, свидетельствами, изменениями, тестами, ограничениями, затратами |
| [`docs/PROJECT_STATUS.md`](../docs/PROJECT_STATUS.md), [`README.md`](../README.md), [`Reports/ARCH-003.3-ARCHITECT-HANDOFF.md`](ARCH-003.3-ARCHITECT-HANDOFF.md) | Обновление статуса/описания; addendum §9 — **история не переписана** |

## 4. Проверки

```sh
npm run typecheck   # OK
npm run build       # OK
npm test            # 115/115 PASS (109 прежних сохранены)
```

Реальный preflight-механизм подтверждён на **настоящем** `src` 0.0.136 / OpenCode 2.0.27 (macOS arm64, Node v24.22.0) — см. §2. Отложенная гонка `D4c` (`claimSlot`) — вне области, **не** закрыта.

## 5. Границы доказанного и ограничения

- Preflight подтверждает **регистрацию сервера `conclave` клиентом** для рабочей области профиля — через штатный `GET /api/mcp`. Штатный API отдаёт **имя и статус**, но **не** `tools/list`; каталог инструментов через клиентский API недоступен, поэтому preflight **не** выдаёт регистрацию процесса или прямой `tools/list` за доступность модели. Прямой `tools/list` (`--prepare`) подтверждает каталог **сервера диалога**, а не представление клиента.
- **Доступность модели** (`brief`/`send`/`inbox` реально вызваны моделью) preflight **не** доказывает — это проверяет только живой S4.
- Реальная валидность **модельного** вывода в формате `opencode run --format json` остаётся неподтверждённой (структура событий проверена по обезличенным фикстурам и ранее наблюдаемому экспорту сессии).
- Windows — `NOT RUN`.

## 6. Артефакты

Код: [`scripts/session-stand.ts`](../scripts/session-stand.ts), [`src/session-verify.ts`](../src/session-verify.ts).
Тесты: [`test/stub-session.ts`](../test/stub-session.ts), [`test/session-verify.test.ts`](../test/session-verify.test.ts), [`test/session-lifecycle.test.ts`](../test/session-lifecycle.test.ts).
Отчёты: [`Reports/ARCH-003.3-FIX-01-RESULT.md`](ARCH-003.3-FIX-01-RESULT.md), [`Reports/ARCH-003.3-ARCHITECT-HANDOFF.md`](ARCH-003.3-ARCHITECT-HANDOFF.md) (§9), [`docs/PROJECT_STATUS.md`](../docs/PROJECT_STATUS.md).
Коммит: `da72842` (ветка `spike/ARCH-003.3-session-resume`).

## 7. Стоимость и команда следующего действия (S4, владелец)

Модельная квота — **0**. Новый `run_id`, отдельный каталог, без автоповторов, предел 180 c, пауза ≥ 5 c:

```sh
npm run build
node dist/scripts/session-stand.js --prepare --run-id <new_run_id> --pause-ms 5000 --timeout-ms 180000
node dist/scripts/session-stand.js --live    --run-id <new_run_id> --src /Users/ivanpresnov/sourcecraft/bin/src
node dist/scripts/session-stand.js --verify  --run-id <new_run_id>
```

При отсутствии регистрации MCP стенд завершается **немедленно** без расхода квоты.

## 8. Открытые вопросы к архитектору

1. Достаточно ли preflight (регистрация `conclave` в `GET /api/mcp`) как гарантии перед платным запуском, учитывая, что штатный API не отдаёт `tools/list`?
2. Подтверждаете ли принятие реального события `text` (`part.text`) как единственного подтверждённого носителя финального ответа A2 (при исключении `tool_use`/`reasoning`/неизвестных типов)?
3. Согласны ли с тем, что форма схемы (`mcp.servers` vs `mcp.<name>`) — не причина, а причина — отсутствие `location/reload`?
4. Оставить ли бюджет 180 c / паузу ≥ 5 c без изменений для нового S4?

## 9. Итог

Под-срез **ARCH-003.3-FIX-01**: причина доказана и исправлена, парсер адаптирован к реальному формату, локально **115/115 `PASS`**. **Новый S4 — `NOT RUN`**, исходный S4 — `INCONCLUSIVE`, срез **не принят**. Коммит `da72842` запушен в `spike/ARCH-003.3-session-resume` для проверки архитектором; merge/PR не выполнялись. POC-01/02/06 и TC не закрываются автоматически; Windows — `NOT RUN`.
