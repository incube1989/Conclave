# ARCH-003.3-FIX-01 · Регистрация MCP и реальный JSON OpenCode — Result

23.12.2026 · Integration Spike · статус: **FIXED (local) · S4 `NOT RUN` · срез не принят**

Родитель: [ARCH-003.3](ARCH-003.3_SESSION_RESUME.md). ТЗ: [`Tasks/ARCH-003.3-FIX-01_MCP_REGISTRATION.md`](../Tasks/ARCH-003.3-FIX-01_MCP_REGISTRATION.md). Базовый проверенный код: `c1c49f7`; текущая база: `e3bcade`. Ветка: `spike/ARCH-003.3-session-resume`.

## 1. Фактическое окружение

| Параметр | Значение |
|---|---|
| ОС | macOS Sonoma (arm64) |
| Node.js | v24.22.0 (`/Users/ivanpresnov/.node/bin/node`) |
| `src` (SourceCraft) | 0.0.136 · git `2c76d77a28cd026e7564d9ae7eaab7320eb381c6` · build 2026-12-18 · Go 1.27.4 · darwin/arm64 |
| OpenCode | v2.0.27 (`…/sourcecraft/bin/opencode`) |
| База git | `e3bcade` (на ветке `spike/ARCH-003.3-session-resume`) |
| Рабочее дерево | изменено 5 файлов, **не закоммичено** (ожидает ревью) |

Модельные задания, субагенты и `src do/run` с моделью **не запускались**. Все пробы — штатная локальная диагностика (`--version`, `serve`, `api`, `GET /api/mcp`, `POST /api/location/reload`), без расхода модельной квоты.

## 2. Причина (гипотезы и контрольное сравнение)

Симптом исходного S4 (`run-2026-12-22T22-16-21-622Z-3df7b2`): A1 завершился `exit 0`, внешний ID извлечён, но комната и журнал MCP пусты; экспорт сессии A1 показал **5 вызовов, все — `execute` (встроенный), ноль `brief`/`send`/`inbox`** → сервер `conclave` **не был зарегистрирован клиентом**. Стенд ARCH-003.2 (`src do`) регистрировал MCP и работал.

Проверены две гипотезы:

- **Гипотеза A — форма схемы конфигурации** (legacy `mcp.<name>` вместо канонической `mcp.servers.<name>`). **Опровергнута контрольным опытом:** `debug config` нормализует **обе** формы в `mcp.servers.conclave`, и после reload **обе** регистрируются (`{"name":"conclave","status":{"status":"connected"}}`). Форма схемы — **не причина**; переход на каноническую `mcp.servers` сделан как выравнивание корректности (её пишет `mcp add`), а не как фикс.
- **Гипотеза B — клиент не наполняет реестр MCP из проектного `opencode.json` до `POST /api/location/reload`.** **Подтверждена воспроизводимо (дважды, канонический и legacy конфиг).**

**Вывод:** причиной был **отсутствующий `location/reload`**. Путь по умолчанию `src code -- run` (фоновая служба) не выполняет reload, поэтому проектная MCP `conclave` не попадала в реестр клиента и A1 получал 0 инструментов `conclave`. Успех ARCH-003.2 объясняется иным путём запуска (`src do`), который регистрацию выполняет.

## 3. Команды диагностики (без LLM)

Изолированный стенд вне репозитория, канонический конфиг `mcp.servers.conclave`, cwd профиля A:

```sh
src code --skip-update -- serve --port 0                 # приватный сервер, URL+password в stdout
src code --skip-update -- api --server <url> GET  /api/mcp
src code --skip-update -- api --server <url> POST /api/location/reload --data '{}'
src code --skip-update -- api --server <url> GET  /api/mcp
```

Обезличенный результат (значения URL/password не сохраняются):

```text
serve_url_present=yes  serve_password_present=yes
BEFORE_RELOAD={"location":{...},"data":[]}
reload_sent=yes
AFTER_RELOAD ={"location":{...},"data":[{"name":"conclave","status":{"status":"connected"}}]}
```

Контрольный опыт с **legacy** `mcp.conclave` дал **тот же** результат (пусто до reload → `connected` после), а `debug config` показал нормализацию в `mcp.servers.conclave`. Процессы проб после проверки остановлены; чужие/общие сервисы (`serve --service`, `serve --stdio`, `serve --port 4599`) не трогались.

## 4. Изменения (5 файлов, 566 вставок / 42 удаления)

- [`scripts/session-stand.ts`](../scripts/session-stand.ts)
  - Preflight через реальный клиент (без LLM): на каждый профиль — приватный сервер (`serve --port 0`) в его cwd, `POST /api/location/reload`, затем `GET /api/mcp`; успех — только если в реестре есть `conclave`. Клиенты A1/B/A2 запускаются **с `--server <url>`** (рабочая область профиля с зарегистрированным MCP), а не через фоновую службу.
  - Типизированный результат `WarmupResult` (`ok` / `ok:false, reason`): различает **ошибку запуска** (`spawn failed: …`, напр. отсутствующий executable) и **незарегистрированный сервер**; и то и другое — **fail-fast без расхода квоты** (`aborted: MCP preflight failed: …`).
  - Preflight **вынесен за пределы модельного бюджета** (до `deadlineMono`): он не тратит квоту и не срывает проверку бюджета R2.
  - Гигиена процессов: клиенты и приватные серверы запускаются `detached` (своя группа процессов); остановка — по **группе** (`process.kill(-pid, …)`), поэтому «внучатый» процесс `opencode` не остаётся сиротой (устранена утечка, наблюдавшаяся при пробе).
