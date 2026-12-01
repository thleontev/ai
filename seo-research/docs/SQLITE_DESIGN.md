# SQLite — проект модели хранения

Статус: локальное хранилище реализовано в каталоге [`storage/`](../storage/README.md). Актуальные команды, контракты импорта и ограничения — в `storage/README.md`. Storage не вызывает API и не публикует отчёты. Цель — долговременная память SEO, а не копия всех ответов API. Один локальный файл на рабочее пространство, много сайтов с обязательным site_id, физическое разделение отдельных клиентов при необходимости. SQLite без серверов, планировщиков и векторных БД. Выбор для MVP — встроенный `node:sqlite` с `DatabaseSync`, минимум Node 22.13 (без experimental flag), актуальные поддерживаемые patch-версии Node 22/24 предпочтительны. В Node 22 API ещё в активной разработке; ограничить использование стабильным небольшим набором методов, проверить конкретные версии в Windows и CI. [Документация Node 22](https://nodejs.org/docs/latest-v22.x/api/sqlite.html). Не добавлять отдельный MCP, npm-драйвер, Python или сервер. Обновить требования Node в документации/engines/CI только вместе с работающей реализацией.

## Какие данные хранить

| Таблица | Гранулярность и назначение |
|---|---|
| sites | site_id, canonical origin, label, created_at; host_id Webmaster nullable; без токена |
| runs | run_id, site_id, started_at, completed_at, skill/version, status, цель, согласованные лимиты/фактические вызовы, региональный scope |
| source_calls | call_id, run_id, источник/метод, время, безопасные нормализованные параметры, status/error_code, count, offset/limit, completeness, data_cutoff_date/freshness/as_of, evidence_ref; без сырых секретных ответов |
| keywords | site_id, keyword_id, исходная фраза и нормализованный ключ; намерение, статус/приоритет — в истории решений, а не перезаписываемый факт |
| demand_observations | call_id, keyword_id, source region ID/label, device, date_from/to или as-of для rolling window, metric, value/unit, match type (broad/returned phrase/association/affinity), evidence; отдельное измерение на каждую дату |
| serp_results | call_id, keyword_id, region, device/settings через source_calls, page, order_in_response, absolute rank только если достоверен, URL/domain/title; тип и факты конкурента — отдельно проверенное наблюдение |
| deferred_operations | request_id, run_id/study_id, query, безопасные параметры, submitted_at, ready_after, expires_at, status (SUBMITTED/PENDING/DONE/ERROR/UNKNOWN), last_checked_at; позволяет собирать результаты после перезапуска процесса |
| webmaster_daily | call_id, site_id, indicator QUERY/URL, original value, region scope (включая ALL), device, placement, stat_date, metric field, value, fetched_at; не выводить query×URL из complementary indicator |
| site_health | call_id, site_id, observed_at/stat_date, metric/code, scope (site/URL), value или status, evidence; индексирование и диагностика раздельно |
| page_snapshots | run_id, site_id, URL, observed_at, http status, canonical, indexability, title, description, H1, content hash; только публичные метаданные, не весь HTML |
| changes | site_id, change_id, planned/published/reverted status, URL(s), summary, commit/PR/release ref, planned_at/published_at, hypothesis, target KPI |
| decisions | run_id, site_id, keyword/cluster or URL, evidence refs, action, reason, status proposed/approved/rejected/implemented; хранить историю, не только последнюю рекомендацию |

Фактические обращения и продажи — опционально агрегаты по сайту и периоду, предоставленные владельцем, без имён, телефонов и идентификаторов клиентов. Не собирать рекламные/CRM данные в MVP. Query×URL beta выгрузка — отдельное расширение только при реальной потребности.

## Правила

- Дата метрики и дата получения различны; UTC для collected_at, нативная календарная дата источника для статистики. Не выдумывать границы 30-дневного окна, если API их не вернул. Для Wordstat хранить `data_cutoff_date`/`data_freshness`/`as_of`; дата получения ответа не является датой данных и не отменяет известный cutoff.
- Region scope хранить как канонический идентификатор с namespace источника; ALL не пустая строка, несколько регионов — отдельная область агрегации, не распределять по каждому. Сохранять параметры и тип устройства.
- Наблюдения append-only. Повторная выдача того же call_id идемпотентна; новая выгрузка сохраняет ревизию, даже если метрика за прежнюю дату изменилась. Представление latest выбирает последнее успешное значение для полной комбинации измерения; предыдущие доступны. Неполная страница не заменяет весь набор. NULL/N/A не 0. Не суммировать пересекающиеся фразы, регионы и QUERY+URL. До реализации SQLite pending-операции Search API хранятся только в памяти MCP и локальном run manifest; после перезапуска процесса теряются query/study metadata, хотя operation id ещё может быть доступен у провайдера.
- CTR вычислять из сумм кликов и показов только по сопоставимой выборке; позиции не усреднять без подходящего знаменателя. Не делать причинных выводов только по корреляции.
- Запись транзакционная, FK ON, user_version и миграции; WAL при локальном файле, busy_timeout, параметризованные запросы; no arbitrary SQL from LLM, только ограниченные операции import/query. Секреты, cookies, auth headers, user ID, private raw payload и PII не сохранять. URL очищать от credentials/токенов, чувствительные query redacted. Файлы базы и WAL вне Git.
- Снимки Webmaster минимум раз в неделю по инициативе владельца (API мониторинга даёт 2 недели). Спрос — раз в месяц или по задаче; SERP — для выбранных ключей до/после изменений. Нет фонового сбора по умолчанию.
- Сохранять доказательства и измерения, не цепочки рассуждений, не копии всех текстов конкурентов. Пользовательские отчёты локальны; источники/время/ограничения доступны для аудита.
- Тесты: два сайта без смешения, повторный импорт, уточнённые значения, отсутствие строк/нулевые значения, region/device scope, неполная пагинация, миграции, rollback при ошибке, секреты не попадают в БД/логи.

## Контракты источников

Сохранять контракт нормализованного MCP-ответа; fixtures в `mcp/yandex-analytics/fixtures/` — основание тестов, не набор коммерческих данных. Успешные непустые Webmaster ответы и deferred Search не подтверждены live.

| Источник | Храним | Ограничение |
|---|---|---|
| Wordstat top_requests | исходная фраза, totalCount, результаты и associations отдельно; region scope, device, truncation, freshness | broad match; не суммировать пересечения; association — кандидат, не спрос основного ключа |
| Wordstat dynamics | нативный period/date bucket, count/share, запрошенный период, дата получения, cutoff/as_of | месячный bucket после cutoff не доказывает ежедневное покрытие; daily from_date не старше 60 дней |
| Wordstat regions_distribution | region ID, уровень геодерева, count/share/affinity при наличии, порядок ответа | агрегаты пересекаются; ответ не отсортирован по count; отсутствие строки не равно нулю |
| Search sync | исходный keyword, region, page и настройки, порядок в ответе, URL/domain/title, confirmedEmpty, найденное текстовое значение при наличии | не вычислять absolute rank без доказательства, не парсить found в число без контракта; Avito сохраняется как результат, но не как прямой конкурент |
| Search deferred | итог операции и безопасные метаданные при наличии | 429 — BLOCKED, нет request_id; не делать обязательным и не повторять автоматически |
| Webmaster diagnostics | код, состояние ABSENT/NOT_APPLICABLE/PRESENT, дата обновления если есть | отсутствие применимых проверок не доказывает здоровье сайта |
| Webmaster summary/history | состояние вызова, метрика с датой при наличии | HOST_NOT_LOADED → BASELINE_PENDING, ни одной выдуманной нулевой метрики |
| Webmaster QUERY/URL analytics | indicator, scope (включая ALL), период/дата, device, placement, offset/count и строки | count=0 — подтверждённая пустая выборка, не нулевые показы; QUERY и URL независимы |

## Минимальный интерфейс и границы

Один файл по умолчанию в `data/` (вне Git). Не включать запись автоматически без явного контекста сайта/исследования. При наличии контекста нормализованные результаты сохраняет код, а не LLM, с той же семантикой, что в MCP. Точные имена команд/инструментов выбрать при реализации, не создавать отдельный MCP. Операции: зарегистрировать/выбрать сайт; начать/завершить run; импортировать результат конкретного вызова или его ошибку; получить baseline/наблюдения; зарегистрировать решение/изменение; сравнить сопоставимые снимки. Для offline-тестов использовать тот же импорт из fixture/нормализованных ответов без сети. Не принимать SQL, сырые HTTP-ответы или произвольные поля от агента. Не менять существующие paid gates.

Состояния вызова и метрики независимы. В `source_calls` фиксировать success/empty/partial/error/blocked и completeness/freshness отдельно; значения метрик только из нормализованных наблюдений. Не создавать фиктивные строки метрик для ошибки или пустого результата. При 404 HOST_NOT_LOADED baseline pending; даже при success/empty запросе аналитики нет основания подставлять CTR/позицию/показы. Если неполные данные — не выдавать сравнение как полное. Синтетические fixtures явно маркировать.

Состав первой миграции: sites, runs, source_calls, keywords, demand_observations, serp_results, webmaster_daily, site_health, changes, decisions. Page snapshots и deferred operation registry оставить проектными расширениями, если не требуются для первого offline полного цикла. Не реализовывать расширения только ради таблиц. Поля и связи уточнить после проверки нормализованных объектов в коде; хранить provenance и ссылки на call/run, не копировать исходный ответ целиком.

Изоляция: site_id передаётся явно при каждой операции; составные FK или эквивалентные ограничения предотвращают связи между чужими run/call/keyword/decision. ID вызова уникален; повтор того же call_id и тех же нормализованных данных — no-op; тот же ID с изменёнными данными — конфликт и rollback; новый call_id — отдельная ревизия. Стабильные row keys в рамках вызова, не объединять страницу 0 с последующими страницами как полный набор без проверки. Тестировать отказ при чужом site_id. Миграции транзакционные, не затирать старые базы; запрет открывать неизвестную будущую схему; backup перед миграцией реальной базы. WAL только для локального файла, foreign_keys=ON, busy_timeout. Запрещены расширения SQLite и arbitrary SQL; только фиксированные параметризованные операции.

Сравнения: site + keyword/indicator + metric + native date/window + region scope + device + search/placement settings должны быть совместимы. Различать время измерения и получения; baseline может быть pending, а сравнение — unavailable/partial. При разных периодах явно указывать причину сравнения; нельзя автоматически объявлять рост от изменения сайта. Журнал изменений хранит план/подтверждение публикации/откат и evidence; ничего не публикует.

Безопасность: allowlists нормализованных полей; URL без credentials и чувствительных query-параметров; не сохранять токены, folder ID, user ID, headers, cookies, PII, произвольные raw payload или секреты в ошибках. Проверить исключение БД и всех sidecar-файлов (.sqlite/.sqlite3/.db с -wal/-shm/-journal) из Git, не хранить реальные отчёты. Не логировать значения окружения.

## Этапы реализации

1. Проверять изменения модели, импорта и сравнения на синтетических данных.
2. Проверять миграции, повторный импорт, ревизии, изоляцию сайтов, неполные снимки и сопоставимость срезов.
3. Проверять офлайн-цикл отдельно от разрешённых live-измерений.
4. Автоматические периодические задачи и расширенная аналитика только по отдельной необходимости.

В MVP не требуется единая универсальная EAV-таблица, ORM, PostgreSQL, отдельный сервис аналитики, дашборд или RAG. Сначала стабильные измерения.

## Реализация хранилища

- Код: `storage/schema.mjs` (миграции 1–2 и `user_version`), `storage/db.mjs` (WAL, FK, busy_timeout, транзакции), `storage/store.mjs` (импорт/чтение/сравнение), `storage/cli.mjs` (ограниченный CLI), `storage/offline-cycle.mjs` (offline-пример).
- Таблицы: sites, runs, source_calls, keywords, demand_observations, serp_results, webmaster_daily, site_health, changes, decisions. Миграция 2 добавляет `status_history` журналам решений/изменений. Page snapshots и отдельный deferred registry оставлены расширениями; метаданные отложенных Search хранятся в `source_calls` без повтора.
- Импорт принимает только нормализованные объекты MCP и явный `site_id`/`run_id`/`call_id`; фактические `phrase`/`parameters` Wordstat и `query`/`parameters` Search являются источником истины, несовпадение с request отклоняется; для старых fixtures без параметров требуется явный полный request, provenance сохраняется. Webmaster-импорт сверяет `host_id` с origin, требует `result.host_id` для успешного ответа и запрещает один host у двух сайтов. Wordstat/Search/Webmaster ошибки сохраняются отдельными `*_error` без фиктивных метрик.
- Идемпотентность и конфликт ID реализованы через хэш нормализованного содержимого; конфликт откатывает транзакцию. `latest` использует полный ключ измерения (scope, период/даты, unit) и не теряет регионы/устройства; SQL LIMIT не применяется до dedup.
- Baseline: `BASELINE_READY` только при числовых `webmaster_daily`; диагностика, пустая выборка и текущая недоступность показываются отдельно и не заменяются нулями. Ранее полученные метрики сохраняются при последующей недоступности.
- Пагинация: `page_valid` хранится отдельно от `snapshot_complete`; страница с `next_offset` или `offset > 0` — `PARTIAL`; `count > 0` при нуле строк не `EMPTY`.
- Сравнение требует совпадения метода, ключевой фразы, региона, устройства, периода/окна, page/limit и настроек. При `NOT_COMPARABLE`/недоступности `units`, `delta` и `changed` не вычисляются. Неполные и устаревшие данные помечаются `partial`/`stale`; причинность не выводится.
- Журнал решений/изменений поддерживает только явные переходы статуса с историей; разное содержимое того же ID — конфликт, а не no-op.
- Тесты: `storage/storage.test.mjs` (32 теста) + существующие MCP-тесты. Offline-цикл использует синтетические fixtures, синтетический числовой analytics baseline и мок Webmaster.
- Ограничения MVP: успешные непустые Webmaster summary/history и реальная пагинация не подтверждены live; `summary` не импортируется как метрика. Прямого автоматического захвата MCP-вызовов нет. Автоматический backup-движок не реализован: перед миграцией реальной v1 обязателен внешний backup закрытой БД (`VACUUM INTO`/SQLite backup API/копия с WAL), см. `storage/README.md`.
