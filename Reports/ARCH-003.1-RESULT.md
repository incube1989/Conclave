# ARCH-003.1 · SourceCraft MCP Probe — Result

**Статус: `READY_FOR_LIVE_CHECK`** — диагностический код готов, S1–S5 `PASS` на macOS arm64 (Node 24.22.0). S6 (живой прогон `src do`) — `NOT RUN`, выполняет владелец. Движок `src do` — `UNKNOWN`.

| | |
|---|---|
| Задача | [`Tasks/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md`](../Tasks/ARCH-003.1_SOURCECRAFT_MCP_PROBE.md) |
| Фаза | Integration Spike |
| Дата (UTC) | 2026-12-21 |
| Ветка | `spike/ARCH-003.1-sourcecraft-mcp` (база `main`, HEAD `ffc6f1b`) |
| Commit/push/PR | Не создавались (по инструкции) |

## 1. Фактическое окружение

| Компонент | Значение |
|---|---|
| ОС | macOS Sonoma 14.7.6, `arm64` (Apple Silicon) |
| Node.js | v24.22.0 (`/Users/ivanpresnov/.node/bin/node`) |
| npm | 11.19.1 |
| TypeScript | 5.9.3 (dev) |
| @types/node | 24.19.5 (dev) |
| MCP SDK | не использовался (см. §6) |
| `src` CLI (SourceCraft) | **отсутствует в PATH** (`src: command not found`) |
| `codex` CLI | не проверялся в этой задаче |

Установка зависимостей выполнена локально по явному разрешению владельца: `npm install` (только объявленные devDependencies `typescript` ^5 и `@types/node` ^24, без глобальных установок). Создан `package-lock.json`.

## 2. Созданные и изменённые файлы

Созданы:
- [`src/probe.ts`](../src/probe.ts) — stdio MCP-сервер (инструмент `brief`), JSON-RPC 2.0 без внешних зависимостей.
- [`src/journal.ts`](../src/journal.ts) — JSONL-журнал и сверка `session_id` + SHA-256(nonce).
- [`scripts/verify.ts`](../scripts/verify.ts) — CLI сверки ответа клиента с журналом.
- [`test/probe.test.ts`](../test/probe.test.ts) — изолированные тесты S1–S5 (реальный дочерний процесс).
- [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json) — переносимый шаблон MCP-конфигурации (формат реального `src` — `UNKNOWN`).

Изменены:
- [`package.json`](../package.json) — исправлена команда `test` для Node 24; добавлены `probe`, `verify`; `clean` сделан переносимым.
- [`README.md`](../README.md) — раздел ARCH-003.1 с шагами живого прогона.

Не изменялись: `Specs/`, `Tasks/`, `.gitignore` (`.conclave-local/` уже игнорируется — строка 160). `dist/` в Git не попадает.

## 3. Определение движка `src do`

`src` не установлен в этом окружении, поэтому фактический движок по умолчанию **не подтверждён**: статус `UNKNOWN`. Поведение upstream OpenCode за поведение SourceCraft не выдаётся.

Что должен проверить владелец (после установки CLI), до шага S6:
1. `src --version` и `src do --help` — зафиксировать версию и поддерживаемые флаги.
2. Как `src do` выбирает движок по умолчанию (конфиг/переменная/профиль) — записать фактическое значение.
3. Поддерживается ли **локальная** конфигурация MCP для headless-запуска и как выбирается профиль (локальный профиль предпочтительнее глобального).
4. Зафиксировать формат регистрации внешнего stdio-MCP (см. шаблон в `examples/`).

Если в установленной сборке документирован только HTTP-транспорт — это отдельный результат; тогда нужен минимальный HTTP-вариант (сейчас не строится, чтобы не держать два транспорта заранее).

## 4. Результаты проверок S1–S5

Все проверки — реальный дочерний процесс stdio, без LLM и сетевых вызовов моделей. Команда запуска набора: `npm test`.

