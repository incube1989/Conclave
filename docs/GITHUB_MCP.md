# GITHUB_MCP · Глобальное подключение официального GitHub MCP Server

Обновлено: 2026-12-21 · dev-инструмент (issues, PR, код, Actions).
Настроено **глобально на этом Mac** — для всех проектов, а не только для текущего.
Это **не** часть продукта Conclave; у Conclave собственный MCP-протокол (см. `Specs/ARCHITECTURE.md`).

## Что используем

Официальный сервер **[`github/github-mcp-server`](https://github.com/github/github-mcp-server)** в удалённом режиме.

- Endpoint: `https://api.githubcopilot.com/mcp/` (Streamable HTTP), хостит GitHub.
- Аутентификация: fine-grained **PAT** (bearer). Целевой хост — **github.com**.
- Без Docker и Go.

## Куда прописано (глобально)

Хост — расширение **SourceCraft Code Assistant** (форк Roo Code) в VS Code.
Глобальные MCP-серверы хранятся в файле:

```
/Users/ivanpresnov/Library/Application Support/Code/User/globalStorage/yandex-cloud.sourcecraft-code-assist/settings/mcp_settings.json
```

Этот файл применяется ко **всем** проектам (в отличие от рабочего `.vscode/mcp.json`).

### Добавленная запись

```json
"github": {
  "type": "streamable-http",
  "url": "https://api.githubcopilot.com/mcp/",
  "headers": { "Authorization": "Bearer PASTE_YOUR_GITHUB_PAT_HERE" },
  "disabled": false,
  "alwaysAllow": [],
  "disabledTools": []
}
```

Форк поддерживает `type` = `stdio` | `sse` | `streamable-http`. Интерполяция `${env:VAR}` **не** поддерживается — токен хранится в файле буквально.

## 1. Создать PAT

- Fine-grained token: <https://github.com/settings/personal-access-tokens/new>
- Минимальные права (расширять по мере необходимости): `repo`, `workflow`, `read:org`, `project`, `gist`.

## 2. Вставить PAT

Заменить `PASTE_YOUR_GITHUB_PAT_HERE` на свой токен — одним из способов:

- **UI:** Command Palette → **MCP Servers** (`sourcecraft-code-assist.mcpButtonClicked`) → сервер `github` → редактировать заголовок `Authorization`.
- **Файл:** открыть `mcp_settings.json` по пути выше и заменить плейсхолдер.

Токен не коммитить и не вставлять в переписку.

## 3. Применить и проверить

1. Перезагрузить окно VS Code (или «Restart MCP Servers» в MCP-панели).
2. Убедиться, что сервер `github` активен и инструменты появились.
3. Пробный запрос: «List my GitHub repositories» / «Show recent issues in incube1989/Conclave».

## 4. Ограничение контекста

Сервер регистрирует много инструментов. Ограничить наборы заголовком в записи `headers`, например:

```json
"headers": {
  "Authorization": "Bearer <PAT>",
  "X-MCP-Toolsets": "repos,issues,pull_requests"
}
```

Наборы по умолчанию: `context, repos, issues, pull_requests, users`.

## 5. Безопасность

- Отдельный токен под проект, минимальные права, периодическая ротация.
- `alwaysAllow` оставлен пустым: опасные инструменты (создание issue/PR, запись файлов) требуют подтверждения. Добавлять в `alwaysAllow` только безопасные инструменты.
- Резервная копия исходного `mcp_settings.json` создана рядом (`*.bak-<timestamp>`).

## 6. Диагностика

| Симптом | Причина | Действие |
|---|---|---|
| 401 Unauthorized | плейсхолдер не заменён / токен истёк / нет scope | вставить актуальный PAT с нужными правами |
| Сервер не появился | нужна перезагрузка | reload window / restart MCP servers |
| Нет инструментов | недостаточно scope | добавить scope |
| Большой контекст | все инструменты | задать `X-MCP-Toolsets` |

## Другие хосты (если понадобится)

- **OpenAI Codex** — `~/.codex/config.toml`: `[mcp_servers.github]` c `url` и `bearer_token_env_var`.
- **SourceCraft OpenCode** — `opencode.json`: `mcp.github` c `type: "remote"`, `oauth: false`, `headers.Authorization`.

## Ссылки

- Репозиторий: <https://github.com/github/github-mcp-server>
- Установка в Codex / OpenCode — в `docs/installation-guides/` репозитория сервера.
