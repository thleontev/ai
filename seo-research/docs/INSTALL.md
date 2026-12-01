# Установка и проверка

[English installation guide](INSTALL.en.md)

Требуются Git, Node.js 22.13 или новее с npm и OpenCode **2.4.3**.
CI использует актуальный patch-релиз Node 22. Установите Node и OpenCode
из официальных источников и проверьте доступность команд в PATH.
[Node.js](https://nodejs.org/en/download) · [Установка OpenCode](https://opencode.ai/docs/).

После клонирования перейдите в каталог проекта `seo-research/`. Все команды
ниже выполняются из него. Установка зависимостей и npm audit обращаются к
npm registry; тесты и offline-цикл используют fixtures и не требуют ключей
или доступа к API Яндекса.

## Windows PowerShell 5.1

```powershell
node --version
npm.cmd --version
opencode.cmd --version
npm.cmd run setup
npm.cmd run check
npm.cmd test
npm.cmd run offline
npm.cmd audit --omit=dev --prefix mcp/yandex-analytics
```

Примеры используют `npm.cmd` и `opencode.cmd`, устанавливаемые npm.
При установке OpenCode отдельным бинарным файлом используйте `opencode.exe`.
В сценариях автоматизации проверяйте `$LASTEXITCODE` после каждой команды.

## Linux (Bash)

```bash
node --version
npm --version
opencode --version
npm run setup
npm run check
npm test
npm run offline
npm audit --omit=dev --prefix mcp/yandex-analytics
```

## Настройка OpenCode v2

Конфигурация рабочего пространства — `opencode.json` или `opencode.jsonc`;
оба файла исключены из Git. Создайте `opencode.json` по шаблону.
Если конфигурация уже существует, объедините только запись
`mcp.servers.yandex-analytics` с действующими настройками. Генератор не
перезаписывает существующий `opencode.json`; до запуска проверьте наличие
`opencode.jsonc`.

В Bash выполните команду, которая определит абсолютные пути Node и сервера
и корректно экранирует их для JSON, включая пробелы и разделители Windows.

```sh
node -e 'const fs=require("node:fs"), p=require("node:path"); const config=JSON.parse(fs.readFileSync("config/opencode.mcp.example.jsonc","utf8")); const server=config.mcp.servers["yandex-analytics"]; server.command=[process.execPath,p.resolve("mcp/yandex-analytics/server.mjs")]; server.cwd=p.resolve("mcp/yandex-analytics"); fs.writeFileSync("opencode.json",JSON.stringify(config,null,2),{flag:"wx"});'
```

Эквивалент для Windows PowerShell 5.1: токен остановки разбора сохраняет
кавычки в выражении Node.

```powershell
node --% -e "const fs=require('node:fs'), p=require('node:path'); const config=JSON.parse(fs.readFileSync('config/opencode.mcp.example.jsonc','utf8')); const server=config.mcp.servers['yandex-analytics']; server.command=[process.execPath,p.resolve('mcp/yandex-analytics/server.mjs')]; server.cwd=p.resolve('mcp/yandex-analytics'); fs.writeFileSync('opencode.json',JSON.stringify(config,null,2),{flag:'wx'});"
```

OpenCode наследует переменные среды терминала и передаёт их локальному
серверу. Перед запуском или перезапуском OpenCode закройте оба платных режима
в этом терминале.

```powershell
$env:WORDSTAT_ALLOW_PAID = 'false'
$env:WORDSTAT_MAX_PAID_REQUESTS = '0'
$env:SEARCH_API_ALLOW_PAID = 'false'
$env:SEARCH_API_MAX_PAID_REQUESTS = '0'
```

```bash
export WORDSTAT_ALLOW_PAID=false WORDSTAT_MAX_PAID_REQUESTS=0
export SEARCH_API_ALLOW_PAID=false SEARCH_API_MAX_PAID_REQUESTS=0
```

### Проверка локального подключения и Skill

Откройте два терминала в каталоге проекта. В обоих установите один временный
пароль локального сервера в `OPENCODE_PASSWORD`: в PowerShell через
`$env:OPENCODE_PASSWORD`, в Bash через export. Не публикуйте пароль.
Запускайте сервер из терминала, в котором закрыты оба paid gate.

```bash
# Terminal 1
opencode serve --hostname 127.0.0.1 --port 4096

# Terminal 2
opencode mcp list --server http://127.0.0.1:4096
opencode api --server http://127.0.0.1:4096 skill.list
```

В PowerShell 5.1 используйте `opencode.cmd`. Если сервер ещё загружается,
повторите команду списка MCP. Проверьте статус `connected` у
`yandex-analytics` и наличие `seo-research` в массиве `data` ответа Skill API,
с путём внутри `.opencode/skills/` рабочего пространства. Остановите
временный сервер сочетанием Ctrl+C. Для этих проверок не нужны ключи
модели или Яндекса.
[Локальный MCP OpenCode](https://opencode.ai/docs/mcp-servers/) ·
[Обнаружение Skill](https://opencode.ai/docs/skills/) ·
[Skill API](https://opencode.ai/docs/api/#skill).

## Настройка доступа к Яндексу

Следуйте [инструкции Yandex API](YANDEX_API_SETUP.md) для сервисного аккаунта,
API-ключа с подходящими правами, Folder ID, OAuth-приложения Вебмастера
и подтверждённого сайта. Получите точный `host_id` через
[список сайтов](https://yandex.ru/dev/webmaster/doc/en/reference/hosts)
после определения [ID пользователя](https://yandex.ru/dev/webmaster/doc/en/reference/user).
Scope `webmaster:verify` даёт права управления сайтами у провайдера.
MCP выполняет чтение для одного явно настроенного подтверждённого сайта
на процесс. Защищайте токен с учётом фактически выданных прав.

В Windows используйте PowerShell-скрипты из указанной инструкции.
В Bash можно ввести общие Cloud-учётные данные, не записывая секрет
в историю команд. Если API используют разные ключи или каталоги,
задайте их отдельно.

```bash
read -rsp 'Cloud API key: ' WORDSTAT_API_KEY; printf '\n'
read -rp 'Cloud folder ID: ' WORDSTAT_FOLDER_ID
export WORDSTAT_API_KEY WORDSTAT_FOLDER_ID
export SEARCH_API_KEY="$WORDSTAT_API_KEY" SEARCH_FOLDER_ID="$WORDSTAT_FOLDER_ID"
read -rsp 'Webmaster OAuth token: ' WEBMASTER_OAUTH_TOKEN; printf '\n'
read -rp 'Verified Webmaster host_id: ' WEBMASTER_HOST_ID
export WEBMASTER_OAUTH_TOKEN WEBMASTER_HOST_ID
```

Запустите OpenCode из этого терминала. После изменения ключей перезапустите
его. Храните учётные данные в переменных среды процесса или локальном
менеджере секретов.
