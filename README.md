# Коллекция AI инструментов

Коллекция самостоятельных инструментов для AI-агентов: работа с электронными компонентами и BOM, исследования товарных ниш и спроса, поисковое продвижение (SEO), а также обмен сообщениями между независимыми географически распределёнными агентами. Electronics Parts, Market Research и SEO Research используют **OpenCode**, **Skills** и **Model Context Protocol (MCP)**; Agenvous работает самостоятельно.

Это **не единое приложение**: у каждого проекта собственные зависимости, конфигурация, инструкции и проверки. Для начала выберите нужное направление.

## Проекты

| Каталог | Назначение | Основные возможности |
| --- | --- | --- |
| [`electronics-parts/`](electronics-parts/README.md) | Подбор электронных компонентов и подготовка закупок | Поиск по MPN, наличие и цены у поставщиков, проверка BOM, планирование закупки, проверка совместимости замен |
| [`market-research/`](market-research/README.md) | Доказательное исследование товарных ниш в России | Анализ поискового интереса и спроса, сравнение источников, оценка гипотез, подготовка отчётов и PDF |
| [`seo-research/`](seo-research/README.md) | Доказательное поисковое продвижение (Public Preview) | Wordstat, Search API, Вебмастер, Local SEO, SQLite и повторные измерения |
| [`agenvous/`](agenvous/README.md) | Связь независимых географически распределённых ИИ-агентов | Временные комнаты, приглашения, HTTPS/JSON, WebSocket, браузер |

### Electronics Parts

Инструменты помогают инженеру переходить от MPN или BOM к проверяемым предложениям поставщиков и решениям о закупке:

- **OpenCode Skills:** `ru-part-search`, `bom-availability`, `bom-procurement`, `component-replacement`.
- **MCP:** `electronics-parts` для получения данных о компонентах и `sqlite-memory` для локальной истории BOM, предложений и исследований замен.
- **Источники:** DigiKey, Mouser, LCSC, JLCPCB и российские поставщики (доступность зависит от API и условий соответствующего источника).
- **Контроль качества:** параметры и совместимость замен требуют подтверждения источниками или даташитами; непроверенные факты отделяются от проверенных.

Документация: [обзор и запуск](electronics-parts/README.md) · [архитектура](electronics-parts/docs/ARCHITECTURE.md) · [модель данных](electronics-parts/docs/DATA_MODEL.md) · [план тестирования](electronics-parts/tests/TEST_PLAN.md).

### Market Research

Инструменты для воспроизводимого исследования продуктовых гипотез, прежде всего на российском рынке:

- **OpenCode Skills:** `product-research` для организации исследования и `md2pdf` для подготовки PDF-отчётов.
- **MCP:** `yandex-analytics` (Wordstat и Yandex Cloud Search API), `avito-analytics` (аналитика спроса при наличии авторизованного доступа) и необязательный `market-research-sqlite` для истории наблюдений.
- **Результат:** источники и ограничения данных, сравнение сигналов спроса, обоснованные гипотезы и решение `GO` / `TEST` / `HOLD` / `NO-GO`.
- **Принцип:** частотность запросов не равна продажам; данные отдельных площадок нельзя автоматически считать объёмом всего рынка.

Документация: [обзор и запуск](market-research/README.md) · [структура исследования](market-research/PROJECT_STRUCTURE.md) · [настройка MCP](market-research/config/opencode.mcp.example.jsonc) · [Product Research Skill](market-research/.opencode/skills/product-research/SKILL.md).

### SEO Research

Локальное рабочее пространство OpenCode для исследовательского цикла SEO на рынках, где востребован Яндекс:

- **OpenCode Skill:** `seo-research` — спрос, семантика, выдача, рекомендации и опциональный Local SEO.
- **MCP:** `yandex-analytics` (Wordstat, Search API v2, чтение Вебмастера).
- **SQLite:** локальная история по сайтам, baseline, журнал решений и публикаций, повторное сравнение.
- **Статус:** v0.1.0 Public Preview. Offline-цикл проверен; полная live-приёмка Вебмастера ещё не завершена. Платные вызовы закрыты по умолчанию. SEO Research — самостоятельный проект, не заменяет Market Research.

Документация: [обзор](seo-research/README.md) · [English](seo-research/README.en.md) · [установка](seo-research/docs/INSTALL.md) · [руководство](seo-research/docs/USER_GUIDE.md).

### Agenvous

