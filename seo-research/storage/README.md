# Локальное хранилище SEO Research (SQLite MVP)

Локальное хранилище по [docs/SQLITE_DESIGN.md](../docs/SQLITE_DESIGN.md). Один локальный
SQLite-файл, несколько сайтов, без сервера, отдельного MCP и новых npm-зависимостей.
Используется встроенный `node:sqlite` (`DatabaseSync`), минимум Node 22.13.

Это **локальная память измерений**, не аналитическая платформа: она хранит нормализованные
наблюдения, baseline и журнал решений. Хранилище не вызывает Yandex API, не повторяет
отложенные запросы, не меняет сайт и не публикует отчёты.

## Быстрый старт

Из каталога `seo-research`:

```sh
npm run check
npm test
node storage/offline-cycle.mjs
```

Полный offline-цикл на fixtures (два синтетических сайта, baseline, сравнимое и
несравнимое сравнение) не использует сеть и реальные ключи. Числовой baseline alpha
построен на явно синтетических analytics-значениях; diagnostics и пустая выборка
сохраняются отдельно. По умолчанию база создаётся во временном каталоге и удаляется;
`--keep` или `--db <path>` сохраняют её.

База по умолчанию: `data/seo-research.sqlite` (вне Git). Каталог `data/`,
файлы `*.sqlite`, `*.db`, WAL/SHM/journal исключены в `.gitignore`.

## Ограниченный интерфейс

```sh
node storage/cli.mjs help
node storage/cli.mjs init
node storage/cli.mjs site-add --site-id alpha --origin https://example.com --label "Example" \
  --host-id "https:example.com:443"
node storage/cli.mjs run-start --site-id alpha --run-id 2026-11-30-baseline --goal "Baseline"
node storage/cli.mjs import --site-id alpha --run-id 2026-11-30-baseline \
  --call-id wstat-top-1 --kind wordstat_top \
  --request request.json --file mcp-result.json \
  --collected-at 2026-11-30T10:00:00Z \
  --evidence-ref seo-research-runs/alpha/2026-11-30-baseline/evidence/wordstat-top.json
node storage/cli.mjs baseline --site-id alpha
node storage/cli.mjs latest --site-id alpha --keyword "фраза"
node storage/cli.mjs compare --site-id alpha --baseline-call wstat-top-1 --current-call wstat-top-2
node storage/cli.mjs run-finish --site-id alpha --run-id 2026-11-30-baseline --status COMPLETED
```

`--host-id` нужен для Webmaster: он канонизируется (scheme/hostname/port, IDN,
дефолтный порт) и должен совпадать с `canonical_origin`; один `host_id` нельзя привязать
к двум сайтам. Успешный Webmaster-ответ обязан содержать `result.host_id`; для ошибок
`--host-id` передаётся явно. Для Wordstat/Search host не нужен.

CLI принимает только фиксированные команды и флаги. SQL, произвольные поля и сырые
HTTP-ответы не принимаются. Все операции параметризованы, поля проверяются по allowlist.

### Импорт

`--file` — **нормализованный результат MCP-инструмента** (объект, который вернул
`yandex-analytics`), сохранённый без ручного переписывания значений. Если результат
содержит фактические параметры (`phrase` и `parameters` у Wordstat, `query`/`parameters`
у Search), код берёт их как источник истины; request-алиасы (`keyword`, `phrase`,
`query`) сверяются и при расхождении отклоняются. Если фактических параметров нет
(старые fixtures), требуется явный полный `--request`; отсутствующий scope не считается
`ALL` и не подставляется из одного только keyword. В `params` сохраняется
`parameters_source: "mcp_parameters" | "request"`. Несовпадение `request` и фактического
результата отклоняется. Прямого автоматического захвата MCP-вызовов нет: агент сохраняет
нормализованный ответ в файл.

