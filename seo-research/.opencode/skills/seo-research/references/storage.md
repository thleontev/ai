# Локальное хранилище SQLite

Операции только через `storage/cli.mjs` (Node 22.13+, встроенный `node:sqlite`). Не
передавай SQL, сырые HTTP-ответы, headers, cookies, токены, Folder/User ID или
произвольные поля. Импорт принимает нормализованный результат MCP и явный контекст
сайта/запуска. Полное описание схемы и ограничений — `../../storage/README.md`.

## Перед измерениями

```sh
node storage/cli.mjs init
node storage/cli.mjs site-add --site-id <slug> --origin https://example.com --label "<label>" \
  --host-id "<webmaster-host-id>"
node storage/cli.mjs run-start --site-id <slug> --run-id <run-id> --goal "<цель>"
```

`site_id` — стабильный локальный slug (латиница, цифры, `. _ -`), не домен и не бренд.
`origin` — только `http(s)://host[:port]`, без пути и credentials. `--host-id` обязателен
для Webmaster: канонизируется (scheme/hostname/port, IDN, дефолтный порт), должен
совпадать с origin и быть уникальным. Успешный ответ обязан содержать `result.host_id`;
для ошибок host передаётся явно. Повторные `site-add` и `run-start` идемпотентны; origin
нельзя перепривязать к другому `site_id`.

## Импорт нормализованного ответа

Сохрани ответ MCP в файл без ручного переписывания значений и передай его в `--file`.
Фактические `phrase`/`parameters` (Wordstat) и `query`/`parameters` (Search) берутся из
результата; request-алиасы `keyword`/`phrase`/`query` сверяются. Если параметров в
результате нет (старые fixtures), нужен явный полный `--request`; неизвестный scope не
считается `ALL`. В сохранённых params есть `parameters_source`. Для Search отсутствие
`region`/`site` в фактических parameters означает отсутствие, а не разрешение добавить
их из request. Автоматического захвата MCP-вызовов нет: файл сохраняет агент.

```sh
node storage/cli.mjs import --site-id <slug> --run-id <run-id> \
  --call-id <call-id> --kind <kind> \
  --request <request.json> --file <result.json> \
  --collected-at <ISO-8601> \
  --evidence-ref seo-research-runs/<slug>/<run-id>/evidence/<file>.json
```

`--collected-at` — время получения ответа (UTC), не дата статистики. `evidence-ref` —
локальный путь или очищенный URL; query/fragment и чувствительные параметры удаляются.

### Виды импорта

| kind | result (`--file`) | request (`--request`) |
|---|---|---|
| `wordstat_top` | `top_requests` (с `phrase`) | `keyword` только если нет `result.phrase`; `regions`, `devices`, `num_phrases` |
| `wordstat_dynamics` | `dynamics` | `keyword` только если нет `result.phrase`; `period`, `from_date`, `to_date`; `regions`, `devices` |
| `wordstat_regions` | `regions_distribution` | `keyword` только если нет `result.phrase`; `region_type`; `devices` |
| `search_sync` | `yandex_search_sync` или `DONE` из deferred get | `keyword` только если нет `result.query`; `region`, `page`, `limit`, `search_type`, `sort_by`, `site` |
| `search_deferred` | элемент `results` из submit/get (`SUBMITTED`/`PENDING`/`NOT_CHECKED`/`ERROR`/`UNKNOWN`/`NOT_SUBMITTED`) | `keyword`, `study_id` |
| `search_error` | не нужен | `keyword`, `--http-status`, `--error-code` |
| `wordstat_error` | не нужен | `keyword`, `--method`, `--http-status`, `--error-code` |
| `webmaster_analytics` | `webmaster_query_analytics` | не обязателен (параметры в результате) |
| `webmaster_diagnostics` | `webmaster_diagnostics` | — |
| `webmaster_indexing` | `webmaster_indexing_history` | — |
| `webmaster_in_search` | `webmaster_in_search_history` | — |
| `webmaster_error` | не нужен | `--host-id`, `--method`, `--http-status`, `--error-code` |

