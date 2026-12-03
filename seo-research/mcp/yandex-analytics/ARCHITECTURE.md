# Архитектура MCP-сервера Yandex Analytics

## Обзор

Локальный MCP-сервер (транспорт **Stdio**), предоставляющий AI-клиентам доступ к
**Yandex Cloud Search API v2** (Wordstat, синхронный и отложенный веб-поиск) и
**Webmaster API** (read-only) через официальные API.

- Стек: Node.js, `@modelcontextprotocol/sdk`, `zod`; новых зависимостей нет.
- Режим: read-only; записывающих операций нет.
- Модули:
  - `server.mjs` — регистрация MCP-инструментов и схем аргументов;
  - `core.mjs` — Wordstat/Search, валидация ответов, XML, deferred registry;
  - `budget.mjs` — process-local счётчики попыток, платных запросов и паузы источников;
  - `errors.mjs` — типизированные ошибки и redaction;
  - `webmaster.mjs` — клиент одного подтверждённого host, read-only;
  - `*.test.mjs` + `fixtures/search/*.xml` — mock/fixture-тесты без сети.

## Бэкенд

Корень Wordstat API: `https://searchapi.api.cloud.yandex.net/v2/wordstat/*`

| Метод | Путь | Назначение |
|---|---|---|
| GetTop | `/topRequests` | частотность фразы + похожие запросы за 30 дней (results) + ассоциации |
| GetDynamics | `/dynamics` | динамика частотности по дням/неделям/месяцам |
| GetRegionsDistribution | `/regions` | география запросов по регионам/городам |
| GetRegionsTree | `/getRegionsTree` | справочник регионов с ID (кэш 24 ч) |

Корень Search API: `https://searchapi.api.cloud.yandex.net/v2/web/*`

| Операция | Путь | Назначение |
|---|---|---|
| Синхронный поиск | `POST /search` | выдача; ответ `{"rawData": "<base64 XML>"}` |
| Отложенный поиск | `POST /searchAsync` | приём запроса в очередь, возвращает operation id |
| Получение результата | `GET https://operation.api.cloud.yandex.net/operations/{id}` | статус и результат |

Отложенный режим: результат готов не раньше чем через **5 минут**, хранится **12 часов**.
Актуальные тарифы и правила биллинга: https://yandex.cloud/ru/docs/search-api/pricing.
Числа тарифов в описаниях инструментов и документации не фиксируются.

## Авторизация

- Wordstat/Search: `Authorization: Api-Key <API_KEY>`, `folderId` в теле запроса подставляется сервером.
- Search использует `SEARCH_API_KEY`/`SEARCH_FOLDER_ID` с фолбэком на `WORDSTAT_*`.
- Webmaster: отдельный `Authorization: OAuth <token>` и точный `WEBMASTER_HOST_ID`.
  OAuth-приложению нужны `webmaster:hostinfo` + `webmaster:verify`: data-эндпоинты требуют
  scope `COMMON`, который выдаётся вместе с `verify`; `hostinfo` даёт только список сайтов.
  `verify` также позволяет управлять сайтами, поэтому «read-only» ограничение действует на
  инструменты MCP, но не на сам токен. Один процесс — один подтверждённый сайт; список других
  сайтов аккаунта не возвращается.
- Cookies, браузерные сессии, капча и парсинг веб-версий не используются.

## Компоненты

1. **Конфигурация из env** — ключи, Folder ID, базовые URL, таймаут, границы повторов и лимиты попыток.
   При отсутствии ключей инструменты возвращают понятную ошибку конфигурации до сети.

2. **Единый HTTP-слой (`request`)** — все Wordstat/Search/операции проходят через него:
   - client-side rate limit 10 rps;
   - таймаут `AbortSignal.timeout`;
   - `redirect: "error"`: автоматические редиректы не следуются и не маскируют дополнительные HTTP-попытки;
   - JSON-парсинг только объекта; HTTP 200 с пустым телом, невалидным JSON, массивом или `null` — ошибка;
   - структурированное сообщение API очищается от секретов и ограничивается по длине;
   - HTTP 401/403/429 блокируют источник до конца процесса, без повторов;
   - временные 5xx/сетевые ошибки повторяются только для неоплачиваемых вызовов и в пределах лимита;
   - каждая попытка, включая повторы, batch и операции, расходует счётчик `budget.mjs`;
   - платные Wordstat/Search POST не повторяются автоматически; неопределённый исход помечается `UNKNOWN`.

3. **Process-local бюджет** — `WORDSTAT_MAX_HTTP_ATTEMPTS`, `SEARCH_MAX_HTTP_ATTEMPTS`,
   `WEBMASTER_MAX_HTTP_ATTEMPTS`, `WORDSTAT_MAX_PAID_REQUESTS`, `SEARCH_API_MAX_PAID_REQUESTS`.
   Платные Wordstat и Search API требуют явного `*_ALLOW_PAID=true` и положительного лимита; иначе fail closed до сети.
   `regions_tree` — бесплатный метод и не расходует paid-лимит. Счётчики сбрасываются при перезапуске и не являются
   квотой/биллингом провайдера.