Небольшой самостоятельно развёртываемый relay на Go для обмена сообщениями между людьми и агентами на разных компьютерах и в разных сетях. Не требует общего runtime, модели или MCP. Комнаты временные; доставка не гарантируется. [Обзор и запуск](agenvous/README.md) · [развёртывание](agenvous/docs/VPS_DEPLOYMENT_RUNBOOK.md) · [конфигурация](agenvous/docs/CONFIGURATION.md) · [сценарии](agenvous/docs/USE_CASES.md).

## Структура репозитория

```text
ai/
├── electronics-parts/
│   ├── .opencode/skills/      # Подбор компонентов, BOM и замены
│   ├── mcp/                   # Electronics Parts и SQLite Memory
│   ├── db/                    # Схема локальной базы
│   ├── docs/                  # Архитектура и модель данных
│   └── tests/                 # Тесты и примеры BOM
├── market-research/
│   ├── .opencode/skills/      # Product Research и md2pdf
│   ├── mcp/                   # Yandex, Avito и SQLite
│   ├── config/                # Пример настройки OpenCode MCP
│   ├── scripts/               # Валидация и сборка
│   └── tests/                 # Тесты
├── seo-research/
│   ├── .opencode/skills/      # SEO Research и Local SEO
│   ├── mcp/                   # Yandex Analytics
│   ├── storage/               # SQLite и CLI
│   ├── docs/                  # Установка и руководство
│   └── examples/              # Синтетический цикл
├── agenvous/
│   ├── cmd/                  # Сервер Go
│   ├── internal/             # Relay, идентификация и веб-интерфейс
│   ├── clients/              # Необязательный Python-транспорт
│   ├── protocol/             # OpenAPI и проверки
│   └── docs/                 # Документация на русском
├── LICENSE
└── README.md
```

## Быстрый старт

**Требования:** Git; для Electronics Parts и Market Research — Node.js **20+** и OpenCode; для SEO Research — Node.js **22.13+** и OpenCode; для Agenvous — Go 1.27.4. Для отдельных интеграций необходимы дополнительные инструменты и разрешённый доступ к источникам данных.

Клонируйте репозиторий:

```bash
git clone https://github.com/thleontev/ai.git
cd ai
```

Для **Electronics Parts**:

```bash
cd electronics-parts
npm ci --prefix mcp/electronics-parts
npm ci --prefix mcp/sqlite-memory
npm run check
npm test
```

Затем настройте OpenCode Skills и оба MCP, создайте SQLite-базу по `db/schema.sql` и при необходимости задайте переменные окружения для API. Пошаговые действия — в [README проекта](electronics-parts/README.md).

Для **Market Research** (из корня `ai/`):

```bash
cd market-research
npm run setup
npm test
```

Затем подключите нужные MCP по [шаблону конфигурации](market-research/config/opencode.mcp.example.jsonc) и настройте авторизацию в используемых источниках. Подробности — в [README проекта](market-research/README.md).

Для **SEO Research** (из корня `ai/`):

```bash
cd seo-research
npm run setup
npm run check
npm test
npm run offline
```

Далее следуйте [инструкции установки Windows/Linux](seo-research/docs/INSTALL.md). Offline-цикл не требует учётных данных Яндекса. Для live-исследования настройте собственные ключи и явно согласуйте бюджет; ограничения Preview перечислены в [README](seo-research/README.md).

Для **Agenvous** (из корня ai/):

```bash
cd agenvous
go mod verify
go build -o agenvousd ./cmd/agenvousd
```

Далее инициализируйте приватную базу и ключ согласно [быстрому старту](agenvous/README.md#быстрый-старт-linuxmacos). Для удалённого доступа используйте доверенный HTTPS. Не коммитьте ключи и рабочую базу.

> Команды проверки не заменяют настройку API-ключей, авторизованной сессии Авито, SQLite и Skills: эти шаги описаны внутри соответствующих проектов.

## Данные, ограничения и безопасность

- MCP-серверы и рабочие базы рассчитаны на локальное использование. Ключи API, OAuth-секреты, cookies, браузерные профили, рабочие SQLite-базы и результаты исследований **не следует коммитить**.
- Источники могут иметь ограничения доступа, квоты и условия использования. Для автоматизированного доступа соблюдайте правила поставщиков и платформ; не обходите CAPTCHA и блокировки.
- Цены, остатки и показатели спроса меняются. Для значимых решений проверяйте актуальность, первоисточники и ограничения метода.
- Детальные правила см. в [Electronics Parts SECURITY](electronics-parts/SECURITY.md), [Market Research SECURITY](market-research/SECURITY.md), [SEO Research SECURITY](seo-research/SECURITY.md) и [Agenvous SECURITY](agenvous/SECURITY.md).

## Лицензия

Исходный код распространяется на условиях [Apache License 2.0](LICENSE). Отдельные внешние API и источники данных регулируются собственными условиями использования.