| `--kind` | `--file` | `--request` (обязательные поля) |
|---|---|---|
| `wordstat_top` | результат `top_requests` (с `phrase`, если есть) | `keyword` только если нет `result.phrase`; опционально `regions`, `devices`, `num_phrases` |
| `wordstat_dynamics` | результат `dynamics` | `keyword` только если нет `result.phrase`; `period`, `from_date`, `to_date`; опционально `regions`, `devices` |
| `wordstat_regions` | результат `regions_distribution` | `keyword` только если нет `result.phrase`; `region_type`; опционально `devices` |
| `search_sync` | результат `yandex_search_sync` или элемент `DONE` из deferred get | `keyword` только если нет `result.query`; опционально `region`, `page`, `limit`, `search_type`, `sort_by`, `site` |
| `search_deferred` | элемент `results` из submit/get (SUBMITTED/PENDING/NOT_CHECKED/ERROR/UNKNOWN/NOT_SUBMITTED) | `keyword`, `study_id` |
| `search_error` | не нужен (`--file` не требуется) | `keyword`, `--http-status`, `--error-code` |
| `wordstat_error` | не нужен (`--file` не требуется) | `keyword`, `--method`, `--http-status`, `--error-code` |
| `webmaster_analytics` | результат `webmaster_query_analytics` | параметры уже есть в результате |
| `webmaster_diagnostics` | результат `webmaster_diagnostics` | — |
| `webmaster_indexing` | результат `webmaster_indexing_history` | — |
| `webmaster_in_search` | результат `webmaster_in_search_history` | — |
| `webmaster_error` | не нужен (`--file` не требуется) | `--host-id`, `--method`, `--http-status`, `--error-code` |

Сайт для Webmaster должен быть зарегистрирован с `--host-id`; для успешных ответов
дополнительно сверяется `result.host_id`, для ошибок `--host-id` передаётся явно.
Для Search при наличии `result.parameters` отсутствие `region`/`site` — фактическое
отсутствие; переданные в request значения в этом случае отклоняются, а не добавляются.

Пример `request.json` для Wordstat:

```json
{
  "keyword": "фраза",
  "regions": ["213"],
  "devices": ["DEVICE_ALL"],
  "num_phrases": 20
}
```

Пример для Webmaster analytics (если `result.parameters` отсутствует):

```json
{
  "text_indicator": "QUERY",
  "region_ids": [213],
  "device_type_indicator": "ALL",
  "offset": 0,
  "limit": 20
}
```

## Что хранится и что нет

Таблицы миграций 1–2: `sites`, `runs`, `source_calls`, `keywords`,
`demand_observations`, `serp_results`, `webmaster_daily`, `site_health`, `changes`,
`decisions`. Миграция 2 добавила `status_history` к журналам решений и изменений.

- **Append-only наблюдения.** Новый `call_id` — новая ревизия. Повтор того же `call_id`
  с тем же нормализованным содержимым — no-op. Тот же `call_id` с другим содержимым —
  конфликт и rollback; нужно использовать новый `call_id`.
- **NULL ≠ 0.** Отсутствующее значение остаётся `NULL`. Реальный ноль хранится как `0`.
  Пустая выборка — `source_calls.status = 'EMPTY'`, без фиктивных строк метрик.
- **Ошибка ≠ пустая выборка.** `ERROR`/`BLOCKED`/`UNKNOWN` не создают строк метрик.
- **Wordstat.** `totalCount` (broad), результаты и ассоциации — раздельно; пересечения
  не суммируются. Хранятся `data_cutoff_date`, `data_freshness`, `as_of`, truncation.
- **Search.** Порядок в полученном списке (`position`), page и настройки. `found`
  хранится как текст и не превращается в число. `confirmedEmpty` отличается от
  неподтверждённого пустого результата. Результаты Авито сохраняются как наблюдение,
  но не считаются прямым конкурентом.
- **Webmaster.** `QUERY` и `URL` — раздельно; URL-индикатор очищается как URL. `count=0`
  — подтверждённая пустая выборка, а не нулевые показы/клики. Диагностика сохраняет
  `ABSENT` и `NOT_APPLICABLE` раздельно. `HOST_NOT_LOADED` → `BASELINE_PENDING`.
  Импорт сверяет `host_id` с зарегистрированным сайтом; чужой или отсутствующий host
  отклоняется без записи.