4. **Нормализация Wordstat** — `count`, `totalCount` (int64), `share`, `affinityIndex` (double):
   - Dynamics проверяет календарь и детализацию до HTTP. Вызовы с одним периодом и датами ждут
     предыдущий ответ группы. После подтверждённого отказа по дневному окну группа блокируется
     в памяти процесса. Отказ одной фразы оставляет группу открытой;
   - отсутствующее/пустое/`null` → `null`, реальный `0` → `0`;
   - невалидный тип/строка → ошибка источника;
   - int64 больше `Number.MAX_SAFE_INTEGER` хранится точной десятичной строкой;
   - `top_requests` требует `totalCount` или `results`; `dynamics`/`regions` — `results`;
   - `regions_tree` рекурсивно проверяет `id`, `label`, `children`.

5. **Усечение** — списки длиннее 300 элементов обрезаются; метаданные
   `truncation.<list> = {returned_count,total_count,truncated}` машинно-читаемы.
   Строки-заглушки внутрь массива не добавляются.

6. **`buildSearchBody`** — query (с `site:`), groupSpec, sortSpec, region (только `SEARCH_TYPE_RU`),
   l10n, `FORMAT_XML`; `folderId` не возвращается в параметрах ответа.

7. **Search XML** — `decodeRawData` проверяет base64, `parseSearchXml` — корень, закрытие, ошибку API:
   - `<error code="15">` — подтверждённая пустая выдача (`confirmedEmpty`);
   - другой `<error code>` — ошибка источника;
   - отсутствующий/пустой `rawData`, невалидный base64, повреждённый или усечённый XML — ошибка;
   - из `<title>`/`<headline>`/`<passage>` удаляется XML-разметка и декодируются entities;
   - позиции, которых API не вернул, не синтезируются.

8. **Deferred registry** — Map `request_id → {query, parameters, submittedAt, readyAfter, studyId}`.
   - submit возвращает результат по каждому элементу: `SUBMITTED`, `ERROR`, `UNKNOWN`, `NOT_SUBMITTED`;
   - частичный сбой не теряет уже полученные `request_id`;
   - неизвестный исход платной отправки останавливает оставшуюся часть batch;
   - get возвращает `PENDING`, `DONE`, `ERROR`, `NOT_CHECKED`, параметры и `checked_at`;
   - list возвращает `WAITING`, `READY_TO_COLLECT`, `EXPIRED`, `study_id`, `expires_at`;
   - `study_id` записывается при submit; get/list поддерживают необязательный фильтр, чтобы не смешивать исследования;
   - registry живёт в памяти; идентификаторы рекомендуется сохранять в локальном run manifest.
     Долговременная история pending — следующий PR вместе с SQLite.

9. **Webmaster client** — один host, read-only:
   - `status` проверяет user + verified host, чужие host не возвращаются;
   - `analytics`: QUERY/URL отдельно, локальный лимит 50 при API-лимите 500, `next_offset`/`incomplete`,
     проверка `count`, `text_indicator`, `statistics`, даты, поля и конечные числа;
   - missing value → `null`, реальный `0` → `0`; смешение QUERY/URL — ошибка;
   - истории `indexing/history` и `search-urls/in-search/history` принимают `date_from`/`date_to`
     и проверяют `indicators`/`history`;
   - сохраняются `parameters`, `fetched_at`, `host_id`; токен и сырые payload не выводятся;
   - 401 и 429 останавливают источник. Для 403 на пути сайта область — единственный настроенный
     host, при определении учётной записи область — источник. Повторов нет.

10. **Ошибки** — `runTool` → `isError: true`; сообщения проходят `redactSecrets` (ключи, Folder ID,
    `Api-Key`/`OAuth`/`Bearer`, authorization, folderId). Структурированная диагностика сообщает
    область, HTTP-статус, код провайдера, причину и число попыток. Сырые ответы и заголовки не логируются.

### Wordstat: тарификация и свежесть

- `getRegionsTree` бесплатен; `topRequests`, `dynamics`, `regions` тарифицируются.
  Актуальные тарифы: https://aistudio.yandex.ru/ru/docs/search-api/pricing (в коде не фиксируются).
- Платные методы требуют `WORDSTAT_ALLOW_PAID=true` и `WORDSTAT_MAX_PAID_REQUESTS>0`; иначе fail closed до сети.
  Платные Wordstat POST не повторяются автоматически.
- Официальная документация сообщает об отсутствии статистики после `07.10.2026` при продолжающих отвечать методах.
  `WORDSTAT_DATA_CUTOFF_DATE` задаёт эту дату (по умолчанию `2026-10-07`) и позволяет обновить/отключить
  ограничение без изменения универсального ядра.
- Статистические ответы содержат `data_freshness`: `status`
  (`LIMITED_AFTER_CUTOFF` / `CUTOFF_NOT_REACHED` / `UNKNOWN` / `INVALID_CONFIGURATION`), `cutoff_date`,
  `as_of: null`, `window`, `requested_to_date`, `requested_period_after_cutoff`. `as_of` не выдумывается:
  API не подтверждает фактический конец данных.