Примеры `request.json`:

```json
{"keyword":"фраза","regions":["213"],"devices":["DEVICE_ALL"],"num_phrases":20}
```

```json
{"keyword":"фраза","period":"PERIOD_MONTHLY","from_date":"2025-11-01","to_date":"2025-12-31","regions":["213"],"devices":["DEVICE_ALL"]}
```

```json
{"keyword":"фраза","region_type":"REGION_REGIONS","devices":["DEVICE_ALL"]}
```

```json
{"keyword":"фраза","region":"213","page":0,"limit":10,"search_type":"SEARCH_TYPE_RU","site":null}
```

```json
{"text_indicator":"QUERY","region_ids":[213],"device_type_indicator":"ALL","offset":0,"limit":20}
```

Для `wordstat_error`/`search_error` укажи `--method` (Wordstat), `--http-status` и `--error-code`.
Для `webmaster_error` обязательны `--host-id`, `--method`, `--http-status`, `--error-code`.
Сообщение ошибки и тело ответа не сохраняются. 429/401/403 → `BLOCKED`,
`HOST_NOT_LOADED` → `ERROR` и `BASELINE_PENDING`.
Для общего отказа Wordstat с HTTP-статусом сохрани одну запись ошибки и
ссылку на обезличенное evidence с областью и причиной отказа. Строки с
`GROUP_BLOCKED` и локальные отказы записывай в журнал запуска с 0 попыток.

### `call_id` и ревизии

- `call_id` уникален в базе. Повтор с тем же нормализованным содержимым — no-op.
- Тот же `call_id` с другим содержимым — конфликт; транзакция откатывается.
- Новая выгрузка того же измерения — **новый** `call_id`. Старые наблюдения остаются.
- `collected_at` первой успешной записи сохраняется; повтор не перезаписывает время.

## Чтение

```sh
node storage/cli.mjs call --site-id <slug> --call-id <call-id>
node storage/cli.mjs calls --site-id <slug> --limit 50
node storage/cli.mjs latest --site-id <slug> --keyword "<фраза>"
node storage/cli.mjs baseline --site-id <slug>
node storage/cli.mjs summary
```

`latest` возвращает последнее значение для каждой полной комбинации измерения: метод,
scope (регион/устройство), metric, match type, subject/region, период/даты и unit. Новый
scope не вытесняет другие; SQL LIMIT не применяется до dedup, `limit` ограничивает только
вывод (`truncated_output`). Отсутствующее значение — `null`, реальный ноль — `0`.

## Baseline

- `BASELINE_READY` — есть **числовые** строки `webmaster_daily` (`numeric_baseline.rows > 0`).
  Ранее полученные метрики сохраняются, даже если последний вызов недоступен
  (`current_unavailable`, reason `NUMERIC_BASELINE_PRESENT_CURRENT_UNAVAILABLE`).
- `BASELINE_PENDING` — `NO_WEBMASTER_CALLS`, `HOST_NOT_LOADED`, другое недоступное
  состояние, `CONFIRMED_EMPTY_SELECTION`, `DIAGNOSTICS_ONLY`, `NO_NUMERIC_VALUES` или
  `NO_METRICS`.
- `diagnostics.available`, `empty_selection.confirmed` и `numeric_baseline` показываются
  раздельно. Диагностика и пустая выборка не доказывают KPI baseline; нули не
  подставляются. Порядок вызовов не меняет статус.

## Сравнение

```sh
node storage/cli.mjs compare --site-id <slug> \
  --baseline-call <call-id-1> --current-call <call-id-2>
```

