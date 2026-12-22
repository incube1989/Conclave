# ARCH-003.1 · Отчёт для архитектора ИИ (обновление: стенд S6 готов)

**Кому:** архитектор проекта Conclave · **От:** исполнитель (Developer) · **Дата (UTC):** 2026-12-22
**Срез:** ARCH-003.1 · **Фаза:** Integration Spike · **Ветка:** `spike/ARCH-003.1-sourcecraft-mcp`

> Полные детали — в [`Reports/ARCH-003.1-RESULT.md`](ARCH-003.1-RESULT.md). S6 не выполнялся исполнителем.

## 1. TL;DR

- Окружение подтверждено: **SourceCraft CLI 0.0.136**, **OpenCode v2.0.27**, macOS arm64, Node 24.22.0.
- Движок `src do` — **OpenCode** (по свидетельству владельца и справке CLI).
- Замечания архитектора закрыты: имя сервера → **`conclave`**; сверка S6 с **профилем B**; исключён зачёт прошлой записи (отдельный S6-журнал + сброс + метка старта + `--since`).
- Подготовлен изолированный стенд `.conclave-local/s6-experiment/` с проектным `opencode.json` (OpenCode-формат `mcp.<name> type: local`), глобальные настройки не тронуты.
- Локальные проверки: `npm run typecheck` OK, `npm run build` OK, `npm test` — **13/13 PASS**; сквозной сценарий сверки S6 (`match` / `profile_mismatch` / `stale_record`) — OK.
- **S6 — `NOT RUN`** (выполняет владелец). Windows — `NOT RUN`.

## 2. Что изменилось с прошлого отчёта

| Область | Изменение |
|---|---|
| Имя MCP-сервера | `conclave-probe` → **`conclave`** ([`src/probe.ts`](../src/probe.ts), тесты, README, пример). |
| Сверка | [`scripts/verify.ts`](../scripts/verify.ts) и [`src/journal.ts`](../src/journal.ts): добавлены `--profile`, `--since`, `--since-file`; причины `profile_mismatch`, `stale_record`. |
| Тесты | +2: S4e (профиль) и S4f (свежесть) — всего 13. |
| Стенд S6 | Создан `.conclave-local/s6-experiment/opencode.json` + отдельный `journal/` (вне Git). |
| Пример | [`examples/sourcecraft-mcp.example.json`](../examples/sourcecraft-mcp.example.json) переведён в OpenCode-формат. |

## 3. Подтверждённые факты окружения

- `src --version` → 0.0.136; `src reference` → `src do <message> [flags]` («Run OpenCode with a prompt in headless mode»).
- `opencode --version` → v2.0.27; `src paths` → OpenCode binary `/Users/ivanpresnov/Library/Application Support/sourcecraft/bin/opencode`, глобальный config dir `/Users/ivanpresnov/Library/Application Support/sourcecraft/opencode`.
- `opencode debug config` из каталога проекта показывает источник `document` = проектный `opencode.json` и нормализует `mcp.conclave` → `mcp.servers.conclave` (`type: local`, `command: [...]`, `environment: {...}`, `disabled: false`).
- `opencode debug paths` → config `/Users/ivanpresnov/.config/opencode` (глобальный), данные/состояние в `~/.local/share/opencode`.

## 4. Стенд S6

`.conclave-local/s6-experiment/opencode.json` (абсолютные пути этого Mac):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "conclave": {
      "type": "local",
      "command": ["/Users/ivanpresnov/.node/bin/node", "/Users/ivanpresnov/Projects/Conclave/dist/src/probe.js"],
      "environment": {
        "CONCLAVE_PROFILE": "B",
        "CONCLAVE_JOURNAL_DIR": "/Users/ivanpresnov/Projects/Conclave/.conclave-local/s6-experiment/journal"
      },
      "enabled": true
    }
  }
}
```

Запуск (одна команда): `cd` в каталог стенда → `rm -f journal/probe.jsonl` → запись метки старта → `src do "<промпт>"`. Проверка: `verify --dir …/journal --profile B --since-file …/session-start.txt --session <sid> --nonce <nonce>`. Отключение: удалить каталог стенда. Полностью — в §6 [`Reports/ARCH-003.1-RESULT.md`](ARCH-003.1-RESULT.md).

## 5. Доказательства (без LLM)

- `opencode debug config` подтверждает обнаружение проектного конфига и корректный MCP-раздел `conclave`.
- `npm test` → `tests 13 · pass 13 · fail 0`.
- Сквозной локальный прогон сверки S6 (протокольный `brief`, без `src do`): `match` (exit 0), `profile_mismatch` (exit 1), `stale_record` (exit 1). Сырой `nonce` в журнал не пишется.

## 6. Риски и открытые вопросы к архитектору

1. **Обнаружение проектного конфига обёрткой `src do`** подтверждено косвенно (OpenCode находит `opencode.json` из cwd; `src do` использует cwd как workspace). Живой прогон S6 подтвердит фактически. Если обёртка переопределяет workspace — потребуется иной способ монтирования конфигурации.
2. **HTTP-only транспорт** у сборки: если stdio-сервер не загрузится, нужен минимальный HTTP-вариант (отдельный срез).
3. **Официальный MCP SDK:** оставляем JSON-RPC без SDK (KISS) или переходим на SDK при стабилизации протокола.
4. **Windows:** переносимость кода есть, статус `NOT RUN`.

## 7. Итог

Стенд S6 готов и изолирован; локальные проверки зелёные; глобальные настройки не менялись. Ожидается живой прогон владельцем; POC-02/TC-02 остаются `NOT RUN`. Commit/push/PR не создавались.
