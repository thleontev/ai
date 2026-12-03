// Adapted for SEO Research from market-research. See NOTICE.
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js";
import {z} from "zod";
import {createWebmasterClient} from "./webmaster.mjs";
import {createBudget} from "./budget.mjs";
import {
  createYandexApi,
  DEVICE_VALUES,
  FAMILY_MODE_VALUES,
  L10N_VALUES,
  PERIOD_VALUES,
  REGION_TYPE_VALUES,
  SEARCH_MAX_QUERIES_PER_SUBMIT,
  SEARCH_MAX_RESULTS_PER_QUERY,
  SEARCH_TYPE_VALUES,
  SORT_BY_VALUES,
  WORDSTAT_RAW_ALLOWED_PATHS,
} from "./core.mjs";
import {errorDetails, redactSecrets, safeErrorMessage} from "./errors.mjs";

const budget = createBudget({env: process.env});
const api = createYandexApi({env: process.env, budget});
const webmaster = createWebmasterClient({
  token: process.env.WEBMASTER_OAUTH_TOKEN,
  hostId: process.env.WEBMASTER_HOST_ID,
  budget,
});
const allSecrets = [...api.secrets, ...webmaster.secrets];

function textResult(value) {
  return {content: [{type: "text", text: JSON.stringify(value, null, 2)}]};
}

function errorResult(error) {
  const details = errorDetails(error, allSecrets);
  const content = [{type: "text", text: redactSecrets(safeErrorMessage(error), allSecrets)}];
  if (details) content.push({type: "text", text: JSON.stringify(details)});
  return {
    content,
    ...(details ? {structuredContent: details} : {}),
    isError: true,
  };
}

function runTool(handler) {
  return Promise.resolve()
    .then(handler)
    .then(textResult, errorResult);
}

const devicesSchema = z
  .array(z.enum(DEVICE_VALUES))
  .optional()
  .default([])
  .describe("Device types to count. Empty = all devices.");

const regionsSchema = z
  .array(z.string())
  .optional()
  .default([])
  .describe("Region IDs (as returned by regions_tree). Empty = all regions.");

const dateRangeSchema = {
  date_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("Start date YYYY-MM-DD (inclusive). Omit for the API default (current day)."),
  date_to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("End date YYYY-MM-DD (inclusive). Omit for the API default (current day)."),
};

