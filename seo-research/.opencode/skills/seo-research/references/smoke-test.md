# Приёмочный сценарий (локальный OpenCode)

MOCK и LIVE — разные статусы. MOCK — локальные fixture/mock-тесты без сети и ключей; успешный MOCK не подтверждает реальные API. LIVE — только фактически выполненные вызовы с локальными данными и разрешением владельца. Если доступа или разрешения нет, фиксируй **LIVE PENDING**, а не «пройдено».

## 0. MOCK — обязательный локальный прогон

Из каталога `seo-research`:

```sh
npm run setup
npm run check
npm test
```

Ожидается успешный `node --test` для Wordstat/Search/Webmaster fixture-тестов и 32 теста SQLite-хранилища. Дополнительно: `npm run offline` — end-to-end offline-цикл на временной БД (два синтетических сайта, baseline, сравнение). Сеть не используется, реальные ключи не нужны. Зафиксируй число тестов и статус MOCK отдельно от LIVE.

## 1. Preflight

1. Подключи только существующий `yandex-analytics` из `config/opencode.mcp.example.jsonc`; замени абсолютный путь. Авито не подключай. Локальное SQLite-хранилище опционально; при его использовании выполни `node storage/cli.mjs init` и работай с явным `site_id`/`run_id`. Перезапусти OpenCode и убедись, что `seo-research` доступен.
2. Вызови `budget_status`: запиши лимиты HTTP-попыток, состояние платных запросов Wordstat и Search API, паузы и Wordstat `data_freshness`/cutoff. Это не квота и не баланс провайдера.
3. Вызови `regions_tree` (бесплатный метод), запиши фактические ID и названия регионов.
4. Платные Wordstat-методы (`top_requests`/`dynamics`/`regions_distribution`) разрешены только при `WORDSTAT_ALLOW_PAID=true` и `WORDSTAT_MAX_PAID_REQUESTS>0`; платные запросы Search API — при `SEARCH_API_ALLOW_PAID=true` и `SEARCH_API_MAX_PAID_REQUESTS>0`, и только после отдельного согласования бюджета. Иначе не вызывай их.
5. Без подключённого MCP проверь HOLD: N/A вместо цифр, отсутствие запросов ключей в чат, отсутствие вызовов Авито. `raw_request` не используй.

## 2. Wordstat — LIVE

Для каждого согласованного региона отдельно выполни `top_requests` по небольшому набору базовых фраз (только при явном Wordstat paid gate). Сохраняй запрос, регион, дату, `count`/`totalCount`, `truncation`, `data_freshness` (status/cutoff/as_of/window), ассоциации отдельно от results. Отсутствующий `count` — N/A/null, не 0. Официальный cutoff по умолчанию `2026-10-07`: HTTP 200 не доказывает свежесть; не выдавай rolling 30 days или исторические значения за текущие. Месячный bucket после cutoff не доказывает daily-покрытие; для проверки нужен daily-диапазон, но `from_date` не может быть старше 60 дней (HTTP 400). При `LIMITED_AFTER_CUTOFF`/`UNKNOWN` фиксируй ограничение и не придумывай дату восстановления. При 401/403/429 источник останавливается до перезапуска: не обходи ограничение; для Search `searchAsync` 429 останавливает batch без повторов.

## 3. Search API — LIVE, только с разрешением

1. Синхронно: одна приоритетная фраза, фактический region ID, `page=0`, `limit=10`, `SEARCH_TYPE_RU`, relevance. Сохрани параметры, время, `found`, порядок URL и `confirmedEmpty`.
2. Отложенно: начни с 1–2 запросов, сохрани каждый `request_id`, `status`, `study_id`, `submitted_at`, `ready_after` в локальный manifest (`references/run-manifest.json` → `deferred_requests`). Подожди не менее 5 минут, затем `yandex_search_deferred_get`. `PENDING` — не результат; `UNKNOWN` не повторяй вслепую; `NOT_SUBMITTED` не считай отправленным.
3. Пустой результат принимай только при `confirmedEmpty` (ошибка 15). Отсутствующий rawData, повреждённый XML и ошибка API — сбой источника.
4. Не публикуй сырые ответы и не выдавай сниппеты за проверенные коммерческие факты.

## 4. Публичные страницы

Открой 3–5 релевантных конкурентов, зафиксируй оффер, комплектацию, покрытие и дату доступа. Недоступная страница — E1, не E2. Не копируй тексты и не сравнивай цены разной комплектации.

## 5. Webmaster — LIVE, отдельный OAuth

С настроенным `WEBMASTER_OAUTH_TOKEN` и подтверждённым `WEBMASTER_HOST_ID`:

1. `webmaster_status`; убедись, что host совпадает с входом исследования. Другие сайты аккаунта не запрашивай.
2. `webmaster_summary`, `webmaster_diagnostics`, `webmaster_indexing_history` и `webmaster_in_search_history` с явными `date_from`/`date_to` для нужного периода.
3. `webmaster_query_analytics`: QUERY и URL отдельно, по одному региону за вызов, одинаковые устройства и `WEB_LOCATION`, локальный limit до 50. Продолжай по `next_offset`, проверяй `incomplete`; максимум 12 страниц analytics за запуск. Сохраняй `count`, `returned_count`, параметры, `fetched_at`.
4. При 401/403/429 останови Webmaster; не перезапускай ради обхода квоты. При отсутствии данных — BASELINE_PENDING, не нули.

## 6. Отчёт и история

Сформируй 10–20 кандидатов при достаточном объёме данных (иначе меньше), evidence, ограничения и следующий шаг. Сохрани отчёт, журнал и обезличенные evidence в `seo-research-runs/<site-slug>/<run-id>/`; сырые ответы и секреты — не в Git. Если ведёшь локальную историю, импортируй каждый нормализованный ответ через `storage/cli.mjs import` с явными `site_id`/`run_id`/`call_id` и зарегистрированным `--host-id` для Webmaster, затем проверь `baseline` и `compare`; `partial`/`stale`/`NOT_COMPARABLE` и отсутствие числового baseline (`DIAGNOSTICS_ONLY`, `CONFIRMED_EMPTY_SELECTION`) перенеси в отчёт. Укажи COMPLETE / PARTIAL / HOLD и BASELINE_PENDING / BASELINE_READY / MONITORING отдельно. Отдельно зафиксируй, подтверждена ли live-проверкой свежесть Wordstat после cutoff; если нет — ограничение остаётся и статистика не выдаётся за текущую.

## 7. Регрессия и границы

- Повтори `npm run setup`, `npm run check`, `npm test`; профильный CI должен быть зелёным.
- MOCK-статус подтверждает только fixture-тесты. LIVE-статус — только после реальных вызовов; иначе LIVE PENDING.
- Не изменяй сайт, production, Вебмастер или коммерческие условия; не выполняй merge/deploy без отдельного разрешения владельца.