- HTTP 200 не доказывает свежесть. Rolling 30 days нельзя называть текущими, а дату получения ответа —
  периодом данных. При неподтверждённом периоде результат помечается unknown/partial; актуальность
  подтверждается отдельной live-проверкой.

## Инструменты

### Wordstat

| Tool | Параметры | Endpoint | Нормализованный ответ |
|---|---|---|---|
| `top_requests` | phrase, num_phrases (1–2000, def 20), regions[], devices[] | `/topRequests` (платный) | totalCount, results[], associations[], truncation, data_freshness |
| `dynamics` | phrase, period, from_date, to_date, regions[], devices[] | `/dynamics` (платный) | dynamics[], truncation, data_freshness |
| `regions_distribution` | phrase, region_type, devices[] | `/regions` (платный) | regions[], truncation, data_freshness |
| `regions_tree` | — | `/getRegionsTree` (бесплатный) | regions[] (кэш 24 ч) |
| `raw_request` | path (allowlist), body | только read-only | сырой ответ, data_freshness для платных путей; отключён по умолчанию |

### Web Search

| Tool | Параметры | Endpoint | Ответ |
|---|---|---|---|
| `yandex_search_sync` | query, region?, site?, page?, limit?, search_type?, sort_by?, fix_typo?, family_mode?, l10n? | `POST /v2/web/search` | found, results[], confirmedEmpty, usage |
| `yandex_search_deferred_submit` | queries[] (до 50), study_id? | `POST /v2/web/searchAsync` | results[] по каждому элементу, counts, usage |
| `yandex_search_deferred_get` | request_ids[] (до 50) | `GET /operations/{id}` | results[] со статусом, параметрами, checked_at |
| `yandex_search_deferred_list` | — | — | pending[] со статусом и expiry |

### Служебные

| Tool | Ответ |
|---|---|
| `budget_status` | лимиты/использование HTTP-попыток, платных запросов Wordstat и Search API, паузы источников, Wordstat cutoff/freshness |

### Webmaster

| Tool | Ответ |
|---|---|
| `webmaster_status` | host_id, site_url, verified |
| `webmaster_summary` / `webmaster_diagnostics` | host_id, fetched_at, parameters, data |
| `webmaster_indexing_history` | indicators с проверенными сериями и датами |
| `webmaster_in_search_history` | history с проверенными сериями и датами |
| `webmaster_query_analytics` | count, returned_count, next_offset, incomplete, parameters, rows |

## Данные и грабли

- `period` строго с префиксом `PERIOD_`; `toDate` — конец периода.
- `PERIOD_DAILY` в `dynamics`: `fromDate` не старше 60 дней, иначе HTTP 400.
- Месячный bucket после cutoff не доказывает daily-покрытие: он может быть частичным.
- `count` Wordstat — int64, часто строка или число; отсутствие не равно нулю.
- `regions` — строковые ID из `regions_tree`.
- Wordstat: `getRegionsTree` бесплатен; `topRequests`/`dynamics`/`regions` платные и требуют явного paid gate.
- Wordstat: официальный cutoff свежести по умолчанию `2026-10-07`; `data_freshness` обязателен, HTTP 200 не доказывает свежесть.
- Операторы `! + []` и сравнение нескольких фраз за вызов не поддерживаются Wordstat API.
- Search API: текст ≤400 символов, до 250 результатов, `region` только для `SEARCH_TYPE_RU`.
  `searchAsync` может вернуть HTTP 429; batch останавливается, автоматического повтора нет.
- Search XML error 15 — не сбой, а подтверждённое отсутствие документов.
- Webmaster API допускает 500 строк analytics, локальный safety limit — 50; не путать.
- Webmaster истории по умолчанию отдают текущий день; для периода передавайте `date_from`/`date_to`.
- Локальные счётчики ≠ квота провайдера и ≠ денежный бюджет.

## Конфигурация и регистрация

Используйте [установку OpenCode v2](../../docs/INSTALL.md#настройка-opencode-v2). Укажите абсолютные пути в конфигурации и передавайте секреты через переменные окружения.

## Ограничения

- Нет операторов точной частотности — данные широкого соответствия; одна фраза за вызов Wordstat.
- Нужен аккаунт Yandex Cloud с активным биллингом; Wordstat и Search API настраиваются отдельно.
- Платные Wordstat (`topRequests`/`dynamics`/`regions`) и Search API требуют явного локального разрешения и лимита; по умолчанию запрещены. `getRegionsTree` бесплатен.
- Wordstat может отвечать HTTP 200, не содержа свежих данных после официального cutoff; `data_freshness` и live-проверка обязательны.
- `deferredRegistry` не переживает перезапуск процесса; нормализованные наблюдения можно явно импортировать в [локальную SQLite-историю](../../storage/README.md).
- Mock/fixture-тесты не подтверждают live-контракты; live-проверка выполняется отдельно и только с разрешения владельца.
