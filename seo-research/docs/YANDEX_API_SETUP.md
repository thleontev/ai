# Настройка API Яндекса в Windows (PowerShell)

Для первой установки и ротации ключей. Windows PowerShell 5.1, обычный пользователь, локальный OpenCode. Права администратора не нужны. Скрипты в `scripts/` работают без сети, не создают аккаунты и не включают платные запросы. Для других ОС настройте аналогичные переменные окружения.

## 1. Необходимые данные

| Переменная | Значение |
|---|---|
| WORDSTAT_API_KEY | Секретный API-ключ Cloud |
| WORDSTAT_FOLDER_ID | ID каталога Cloud |
| SEARCH_API_KEY | API-ключ Cloud для поиска |
| SEARCH_FOLDER_ID | ID каталога Cloud для поиска |
| WEBMASTER_OAUTH_TOKEN | OAuth-токен пользователя Яндекс ID |
| WEBMASTER_HOST_ID | Точный host_id подтверждённого сайта |

Cloud и Webmaster используют разные механизмы авторизации. Типовая установка использует один Cloud-ключ и каталог для Wordstat и Search. Folder ID — идентификатор каталога, не ID ключа, не ID сервисного аккаунта и не секретный ключ.

## 2. Получение API-ключа Cloud

1. Войдите в [консоль Yandex Cloud](https://console.yandex.cloud/), выберите или создайте облако и каталог. Подключите действующий платёжный аккаунт, проверьте доступность услуг и квоты.
2. Скопируйте идентификатор каталога (Folder ID) из его карточки.
3. Откройте IAM → сервисные аккаунты. Создайте отдельный аккаунт, например `seo-research`, или используйте существующий.
4. Назначьте аккаунту роль `search-api.webSearch.user` на нужный каталог. Не выдавайте административные роли для диагностики.
5. В карточке сервисного аккаунта создайте **API-ключ** (не авторизованный ключ и не статический ключ доступа). Область действия: `yc.search-api.execute`. Укажите срок действия. Скопируйте секретное значение сразу, не перепутайте его с идентификатором ключа.
6. Проверьте доступ к Wordstat и Search API для выбранного аккаунта и каталога. Не выполняйте платных запросов без согласования.

Источники: [управление API-ключами](https://yandex.cloud/ru/docs/iam/operations/authentication/manage-api-keys), [роли](https://yandex.cloud/ru/docs/iam/roles-reference), [тарификация](https://aistudio.yandex.ru/ru/docs/search-api/pricing).

## 3. Сохранение Cloud-ключа

В PowerShell из каталога `seo-research`:

```powershell
.\scripts\setup-credentials.ps1 -Component Cloud
```

Вставьте секрет в скрытое приглашение, затем Folder ID. Скрипт заменит четыре Cloud-переменные пользователя и текущего процесса. Ручной вариант:

```powershell
$key = Read-Host "API key" -AsSecureString
$plain = [System.Net.NetworkCredential]::new("", $key).Password
$folder = Read-Host "Folder ID"
if ([string]::IsNullOrWhiteSpace($plain) -or [string]::IsNullOrWhiteSpace($folder)) {
    throw "Empty credentials"
}
foreach ($name in @("WORDSTAT_API_KEY", "SEARCH_API_KEY")) {
    [Environment]::SetEnvironmentVariable($name, $plain, "User")
    Set-Item -Path "Env:$name" -Value $plain
}
foreach ($name in @("WORDSTAT_FOLDER_ID", "SEARCH_FOLDER_ID")) {
    [Environment]::SetEnvironmentVariable($name, $folder, "User")
    Set-Item -Path "Env:$name" -Value $folder
}
$key.Dispose()
Remove-Variable key, plain, folder
```

Если ключи или каталоги разных источников отличаются, повторите ручной блок для каждого источника, оставив в массивах только его переменные. Общий Cloud-скрипт предназначен именно для общей пары.

## 4. Создание OAuth-приложения Webmaster

1. Добавьте собственный сайт в [Яндекс Вебмастер](https://webmaster.yandex.ru/) и подтвердите права в интерфейсе. Входите под Яндекс ID, имеющим доступ к сайту.
2. Откройте [создание OAuth-приложения](https://oauth.yandex.ru/client/new). Название: SEO Research. Платформа: веб-сервисы. Redirect URI: `https://oauth.yandex.ru/verification_code`. Если интерфейс требует иконку, загрузите PNG меньше 1 МБ (например 512×512, без личных данных). Документация допускает необязательную иконку, но интерфейс может её требовать.
3. Выберите **оба** разрешения: `webmaster:hostinfo` и `webmaster:verify`. Первого недостаточно для статистики (при live-проверке получено 403 Required scope: COMMON). Второе предоставляет также управление сайтом. Токен не является read-only; ограничения чтения и одного явно настроенного подтверждённого сайта обеспечиваются MCP.
4. Сохраните приложение, скопируйте Client ID (не Client Secret).

Официальная [инструкция авторизации Webmaster](https://yandex.ru/dev/webmaster/doc/ru/tasks/how-to-get-oauth).

## 5. Получение и сохранение OAuth-токена

```powershell
$clientId = (Read-Host "Client ID").Trim()
if ($clientId -notmatch '^[A-Za-z0-9_-]+$') { throw "Invalid Client ID" }
$url = "https://oauth.yandex.ru/authorize?response_type=token" +
       "&client_id=" + [Uri]::EscapeDataString($clientId) +
       "&force_confirm=yes"
Start-Process $url
```

Подтвердите права в браузере, скопируйте только значение access token, не весь URL. Не отправляйте URL с токеном в чат или отчёты.

Сохраните токен вручную, если ещё не знаете host_id:

```powershell
$secret = Read-Host "Webmaster OAuth token" -AsSecureString
$plain = [System.Net.NetworkCredential]::new("", $secret).Password
if ([string]::IsNullOrWhiteSpace($plain)) { throw "Empty token" }
[Environment]::SetEnvironmentVariable("WEBMASTER_OAUTH_TOKEN", $plain, "User")
$env:WEBMASTER_OAUTH_TOKEN = $plain
$secret.Dispose()
Remove-Variable secret, plain
```

Если точный host_id уже известен, вместо ручного ввода используйте `.\scripts\setup-credentials.ps1 -Component Webmaster` и укажите токен и host_id. Без параметров скрипт последовательно настраивает Cloud и Webmaster (когда все значения известны).

## 6. Получение точного Host ID

Следующие два GET-запроса предназначены только для локального просмотра списка подтверждённых сайтов. Они не меняют сайт. Не публикуйте список аккаунта.

```powershell
$token = [Environment]::GetEnvironmentVariable("WEBMASTER_OAUTH_TOKEN", "User")
if ([string]::IsNullOrWhiteSpace($token)) { throw "Token not configured" }
$headers = @{ Authorization = "OAuth $token" }
$base = "https://api.webmaster.yandex.net/v4"
try {
    $user = Invoke-RestMethod -Uri "$base/user" -Headers $headers -MaximumRedirection 0 -ErrorAction Stop
    $hosts = Invoke-RestMethod -Uri "$base/user/$($user.user_id)/hosts" -Headers $headers -MaximumRedirection 0 -ErrorAction Stop
    $hosts.hosts | Where-Object { $_.verified -eq $true } |
        Select-Object host_id, ascii_host_url, verified
} catch {
    Write-Warning "Webmaster request failed. Check OAuth scopes, token and account."
} finally {
    Remove-Variable token, headers, user, hosts -ErrorAction SilentlyContinue
}
```

Скопируйте точный host_id нужного сайта (например, `https:example.org:443` — условный адрес).

```powershell
$hostId = (Read-Host "Verified host_id").Trim()
if ([string]::IsNullOrWhiteSpace($hostId)) { throw "Empty host_id" }
[Environment]::SetEnvironmentVariable("WEBMASTER_HOST_ID", $hostId, "User")
$env:WEBMASTER_HOST_ID = $hostId
```

Не угадывайте host_id по URL. Протокол и порт — часть идентификатора. Для другого сайта смените host_id и перезапустите MCP.

## 7. Проверка и перезапуск

```powershell
.\scripts\check-credentials.ps1
```

Configured — наличие значения в User; InProcess — наличие в текущем PowerShell; MatchesSaved — точное совпадение. Все три столбца должны быть True для всех шести переменных типовой установки. Скрипт не проверяет действительность ключей, не показывает значения и не обращается в сеть.

Полностью закройте OpenCode и родительский терминал/IDE, откройте новый PowerShell из Windows и повторите проверку. При необходимости выйдите из сеанса Windows и войдите снова. Если политика запрещает .ps1, не отключайте её глобально; используйте ручные команды или согласованный в организации способ запуска.

## 8. Безопасный preflight

Перед запуском MCP закройте paid gate в User и текущем процессе. Команды намеренно сбрасывают ранее разрешённый платный режим:

```powershell
foreach ($name in @("WORDSTAT_ALLOW_PAID", "SEARCH_API_ALLOW_PAID")) {
    [Environment]::SetEnvironmentVariable($name, "false", "User")
    Set-Item -Path "Env:$name" -Value "false"
}
foreach ($name in @("WORDSTAT_MAX_PAID_REQUESTS", "SEARCH_API_MAX_PAID_REQUESTS")) {
    [Environment]::SetEnvironmentVariable($name, "0", "User")
    Set-Item -Path "Env:$name" -Value "0"
}
```

Убедитесь, что конфиг OpenCode не переопределяет значения. Запустите MCP по [быстрому старту](QUICK_START.md). В новом процессе вызовите `budget_status` (оба paid gate закрыты), `regions_tree` (бесплатный справочник), `webmaster_status` и `webmaster_summary` (чтение). Последний запрос проверяет доступ к данным, а не только к списку сайтов.

Платные методы Wordstat и Search разрешайте отдельно только после согласования тарифа и количества запросов. Локальные счётчики не являются биллингом. HTTP 200 не доказывает свежесть статистики Wordstat: учитывайте data_freshness и актуальную документацию.

## 9. Ротация и устранение ошибок

| Ошибка | Действие |
|---|---|
| 401 | Проверить срок ключа/токена, обновить и перезапустить процесс |
| 403 / Required scope: COMMON | Проверить роль Cloud, оба OAuth scope и права на сайт |
| 429 | Остановить запросы, проверить квоту, не обходить лимит перезапуском |
| NOT_CONFIGURED | Проверить переменные, host_id, конфиг и наследование окружения |
| PAID_DISABLED | Нормальное безопасное состояние без согласованного бюджета |
| SOURCE_PAUSED | Устранить первопричину, затем перезапустить MCP |
| LIMITED_AFTER_CUTOFF / UNKNOWN | Актуальность статистики не подтверждена, это не ошибка токена |

После изменения OAuth scopes получите новый токен для существующего приложения. Старый токен не получает новые права автоматически. Для ротации общего Cloud-ключа используйте `-Component Cloud`; для Webmaster — `-Component Webmaster` или ручное обновление только токена. Проверьте новый ключ и отзовите старый; при компрометации отзовите немедленно. Сроки действия проверяйте у провайдера.

## 10. Безопасность

User-переменные Windows сохраняются между сеансами, но **не являются зашифрованным хранилищем**. Они доступны процессам пользователя. Используйте отдельный сервисный аккаунт, минимально необходимые права и ограниченный срок ключей. Не передавайте ключи в аргументах команд, Git, чат, конфигурационные файлы, скриншоты или отчёты. Скрытый ввод снижает риск попадания в историю команд, но не гарантирует очистку памяти. Не включайте запись транскрипта при настройке. При необходимости используйте одобренное хранилище секретов и передавайте значения в окружение процесса.

Если настройка прервана, ранее сохранённые значения могут остаться; проверьте переменные и повторите настройку нужного компонента.