`COMPARABLE` требует совпадения метода, ключевой фразы, региона, устройства,
периода/окна, page/limit и настроек. Иначе — `NOT_COMPARABLE` с `reasons`
(`DIFFERENT_METHOD`, `DIFFERENT_SCOPE`, `DIFFERENT_KEYWORD`). `BASELINE_PENDING`/
`BASELINE_UNAVAILABLE` и `CURRENT_UNAVAILABLE` означают, что сравнение недоступно.
В этих случаях `units` пуст, `summary = {not_computed: true}`, `delta`/`changed` не
вычисляются.

- `partial: true` — truncation/неполная пагинация/неподтверждённый пустой результат.
- `page_valid` и `snapshot_complete` разделены: страница с `next_offset` и последняя
  страница с `offset > 0` дают `PARTIAL`; `count > 0` и 0 строк — `PARTIAL`, не `EMPTY`.
- `freshness.stale: true` — Wordstat `LIMITED_AFTER_CUTOFF`/`UNKNOWN`.
- `delta` — только если оба значения числовые; отсутствующая строка не становится нулём.
- `empty: true` — обе выборки подтверждённо пустые; это не нулевые показы.
- Сравнение описательное: не утверждай, что изменение сайта вызвало разницу.

## Решения и изменения

```sh
node storage/cli.mjs decision-add --site-id <slug> --decision-id <id> \
  --run-id <run-id> --subject "<фраза/URL>" --action "<действие>" \
  --reason "<почему>" --status PROPOSED \
  --evidence-refs '["seo-research-runs/<slug>/<run-id>/evidence/<file>.json"]'

node storage/cli.mjs change-add --site-id <slug> --change-id <id> \
  --status PLANNED --urls '["https://example.com/page"]' \
  --summary "<что планируется>" --hypothesis "<гипотеза>" --target-kpi "CTR" \
  --commit-ref <ref> --pr-ref <ref>
```

Смена статуса с тем же ID — явный переход по allowlist с записью в `status_history`:
`PROPOSED→APPROVED/REJECTED`, `APPROVED→IMPLEMENTED/REJECTED`,
`PLANNED→PUBLISHED/CANCELLED`, `PUBLISHED→REVERTED`. Изменение содержимого без
допустимого перехода — конфликт, а не no-op. Журнал не публикует изменения и не меняет
сайт. Публикация/откат выполняются отдельным согласованным процессом.

## Секреты и backup

Строки и URL проверяются на credential-shaped значения и точные известные
`WEBMASTER_OAUTH_TOKEN`/`WORDSTAT_API_KEY`/`SEARCH_API_KEY` из окружения (включая
URL-decoded форму); host_id секретом не считается. Это не универсальный PII-детектор.

Перед открытием реальной v1-базы обязателен backup закрытой БД: `VACUUM INTO`, SQLite
backup API либо копия `.sqlite` + `-wal` + `-shm` после остановки процессов. Не открывай
`data/seo-research.sqlite` новым кодом до backup; `openDatabase` автоматически применит
миграцию 2. Подробная команда — в `storage/README.md`.

## Offline-проверка

```sh
npm run offline
```

Пример использует синтетические fixtures, два синтетических сайта, мок Webmaster, синтетический
числовой analytics baseline, пустую выборку и диагностику отдельно, сравнимое изменение
и несравнимый регион. Сеть и реальные ключи не используются. Для сохранения временной БД:
`node storage/offline-cycle.mjs --db <path> --keep`.

## Ограничения

- Успешные непустые Webmaster `summary`/истории и реальная пагинация не подтверждены
  live; `summary` не импортируется как метрика. Непустые analytics в offline/тестах
  синтетические.
- Прямого автоматического захвата MCP-вызовов нет: агент сохраняет нормализованный ответ
  в файл. Backup перед будущей миграцией реальной базы не реализован.
- `node:sqlite` может печатать `ExperimentalWarning` в stderr; на MCP stdio это не влияет.
- База, WAL/SHM/journal и локальные отчёты не коммитятся. Не добавляй их в Git.