function registerTools(server) {
  for (const [name, description, method] of [
    [
      "webmaster_status",
      "Verify the locally configured site and OAuth access; no other account sites returned.",
      webmaster.status,
    ],
    ["webmaster_summary", "Read site summary.", webmaster.summary],
    ["webmaster_diagnostics", "Read site diagnostics.", webmaster.diagnostics],
  ]) {
    server.registerTool(name, {description, inputSchema: {}}, () => runTool(method));
  }

  server.registerTool(
    "webmaster_indexing_history",
    {
      description:
        "Read indexing history (HTTP status series) for a date range. Dates and values are validated. API default is the current day.",
      inputSchema: dateRangeSchema,
    },
    input => runTool(() => webmaster.indexingHistory(input)),
  );

  server.registerTool(
    "webmaster_in_search_history",
    {
      description:
        "Read pages-in-search history for a date range. Dates and values are validated. API default is the current day.",
      inputSchema: dateRangeSchema,
    },
    input => runTool(() => webmaster.inSearchHistory(input)),
  );

  server.registerTool(
    "webmaster_query_analytics",
    {
      description:
        "Read daily query OR URL statistics for the last two weeks, organic web results, one bounded page. " +
        "Specify region IDs for regional results; empty region_ids means all regions. " +
        "QUERY and URL rows are validated separately and never mixed. Not a query-by-URL cross-tab. " +
        "Local limit is 50 rows per page; continue with next_offset.",
      inputSchema: {
        text_indicator: z.enum(["QUERY", "URL"]).default("QUERY"),
        region_ids: z.array(z.number().int().positive()).max(20).default([]),
        device_type_indicator: z.enum(["ALL", "DESKTOP", "MOBILE_AND_TABLET", "MOBILE", "TABLET"]).default("ALL"),
        offset: z.number().int().min(0).max(2147483647).default(0),
        limit: z.number().int().min(1).max(50).default(20),
      },
    },
    input => runTool(() => webmaster.analytics(input)),
  );

  server.registerTool(
    "budget_status",
    {
      title: "Local API budget and source status",
      description:
        "Returns process-local HTTP attempt counters, paid request counters for Wordstat and Search API, paused " +
        "sources, blocked Wordstat dynamics periods and the data-freshness cutoff. Counters reset only when the MCP process " +
        "restarts; they are not provider quota or a billing ledger. No secrets, folder IDs or tokens are returned.",
      inputSchema: {},
    },
    () => runTool(() => api.budgetStatus()),
  );

  server.registerTool(
    "top_requests",
    {
      title: "Top requests for a phrase",
      description:
        "Returns the last 30 days statistics for popular queries containing the phrase and queries similar to it " +
        "(top + associations). Operators like !, +, [] are NOT supported by the API. One phrase per call. " +
        "Billable: requires WORDSTAT_ALLOW_PAID=true and WORDSTAT_MAX_PAID_REQUESTS>0; no automatic retries. " +
        "Response includes `data_freshness`; official documentation reports no Wordstat statistics after the " +
        "configured cutoff (default 2026-10-07). A 200 response does not prove freshness. " +
        "Missing counts are null, not 0. Lists over 300 items are reported in `truncation` metadata. " +
        "A response without totalCount and results is returned as an INVALID_RESPONSE source error (the shape is " +
        "reported, but its semantics are unconfirmed); treat it as missing data, not as zero demand.",
      inputSchema: {
        phrase: z.string().min(1).max(400).describe("Keyword or phrase to get statistics for."),
        num_phrases: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .default(20)
          .describe("How many top results to return (1-2000)."),
        regions: regionsSchema,
        devices: devicesSchema,
      },
    },
    input => runTool(() => api.topRequests(input)),
  );

  server.registerTool(
    "dynamics",
    {
      title: "Query frequency dynamics over time",
      description:
        "Returns the frequency of a phrase over time (daily/weekly/monthly). toDate must be the end of the period: " +
        "for PERIOD_MONTHLY the last day of a month, for PERIOD_WEEKLY a Sunday. Dates are YYYY-MM-DD. " +
        "For PERIOD_DAILY, from_date cannot be older than 60 days. Confirmed period errors block calls with " +
        "the same aggregation and dates; a GROUP_BLOCKED response uses no HTTP attempt. " +
        "Billable: requires WORDSTAT_ALLOW_PAID=true and WORDSTAT_MAX_PAID_REQUESTS>0; no automatic retries. " +
        "Response includes `data_freshness` and flags whether the requested period is after the configured cutoff. " +
        "Missing counts/share values are null, not 0.",
      inputSchema: {
        phrase: z.string().min(1).max(400).describe("Keyword or phrase to get statistics for."),
        period: z
          .enum(PERIOD_VALUES)
          .optional()
          .default("PERIOD_MONTHLY")
          .describe("Aggregation period. The PERIOD_ prefix is required by the API."),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Start date, YYYY-MM-DD."),
        to_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("End date, YYYY-MM-DD. Must be the last day of the period."),
        regions: regionsSchema,
        devices: devicesSchema,
      },
    },
    input => runTool(() => api.dynamics(input)),
  );

  server.registerTool(
    "regions_distribution",
    {
      title: "Query distribution across regions",
      description:
        "Returns the distribution of the number of queries containing the phrase by region for the last 30 days: " +
        "count, share, and affinityIndex (interest index, %; above 100 = hotter than average). " +
        "Billable: requires WORDSTAT_ALLOW_PAID=true and WORDSTAT_MAX_PAID_REQUESTS>0; no automatic retries. " +
        "Response includes `data_freshness`; do not present it as current if the cutoff limits the data. " +
        "Missing values are null, not 0.",
      inputSchema: {
        phrase: z.string().min(1).max(400).describe("Keyword or phrase to get statistics for."),
        region_type: z
          .enum(REGION_TYPE_VALUES)
          .optional()
          .default("REGION_REGIONS")
          .describe("Show only cities, only regions, or everything."),
        devices: devicesSchema,
      },
    },
    input => runTool(() => api.regionsDistribution(input)),
  );

  server.registerTool(
    "regions_tree",
    {
      title: "Wordstat regions reference",
      description:
        "Returns the validated tree of all Wordstat-supported regions with IDs and names. Other tools accept these " +
        "region IDs. Free method: does not consume the paid Wordstat request limit. Cached for 24 hours.",
      inputSchema: {},
    },
    () => runTool(() => api.regionsTree()),
  );

  if (api.rawRequestEnabled) {
    server.registerTool(
      "raw_request",
      {
        title: "Raw Wordstat API call (restricted debug)",
        description:
          "Restricted debug tool, enabled locally with WORDSTAT_ALLOW_RAW_REQUEST=true. Only read-only endpoints " +
          `are allowed: ${WORDSTAT_RAW_ALLOWED_PATHS.join(", ")}. folderId is injected automatically. ` +
          "Billable paths (topRequests/dynamics/regions) also require WORDSTAT_ALLOW_PAID and " +
          "WORDSTAT_MAX_PAID_REQUESTS; getRegionsTree is free. Uses the same in-memory HTTP attempt budget and " +
          "source pause rules as normal tools.",
        inputSchema: {
          path: z.enum([...WORDSTAT_RAW_ALLOWED_PATHS]).describe("Allowlisted Wordstat endpoint path."),
          body: z
            .record(z.string(), z.unknown())
            .optional()
            .default({})
            .describe("Request body; folderId is added automatically."),
        },
      },
      input => runTool(() => api.rawRequest(input)),
    );
  }

  const searchQuerySchema = z.object({
    query: z.string().min(1).max(400).describe("Поисковый запрос (макс. 400 символов)."),
    region: z
      .string()
      .optional()
      .describe(
        "ID региона Яндекса (например 213 — Москва, 973 — Сургут; список и ID бери из regions_tree); только для SEARCH_TYPE_RU.",
      ),
    site: z.string().optional().describe("Ограничение site:<домен>. Добавляется к тексту запроса."),
    page: z.number().int().min(0).optional().describe("Номер страницы выдачи, 0-based (по умолчанию 0)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(SEARCH_MAX_RESULTS_PER_QUERY)
      .optional()
      .describe("Число результатов на страницу (по умолчанию 10, максимум 250)."),
    search_type: z
      .enum(SEARCH_TYPE_VALUES)
      .optional()
      .describe("Тип поиска: RU/COM/TR/BE/KK/UZ (по умолчанию SEARCH_TYPE_RU)."),
    sort_by: z
      .enum(SORT_BY_VALUES)
      .optional()
      .describe("Сортировка: relevance (по умолчанию) или time (по дате). Другие значения, включая SORT_MODE_* и SORT_BY_*, отклоняются."),
    fix_typo: z.boolean().optional().describe("Исправлять опечатки (по умолчанию true)."),
    family_mode: z
      .enum(FAMILY_MODE_VALUES)
      .optional()
      .describe("Семейный фильтр (по умолчанию FAMILY_MODE_NONE — фильтрация выключена)."),
    l10n: z
      .enum(L10N_VALUES)
      .optional()
      .describe("Локализация интерфейса результата (по умолчанию LOCALIZATION_RU)."),
  });

  server.registerTool(
    "yandex_search_sync",
    {
      title: "Yandex web search (synchronous)",
      description:
        "Synchronous Yandex search via the official Search API. Returns URL, title and snippet for each result. " +
        "Paid request: requires SEARCH_API_ALLOW_PAID=true and SEARCH_API_MAX_PAID_REQUESTS>0 locally; fails closed " +
        "otherwise. One paid request per call; no automatic retries because the outcome may be indeterminate. " +
        "Missing rawData or invalid XML is an error, not an empty result. Current pricing: " +
        "https://yandex.cloud/ru/docs/search-api/pricing\n" +
        "Parameter contract: sort_by is \"relevance\" (default) or \"time\" — provider enums such as " +
        "SORT_MODE_BY_RELEVANCE or SORT_BY_RELEVANCE are rejected before any network call. Other enums keep the " +
        "provider form: search_type SEARCH_TYPE_RU, family_mode FAMILY_MODE_NONE, l10n LOCALIZATION_RU.\n" +
        "Example: {\"query\":\"<phrase>\",\"region\":\"<id from regions_tree>\",\"page\":0,\"limit\":10," +
        "\"search_type\":\"SEARCH_TYPE_RU\",\"sort_by\":\"relevance\"}.",
      inputSchema: {...searchQuerySchema.shape},
    },
    input => runTool(() => api.searchSync(input)),
  );

  server.registerTool(
    "yandex_search_deferred_submit",
    {
      title: "Yandex web search (deferred batch submit)",
      description:
        "Submits up to 50 deferred (asynchronous) search queries. Paid requests: requires " +
        "SEARCH_API_ALLOW_PAID=true and SEARCH_API_MAX_PAID_REQUESTS>0; the whole batch is checked before any " +
        "network call. Returns one result per query with status SUBMITTED, ERROR, UNKNOWN or NOT_SUBMITTED, plus " +
        "request_id and actual parameters. A partial failure never hides already submitted request_ids. " +
        "Results are ready after at least 5 minutes and retained for 12 hours. The agent MUST warn the user about " +
        "the wait. Current pricing: https://yandex.cloud/ru/docs/search-api/pricing",
      inputSchema: {
        queries: z
          .array(searchQuerySchema)
          .min(1)
          .max(SEARCH_MAX_QUERIES_PER_SUBMIT)
          .describe("Batch of search queries to submit for deferred processing."),
        study_id: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional local study label recorded with each request_id to keep operations apart."),
      },
    },
    input => runTool(() => api.searchDeferredSubmit(input)),
  );

  server.registerTool(
    "yandex_search_deferred_get",
    {
      title: "Yandex deferred search results (collect)",
      description:
        "Collects results for previously submitted deferred searches by request_id. Returns status PENDING " +
        "(not ready yet, min 5 minutes), DONE (validated results), ERROR, or NOT_CHECKED if collection stopped. " +
        "Operation errors are sanitized. Results are retained for 12 hours.",
      inputSchema: {
        request_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(SEARCH_MAX_QUERIES_PER_SUBMIT)
          .describe("Operation/request IDs returned by yandex_search_deferred_submit."),
        study_id: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional study filter; IDs recorded for another study are not collected."),
      },
    },
    input => runTool(() => api.searchDeferredGet(input)),
  );

  server.registerTool(
    "yandex_search_deferred_list",
    {
      title: "Yandex deferred search — list pending",
      description:
        "Lists deferred search submissions registered in this server process (request_id, query, parameters, " +
        "study_id, submitted_at, ready_after, expiry, status). The registry is in memory and is lost on restart; " +
        "save request_id values in the local run manifest.",
      inputSchema: {
        study_id: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional study filter; without it all process-local submissions are listed."),
      },
    },
    input => runTool(() => api.searchDeferredList(input)),
  );
}

const server = new McpServer({
  name: "Yandex Analytics",
  version: "1.2.1",
});

registerTools(server);

await server.connect(new StdioServerTransport());