| ID | Проверка | Команда | Результат |
|---|---|---|---|
| S1 | Чистый запуск из корня, нет сетевых вызовов моделей | `npm test` | **PASS** — одна документированная команда; статическая проверка отсутствия `node:http/https/net/tls/dgram` в `src/probe.ts` |
| S2 | Согласование версии, `tools/list`, `tools/call` | `npm test` (S2) | **PASS** — виден ровно один `brief`; ответ — валидный JSON |
| S3 | Два процесса A и B | `npm test` (S3) | **PASS** — свои профили и `session_id`; повтор в процессе сохраняет `session_id`, меняет `nonce` |
| S4 | Ошибки и сверка | `npm test` (S4a–S4d) | **PASS** — отклонены: аргументы с `pid`, неизвестный инструмент, неверный/отсутствующий профиль, изменённый `nonce`, чужой `session_id`; корректная сверка успешна |
| S5 | Гигиена | `npm test` (S5a–S5d) | **PASS** — stdout только протокол; EOF завершает процесс; журнал игнорируется Git; запуск из пути с пробелами работает |

Сводка `npm test`: `tests 11 · pass 11 · fail 0`. `npm run typecheck` — OK, `npm run build` — OK.

### Наблюдения (ручной прогон протокола)

```
$ printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"brief","arguments":{}}}' \
  | CONCLAVE_PROFILE=B CONCLAVE_RUN_MODE=manual node dist/src/probe.js
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"conclave-probe","version":"0.1.0"}}}
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\"workspace\":\"lab\",\"channel\":\"general\",\"pid\":\"B\",\"role\":\"Architect\",\"session_id\":\"680f865d-0d6d-4f17-b540-7bb64c4779dc\",\"nonce\":\"<16 random bytes hex>\"}"}],...}}
```

Запись журнала (сырой `nonce` не сохраняется — только SHA-256):

```
{"ts":"2026-12-21T22:25:10.273Z","session_id":"680f865d-0d6d-4f17-b540-7bb64c4779dc","profile":"B","method":"tools/call","tool":"brief","result":"ok","nonce_sha256":"7718faa43e163e1746d8b2594c7f03195a4ad8a36f53703da38cadafd52c627f"}
```

Сверка (`node dist/scripts/verify.js`):

| Вход | `ok` | `reason` | exit |
|---|---|---|---|
| корректные `session_id` + `nonce` | `true` | `match` | 0 |
| изменённый `nonce` | `false` | `nonce_mismatch` | 1 |
| чужой `session_id` | `false` | `no_matching_record` | 1 |

## 5. Инструкции для ручного живого прогона (S6) — macOS

Абсолютные пути для этого Mac:

- Node: `/Users/ivanpresnov/.node/bin/node`
- Точка входа сервера: `/Users/ivanpresnov/Projects/Conclave/dist/src/probe.js`
- Сверка: `/Users/ivanpresnov/Projects/Conclave/dist/scripts/verify.js`

Порядок:

```sh
cd /Users/ivanpresnov/Projects/Conclave
npm run build

# 1) Проверить сервер вручную (без LLM)
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"brief","arguments":{}}}' \
  | CONCLAVE_PROFILE=B CONCLAVE_RUN_MODE=manual /Users/ivanpresnov/.node/bin/node dist/src/probe.js

# 2) Зарегистрировать stdio-MCP в ЛОКАЛЬНОЙ (не глобальной) конфигурации src,
#    профиль B: command=/Users/ivanpresnov/.node/bin/node,
#    args=["/Users/ivanpresnov/Projects/Conclave/dist/src/probe.js"],
#    env CONCLAVE_PROFILE=B, CONCLAVE_RUN_MODE=manual.
#    Шаблон: examples/sourcecraft-mcp.example.json (формат реального src — UNKNOWN).

# 3) Открыть НОВЫЙ сеанс src do с промптом:
#    «Используй только инструмент brief MCP-сервера conclave. Вызови его один раз
#     с пустым объектом. Верни полученный JSON без изменений. Если инструмент
#     недоступен, верни MCP_UNAVAILABLE. Не выполняй команды, не читай файлы и не
#     имитируй ответ.»

# 4) Сверить пару session_id + nonce из ответа модели с журналом:
node dist/scripts/verify.js --session <session_id> --nonce <nonce>
#    либо: node dist/scripts/verify.js --json-file /path/to/model-response.json
#    ожидается: {"ok":true,"reason":"match"}, exit 0

# 5) Отключить профиль B — вернуть MCP-конфигурацию в исходное состояние.
```

