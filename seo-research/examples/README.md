# Синтетический цикл SEO

Все сайты, запросы, результаты, метрики и публикации в примере синтетические.
Существующий offline-цикл создаёт два изолированных сайта. Alpha — условная
локальная услуга, Beta — удалённая услуга. Запрос **sample query** представляет
сравнение локальных поставщиков Alpha. **second sample** — сравнение
удалённых услуг Beta, для которого Local SEO не нужен.

Выполняйте команды из каталога проекта после установки зависимостей.
Используйте новую базу для примера. Команды работают в Bash и PowerShell 5.1.

## Evidence и baseline

```sh
node storage/offline-cycle.mjs --db tmp/preview-example.sqlite
node storage/cli.mjs call --db tmp/preview-example.sqlite --site-id alpha-demo --call-id alpha-top-1
node storage/cli.mjs call --db tmp/preview-example.sqlite --site-id alpha-demo --call-id alpha-search-1
node storage/cli.mjs baseline --db tmp/preview-example.sqlite --site-id alpha-demo
node storage/cli.mjs baseline --db tmp/preview-example.sqlite --site-id beta-demo
```

Fixture Alpha показывает сигнал спроса с неподтверждённой свежестью и небольшую
выборку выдачи. Предположим, проверка вымышленной страницы услуги выявила,
что на ней нет зоны обслуживания и условий заказа. Рекомендуем уточнить их
на существующей странице. Синтетический baseline Alpha QUERY за 20 ноября:
120 показов и 7 кликов по запросу sample query. У Beta отдельный срез спроса
и ожидающий baseline Вебмастера. Оставляем Beta в этом состоянии.

## Решение, условная публикация и повторный снимок

Запишите решение Alpha и условную публикацию страницы. Импортируйте
[синтетический повторный снимок](follow-up.json) с теми же QUERY, устройством,
размещением и условиями пагинации, что у baseline.

```sh
node storage/cli.mjs decision-add --db tmp/preview-example.sqlite --site-id alpha-demo --run-id run-alpha-1 --decision-id synthetic-scope --subject "Alpha service eligibility" --action "Clarify service area and eligibility on the existing page" --status APPROVED --reason "Evidence calls alpha-top-1 and alpha-search-1"
node storage/cli.mjs change-add --db tmp/preview-example.sqlite --site-id alpha-demo --change-id synthetic-publication --status PUBLISHED --summary "Synthetic update to https://alpha.example/service" --release-ref synthetic-v2 --published-at 2026-11-25T10:00:00Z --hypothesis "A clearer service boundary helps relevant visitors" --target-kpi "QUERY impressions and clicks"
node storage/cli.mjs run-start --db tmp/preview-example.sqlite --site-id alpha-demo --run-id synthetic-follow-up --goal "Repeat the Alpha QUERY snapshot"
node storage/cli.mjs import --db tmp/preview-example.sqlite --site-id alpha-demo --run-id synthetic-follow-up --call-id alpha-webmaster-follow-up --kind webmaster_analytics --file examples/follow-up.json --collected-at 2026-12-01T10:00:00Z --evidence-ref examples/follow-up.json
node storage/cli.mjs run-finish --db tmp/preview-example.sqlite --site-id alpha-demo --run-id synthetic-follow-up --status COMPLETED
node storage/cli.mjs compare --db tmp/preview-example.sqlite --site-id alpha-demo --baseline-call alpha-webmaster-analytics-numeric-1 --current-call alpha-webmaster-follow-up
```

Ожидается COMPARABLE scope и нулевые дельты совпадающих метрик за 20 ноября.
27 ноября добавляются 145 показов и 9 кликов; для этих строк baseline
отсутствует, дельты null, так как CLI сопоставляет записи Вебмастера по дате.
Ручное сравнение двух синтетических пятниц даёт +25 показов и +2 клика.
Два наблюдения не доказывают эффект публикации. Решение остаётся открытым
для пересмотра после накопления более длинного ряда.

База и её SQLite sidecars остаются в локальном игнорируемом каталоге tmp.