- **Секреты.** Токены, заголовки, cookies, folder/user ID, сырые payload и сообщения
  ошибок не сохраняются. URL очищается от credentials и чувствительных query-параметров,
  evidence ref — локальная ссылка без query/fragment. `agreed_limits` принимает только
  известные числовые/boolean-поля; label/goal/skill/refs и ключевые фразы проверяются на
  credential-shaped значения и на точные известные значения `WEBMASTER_OAUTH_TOKEN`,
  `WORDSTAT_API_KEY`, `SEARCH_API_KEY` из окружения (включая URL-decoded форму). Это не
  универсальный PII-детектор; host_id не считается секретом.

`page_snapshots` и отдельный реестр `deferred_operations` не входят в миграции 1–2:
метаданные отложенного Search сохраняются в `source_calls` (`SUBMITTED`/`BLOCKED`,
`request_id`, `study_id`, `ready_after`, фаза `PENDING`) без автоматического повтора.

## Изоляция и схема

- Каждая операция принимает `site_id` явно. `runs`, `source_calls`, `keywords`,
  `demand_observations`, `serp_results`, `webmaster_daily`, `site_health`, `decisions`
  связаны составными FK; чужой `run_id`/`call_id`/`keyword_id` отклоняется.
- `PRAGMA foreign_keys=ON`, `busy_timeout`, WAL для локального файла, `user_version`.
- Миграции транзакционные. База с будущей версией схемы не открывается.
- Один `call_id` глобально уникален; запись того же ID в другой сайт — ошибка изоляции.

## Baseline и сравнение

`baseline --site-id` возвращает:

- `BASELINE_READY` только при наличии **числового KPI baseline** — строк
  `webmaster_daily` с непустым `value_num`. Ранее полученные метрики сохраняются, даже
  если последний вызов Webmaster недоступен; текущая доступность указывается отдельно
  (`current_unavailable`, `current_call`, `reason = NUMERIC_BASELINE_PRESENT_CURRENT_UNAVAILABLE`).
- `BASELINE_PENDING` с причиной `NO_WEBMASTER_CALLS`, `HOST_NOT_LOADED`, другим
  недоступным состоянием, `CONFIRMED_EMPTY_SELECTION`, `DIAGNOSTICS_ONLY`,
  `NO_NUMERIC_VALUES` или `NO_METRICS`.

Ответ также раздельно показывает `numeric_baseline` (`available`, `rows`, `call_id`),
`diagnostics` (`available`, `calls`, `health_rows`) и `empty_selection.confirmed`.
Диагностика и подтверждённая пустая выборка **не доказывают** готовность KPI и не
превращаются в нулевые метрики. Порядок вызовов не меняет это правило: пустая выборка
после `HOST_NOT_LOADED` и `HOST_NOT_LOADED` после пустой выборки остаются pending.

`compare` сравнивает только сопоставимые вызовы: тот же метод, ключевая фраза, регион,
устройство, период/окно, page/limit и настройки. Иначе возвращается
`NOT_COMPARABLE`/`BASELINE_PENDING`/`BASELINE_UNAVAILABLE`; в этом случае `units` пуст,
`summary = {not_computed: true}`, а `delta`/`changed` не вычисляются. `BASELINE_PENDING`
и недоступная текущая сторона не сравниваются как метрики.

Пагинация Webmaster хранится отдельно от полноты снимка: `page_valid` показывает
корректность страницы, `snapshot_complete` — собран ли весь набор с offset 0. Страница с
`next_offset` или последняя страница с `offset > 0` дают `PARTIAL`; `count > 0` и ноль
строк — `PARTIAL`, не `EMPTY`. Неполная пагинация и truncation дают `partial: true`.
`delta` вычисляется только когда оба значения числовые; отсутствующая строка не
заменяется нулём. Сравнение описательное и не доказывает причинность изменения сайта.

## Решения и изменения