Как **не** менять глобальный профиль: правьте только локальный конфиг проекта/сеанса `src`; перед шагом 2 сделайте резервную копию файла конфигурации; после шага 5 удалите добавленную секцию `conclave-probe` и убедитесь, что поведение `src do` вернулось к исходному. Не выполняйте глобальный вход/генерацию и не трогайте чужие учётные данные.

Критерий успеха S6: в ручном журнале (`.conclave-local/manual/probe.jsonl`) есть запись `result:"ok"` для профиля B, и пара `session_id` + SHA-256(`nonce`) из ответа модели совпадает. Прямой вызов Node, тестовый клиент или чтение файла за S6 не засчитываются. Успешный S6 не закрывает POC-02/TC-02/wake/resume/нативных субагентов.

## 6. Ограничения

- **Движок `src do` — `UNKNOWN`** (CLI отсутствует). Формат реальной MCP-конфигурации `src` не подтверждён; шаблон в `examples/` — ориентировочный.
- **Windows — `NOT RUN`.** Код переносим (Node-скрипты, без `rm`/shell-глоба, `path`/`fileURLToPath`, `process.execPath`), но на Windows не проверялся.
- **MCP-совместимость — частичная.** Реализовано подмножество: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; используется `protocolVersion: "2024-11-05"`. Полная совместимость MCP не заявляется; официальный MCP SDK не применялся (узкая проба допускает JSON-RPC без зависимостей).
- Профиль `A/B` — метки эксперимента, не доказательство защищённой идентичности. Сверка `session_id`+`nonce` служит диагностике пути вызова, не защитой от подделки агентом с полным доступом к машине.
- Наблюдения S1–S5 относятся только к комбинации macOS arm64 + Node 24.22.0.

## 7. Архитектурные замечания

1. **Регрессия Node 24.** Команда `node --test dist/test/` на Node 24.22.0 падает с `MODULE_NOT_FOUND` (позиционный путь-каталог больше не трактуется как корень поиска тестов). Исправлено на переносимый вариант `node --test "dist/test/**/*.test.js"` (глоб раскрывает сам Node, двойные кавычки предотвращают раскрытие shell — одинаково работает в zsh и cmd). Затронут `package.json`.
2. **stdio выбран осознанно** для этой пробы: нет постоянно запущенного HTTP-сервиса. Общее направление продукта (Streamable HTTP) здесь не реализуется; при подтверждении HTTP-only у `src` — отдельный минимальный HTTP-вариант.
3. **Гигиена журнала.** Разделение каталогов `.conclave-local/manual` и `.conclave-local/test`; в журнал пишутся только UTC-время, `session_id`, профиль, метод, имя инструмента, результат и SHA-256 nonce. Секреты/промпты/полные RPC/окружение не сохраняются.
4. **Устойчивость к cwd/пробелам.** Пути к точке входа и журналу вычисляются от расположения модуля (`import.meta.url`), а не от cwd; проверено на каталоге с пробелами.
5. **Следующий срез** — обмен вопрос/ответ двух независимых клиентов через общую комнату — отдельное ТЗ.

## 8. Следствие

Срез готов к ручной проверке владельцем (`READY_FOR_LIVE_CHECK`). Статусы POC-02 и TC-02 не меняются (`NOT RUN`). Дополнительная реализация не выполнялась.