- [`src/session-verify.ts`](../src/session-verify.ts)
  - `ANSWER_ENVELOPE_TYPES = {message, text}`: реальное событие OpenCode `text` (текст в `part.text`) стало подтверждённым носителем финального ответа. `tool_use`/`reasoning`/`step_*`/неизвестные типы и не-assistant роли по-прежнему **не источник** (INCONCLUSIVE). Внешний ID читается из `sessionID`.
- [`test/stub-session.ts`](../test/stub-session.ts)
  - Читает **каноническую** схему `mcp.servers.conclave`; эмулирует `serve`/`api` (`/api/mcp` пуст до reload, `conclave` — после). Обезличенные фикстуры: `NO_MCP` (нет регистрации), `MCP_FOREIGN` (частичный каталог — только чужой сервер), `EVENT_FORMAT=opencode` (реальные `step_start`/`tool_use`/`text`), `FINAL_MODE=opencode`/`opencode_error`, `A2_WRONG_ID` (неверный внешний ID).
- [`test/session-verify.test.ts`](../test/session-verify.test.ts) — +1 unit-тест: реальный `text`/`tool_use` формат (промежуточный `text` игнорируется, tool output не источник, ошибка после текста → `error`, `sessionID` — идентичность, две различные id → ambiguous).
- [`test/session-lifecycle.test.ts`](../test/session-lifecycle.test.ts) — +5 lifecycle-тестов: реальный формат → `PASS`; ошибка после текста → `FAIL`; неверный ID A2 → `FAIL`; отсутствующий MCP → fail-fast без запусков; частичный (чужой) каталог → fail-fast.

## 5. Preflight: границы наблюдаемости

- Preflight подтверждает **регистрацию сервера `conclave` клиентом** для рабочей области профиля — через штатный `GET /api/mcp`.
- Штатный API отдаёт **имя и статус** сервера, но **не** `tools/list`; каталог инструментов через клиентский API недоступен. Поэтому preflight **не** выдаёт регистрацию процесса или прямой `tools/list` за доступность модели. Прямой `tools/list` сервера (`--prepare`) подтверждает каталог **самого сервера диалога** (`brief,inbox,send`), а не представление клиента.
- Возможность модели (`brief`/`send`/`inbox` реально вызваны моделью) preflight **не** доказывает — это проверяет только живой S4.

## 6. Тесты

```sh
npm run typecheck   # OK
npm run build       # OK
npm test            # 115/115 PASS
```

Сохранены все **109** прежних проверок (S1–S5, D1–D6, T1–T6, R1–R6, R3.1/R4.1/R6.1, R3.2/R4.2/R6.2, R3.3/R4.3, CLI, lifecycle) и добавлено **6** новых (1 unit + 5 lifecycle). Отложенная гонка `D4c` (`claimSlot`) — вне области, **не** закрыта.

## 7. Границы доказанного и ограничения

- Причина доказана воспроизводимым контрольным сравнением (reload — да/нет) и наблюдаемым следствием (0 инструментов `conclave` у A1 в исходном S4).
- Новый **S4 `NOT RUN`**; исходный S4 остаётся **INCONCLUSIVE**. Срез **не принят**.
- Windows — `NOT RUN`. Реальная валидность формата `opencode run --format json` для **модельного** вывода остаётся неподтверждённой (проверена лишь структура событий по обезличенным фикстурам и по ранее наблюдаемому экспорту).
- Preflight не подтверждает доступность модели (см. §5).

## 8. Затраты

Модельная квота — **0**. Использованы только локальные CLI-пробы. Пробы и их процессы удалены.

## 9. Точная команда следующего действия владельца

Новый `run_id`, отдельный каталог, без автоповторов, предел 180 c, пауза ≥ 5 c:

```sh
npm run build
node dist/scripts/session-stand.js --prepare --run-id <new_run_id> --pause-ms 5000 --timeout-ms 180000
node dist/scripts/session-stand.js --live    --run-id <new_run_id> --src /Users/ivanpresnov/sourcecraft/bin/src
node dist/scripts/session-stand.js --verify  --run-id <new_run_id>
```

При успешном preflight стенд запускает не более трёх клиентских заданий (A1/B/A2); при отсутствии регистрации MCP — немедленный abort без расхода квоты.

## 10. Передача архитектору

Передан diff (5 файлов, незакоммичено) и настоящий отчёт. **Коммит/push/merge не выполнялись.** Новый S4 — только после ревью и разрешения владельца.