`decision-add` и `change-add` ведут журнал: subject/action/status/evidence refs,
URL/commit/PR/release refs, planned/published/reverted timestamps, гипотеза и target KPI.
Смена статуса с тем же ID — явный переход по allowlist (`PROPOSED→APPROVED/REJECTED`,
`APPROVED→IMPLEMENTED/REJECTED`, `PLANNED→PUBLISHED/CANCELLED`, `PUBLISHED→REVERTED`) с
записью в `status_history`. Изменение содержимого с тем же ID без допустимого перехода —
конфликт, а не no-op. Изменения сайта выполняются отдельным согласованным процессом;
хранилище ничего не публикует.

## Миграция реальной базы и backup

Миграция 2 автоматически добавляет `status_history` при открытии v1-базы. Автоматического
backup-движка нет. Перед первым открытием **реальной** v1-базы этим кодом:

1. Остановите все процессы, которые могут писать в базу, и дождитесь завершения WAL.
2. Сделайте консистентный backup, а не копируйте только основной файл при живом WAL.
   Предпочтительно `VACUUM INTO` через сырой `DatabaseSync` (не `openDatabase`, чтобы не
   запустить миграцию):

   ```powershell
   cd seo-research
   @'
   const {DatabaseSync} = require("node:sqlite");
   const db = new DatabaseSync("data/seo-research.sqlite");
   db.exec("VACUUM INTO 'data/backup-before-v2.sqlite'");
   db.close();
   '@ | node
   ```

   Альтернатива — SQLite backup API или копирование `.sqlite`, `-wal` и `-shm` только
   после полной остановки процессов. Целевой файл backup не должен существовать.
3. Проверьте, что backup открывается отдельным read-only соединением, и сохраните его вне
   Git. Только после этого запускайте `storage/cli.mjs`, который применит миграцию 2.

В этом PR реальной v1-базы нет: миграция v1→v2 проверена на временной БД. Для будущих
v3+ backup также обязателен; отдельный движок backup в MVP не добавляется. Файлы backup
попадают под `*.sqlite`/`data/` в `.gitignore` и не коммитятся.

## Ограничения MVP

- Успешные непустые ответы Webmaster `summary`/историй пока не подтверждены live;
  `summary` не импортируется как метрика, чтобы не выдумывать поля.
- Реальная пагинация Webmaster и успешные непустые analytics не проверены live.
  Непустые analytics-данные в offline-цикле и тестах синтетические и помечены.
- Wordstat cutoff по умолчанию — `2026-10-07`. Месячный bucket после cutoff не
  доказывает daily-покрытие; сравнение помечает такие данные как `stale`.
- `regions_distribution` хранит ID региона, режим агрегации (`region_type`) и порядок
  ответа; уровень геодерева в ответе API не приходит и не выдумывается. Тип конкурента и
  факты его предложения хранилище не выводит: сохраняются только наблюдаемые поля SERP
  (порядок, URL, домен, заголовок).
- Нет фонового сбора, планировщика, дашборда и отдельного MCP. Прямого автоматического
  захвата MCP-вызовов нет: нормализованный ответ сохраняется агентом в файл. Отложенные
  Search-запросы не повторяются автоматически.
- Миграция 2 добавляет `status_history`. Автоматический backup-движок не реализован;
  безопасная процедура backup перед миграцией реальной v1 описана выше.
- `node:sqlite` в Node 22/24 может выводить `ExperimentalWarning` в stderr. Это не
  влияет на stdio-протокол MCP и не является ошибкой хранилища.

## Windows smoke

```powershell
cd seo-research
$env:NODE_NO_WARNINGS = "1"
npm run check
npm test
node storage/offline-cycle.mjs
node storage/cli.mjs init --db "$env:TEMP\seo-research-seo-smoke.sqlite"
node storage/cli.mjs summary --db "$env:TEMP\seo-research-seo-smoke.sqlite"
Remove-Item "$env:TEMP\seo-research-seo-smoke.sqlite*" -Force
```

Проверено на Windows с временной БД без реальных секретов; CI запускает те же тесты на
Ubuntu и отдельный Windows-job для storage.
