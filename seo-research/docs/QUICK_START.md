# Быстрый старт SEO Research (Windows)

## 1. Подготовка

Установите Git, Node.js, npm и OpenCode по [инструкции для Windows и Linux](INSTALL.md). Выполняйте команды из корня проекта в Windows PowerShell 5.1.

```powershell
node --version
npm.cmd --version
npm.cmd run setup
npm.cmd run check
npm.cmd test
```

Установка зависимостей может требовать сети. Mock-тесты не используют реальные API-ключи и не подтверждают live-доступ.

## 2. Учётные данные

Следуйте [пошаговой инструкции Yandex API](YANDEX_API_SETUP.md): Cloud API key / Folder ID, Webmaster OAuth token / verified host_id. Для типовой конфигурации:

```powershell
.\scripts\setup-credentials.ps1 -Component Cloud
.\scripts\setup-credentials.ps1 -Component Webmaster
.\scripts\check-credentials.ps1
```

Для первой установки Webmaster сначала получите host_id по инструкции. Не вставляйте секреты в чат или JSON. Перед тестами закройте paid gate по разделу 8 инструкции.

## 3. Подключение MCP

Создайте локальную конфигурацию OpenCode v2 по [инструкции](INSTALL.md#настройка-opencode-v2). Сервер наследует переменные среды OpenCode. Сохраните имеющиеся настройки и не добавляйте ключи в JSON.

Полностью перезапустите OpenCode и родительский терминал. Запустите OpenCode из каталога seo-research, чтобы он обнаружил Skill. Убедитесь, что yandex-analytics подключён, а seo-research доступен.

## 4. Первый бесплатный preflight

Передайте агенту:

> Загрузи skill seo-research. Проверь budget_status; оба paid gate должны быть закрыты. Выполни regions_tree, webmaster_status и webmaster_summary. Сверь подтверждённый сайт с моим URL. Не выполняй платные вызовы, не изменяй сайт, не выводи секреты. Отдельно укажи успешные проверки, ошибки и недостающие данные.

Если доступ отсутствует, используйте раздел диагностики в [настройке API](YANDEX_API_SETUP.md). Не выдавайте отсутствие данных за нулевые значения.

## 5. Первое исследование

Укажите URL, товар или услугу, территорию обслуживания, цель и реальные коммерческие ограничения. Согласуйте бюджет и лимиты до платных запросов. Если география влияет на сделку, попросите применить [сценарий Local SEO](../.opencode/skills/seo-research/references/local-seo.md); для нелокального бизнеса он не нужен. Следуйте [приёмочному сценарию](../.opencode/skills/seo-research/references/smoke-test.md). Локальные отчёты и базу SQLite не коммитьте; команды хранилища — в [storage/README.md](../storage/README.md). Никаких автоматических изменений сайта.

Далее используйте [руководство пользователя](USER_GUIDE.md) с готовыми промптами для исследования, согласования бюджета, журнала изменений и повторных измерений.
