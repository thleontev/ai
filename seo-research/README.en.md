# SEO Research v0.1.1 Public Preview

SEO Research is a local OpenCode workspace for evidence-based SEO in markets
where Yandex is relevant. Use it to assess search demand and results, link
recommendations to evidence, and compare measurements after a site change.

[Русский README](README.md) · [Руководство пользователя](docs/USER_GUIDE.md)

## How it works

- The [OpenCode Skill](.opencode/skills/seo-research/SKILL.md) guides query
  selection, evidence collection, recommendations and repeat measurement. The
  optional [local SEO workflow](.opencode/skills/seo-research/references/local-seo.md)
  covers geographic differences where they matter to the business.
- The [Yandex Analytics MCP](mcp/yandex-analytics/README.md) runs locally over
  stdio. It exposes Wordstat, Yandex Search API v2 and read operations for one
  configured Webmaster host per process. Component version is **1.2.1**.
- The [SQLite CLI](storage/README.md) stores per-site observations, decisions
  and publications. Import normalized evidence explicitly. Site changes are
  performed outside the workspace by the site's operator.

The workspace measures Yandex evidence and uses it to form hypotheses. An SEO
recommendation carries no guarantee about rankings or inclusion in AI answers.

## Get started

Install Git, Node.js 22.13+ and npm. Use OpenCode 2.4.3 for the Skill and MCP.
From the `seo-research/` project directory, run `npm run setup`, `npm run check`, `npm test`
and `npm run offline` (`npm.cmd` in Windows PowerShell 5.1).
The [installation guide](docs/INSTALL.en.md) covers both platforms and the
local MCP config. The [synthetic example (Russian)](examples/README.md) walks through
query intent, evidence, baseline, a publication record and a comparison.

### First free preflight

For a separate live preflight, configure your own keys and verified host using
the [Yandex API setup guide](docs/YANDEX_API_SETUP.md). In OpenCode, load
`seo-research` and inspect `budget_status`. Confirm that both paid gates are
closed, then ask for `regions_tree` (the free Wordstat region catalog),
`webmaster_status` and `webmaster_summary` for the verified host. Review
permission, host and data availability separately. Offline setup and tests need
no credentials or live preflight. The MCP uses Webmaster read operations, while
the provider's `webmaster:verify` OAuth scope grants broader site permissions.

An explicitly approved paid run requires both an allow flag and a positive
request ceiling for the chosen source. The default pairs are
`WORDSTAT_ALLOW_PAID=false` / `WORDSTAT_MAX_PAID_REQUESTS=0` and
`SEARCH_API_ALLOW_PAID=false` / `SEARCH_API_MAX_PAID_REQUESTS=0`.
Separate local caps count HTTP attempts. All counters are in memory and reset
with the process. Maintain a manual cumulative request and cost log across
restarts. An error can still be billable, and local cost estimates and
request ceilings cannot cap the provider's bill. Use provider billing as the
source of truth. [Current Yandex pricing](https://aistudio.yandex.ru/en/docs/search-api/pricing)

Validate shared parameters before a batch. If a probe is needed, use its
result in the study. A confirmed Wordstat daily-window rejection blocks
further calls with the same dates and aggregation for the MCP process.
Independent groups can proceed within their approved limits.
[Batch guide (Russian)](docs/USER_GUIDE.md#пакет-запросов).

## Known limitations

- **Wordstat.** Yandex documents that statistics are unavailable after
  **2026-10-07**. The MCP exposes the cutoff and `data_freshness`. A successful
  response can still have `as_of: null`; treat its period as unconfirmed.
  If both `totalCount` and `results` are missing, response semantics are
  **UNKNOWN** and the MCP reports `INVALID_RESPONSE`. An explicit zero with
  empty results is a supported measurement. [Wordstat documentation](https://aistudio.yandex.ru/ru/docs/search-api/concepts/wordstat)
- **Search API.** Synchronous results were observed live. Live acceptance of
  deferred search is limited. HTTP 429 was observed and its cause remains
  **UNKNOWN**. The MCP pauses the source on 429. Keep result samples tied to
  the query, region, device and time used.
- **Webmaster.** Authorization, diagnostics and an empty analytics response
  were verified live. Nonempty statistics, real pagination and a repeated
  end-to-end live SEO cycle are pending. The synthetic cycle illustrates the
  data flow and exercises mock contracts.
- **Workspace.** SQLite, research artifacts and credentials stay local.
  History is imported manually, and the workspace has no scheduled collection.

[Changelog (Russian)](CHANGELOG.md) · [Release notes (Russian)](RELEASE_NOTES.md) ·
[Security](SECURITY.md) · [Apache-2.0](LICENSE) · [Attribution](NOTICE)
