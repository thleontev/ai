// Adapted for SEO Research from market-research. See NOTICE.
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {createWebmasterClient} from "./webmaster.mjs";
import {createBudget} from "./budget.mjs";

const WEBMASTER_FIXTURES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "webmaster",
);

const hostId = "https:example.org:443";
const otherHostId = "https:other.example:443";
const token = "test-secret";

function analyticsRow(overrides = {}) {
  return {
    text_indicator: {type: "QUERY", value: "sample"},
    statistics: [{date: "2024-01-01", field: "CLICKS", value: 0}],
    ...overrides,
  };
}

function fixture({analyticsResponse, indexingResponse, inSearchResponse, fetchImpl, budget} = {}) {
  const calls = [];
  const client = createWebmasterClient({
    token,
    hostId,
    budget,
    fetchImpl:
      fetchImpl ??
      (async (url, opts) => {
        calls.push({url, opts});
        if (url.endsWith("/user")) return Response.json({user_id: 123});
        if (url.endsWith("/hosts")) {
          return Response.json({
            hosts: [
              {host_id: hostId, verified: true, ascii_host_url: "https://example.org/"},
              {host_id: otherHostId, verified: true},
            ],
          });
        }
        if (url.endsWith("/query-analytics/list")) {
          return Response.json(analyticsResponse ?? {count: 1, text_indicator_to_statistics: [analyticsRow()]});
        }
        if (url.includes("/indexing/history")) {
          return Response.json(indexingResponse ?? {indicators: {}});
        }
        if (url.includes("/search-urls/in-search/history")) {
          return Response.json(inSearchResponse ?? {history: []});
        }
        return Response.json({ok: true});
      }),
  });
  return {client, calls};
}

test("verified scope, correct POST payload and pagination, no other hosts exposed", async () => {
  const {client, calls} = fixture({
    analyticsResponse: {count: 3, text_indicator_to_statistics: [analyticsRow()]},
  });
  const status = await client.status();
  assert.equal(status.host_id, hostId);
  assert.equal(JSON.stringify(status).includes("other.example"), false);

  const result = await client.analytics({region_ids: [1], limit: 1});
  assert.equal(result.next_offset, 1);
  assert.equal(result.returned_count, 1);
  assert.equal(calls.length, 3);

  const {url, opts} = calls[2];
  assert.equal(
    url,
    "https://api.webmaster.yandex.net/v4/user/123/hosts/" + encodeURIComponent(hostId) + "/query-analytics/list",
  );
  assert.equal(opts.method, "POST");
  assert.equal(opts.redirect, "error");
  assert.equal(opts.headers.Authorization, "OAuth test-secret");
  assert.deepEqual(JSON.parse(opts.body), {
    text_indicator: "QUERY",
    device_type_indicator: "ALL",
    search_location: "WEB_LOCATION",
    offset: 0,
    limit: 1,
    region_ids: [1],
  });
  await client.summary();
  assert.equal(calls[3].opts.method, "GET");
});

test("unconfigured and invalid inputs fail before network", async () => {
  const {client, calls} = fixture();
  const unconfigured = createWebmasterClient({token: "{env:WEBMASTER_OAUTH_TOKEN}", hostId});
  await assert.rejects(unconfigured.status(), /configure/);
  await assert.rejects(client.analytics({limit: 51}), /invalid/);
  await assert.rejects(client.analytics({offset: -1}), /invalid/);
  await assert.rejects(client.analytics({text_indicator: "OTHER"}), /invalid/);
  assert.equal(calls.length, 0);
});

test("unverified host denied", async () => {
  const {client} = fixture({
    fetchImpl: async url =>
      Response.json(url.endsWith("/user") ? {user_id: 1} : {hosts: [{host_id: hostId, verified: false}]}),
  });
  await assert.rejects(client.summary(), /not verified/);
});

test("401/403/429 pause the source; raw error body is never exposed", async () => {
  for (const statusCode of [401, 403, 429]) {
    let calls = 0;
    const {client} = fixture({
      fetchImpl: async () => {
        calls += 1;
        return new Response(token, {status: statusCode});
      },
    });
    await assert.rejects(client.status(), error => {
      assert.match(error.message, new RegExp(`HTTP ${statusCode}`));
      assert.equal(error.message.includes(token), false);
      return true;
    });
    await assert.rejects(client.status(), /paused/);
    assert.equal(calls, 1);
  }
});

test("API empty page with remaining count is incomplete", async () => {
  const {client} = fixture({
    analyticsResponse: {count: 2, text_indicator_to_statistics: []},
  });
  const result = await client.analytics();
  assert.equal(result.incomplete, true);
  assert.equal(result.next_offset, null);
  assert.equal(result.completeness.incomplete, true);
});

test("analytics validates nested statistics, preserves zero and missing values, and parameters", async () => {
  const {client} = fixture({
    analyticsResponse: {
      count: 1,
      text_indicator_to_statistics: [
        {
          text_indicator: {type: "QUERY", value: "test query"},
          popular_complementary_indicator: {type: "URL", value: "https://example.org/"},
          statistics: [
            {date: "2024-01-01", field: "CLICKS", value: 0},
            {date: "2024-01-01", field: "POSITION"},
            {date: "2024-01-02", field: "IMPRESSIONS", value: 12},
          ],
        },
      ],
    },
  });
  const result = await client.analytics({text_indicator: "QUERY", limit: 20});
  assert.equal(result.returned_count, 1);
  assert.equal(result.count, 1);
  assert.equal(result.incomplete, false);
  assert.equal(result.rows[0].statistics[0].value, 0);
  assert.equal(result.rows[0].statistics[1].value, null);
  assert.equal(result.rows[0].statistics[2].value, 12);
  assert.equal(result.parameters.search_location, "WEB_LOCATION");
  assert.ok(Date.parse(result.fetched_at));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test("analytics rejects mixed indicators and invalid nested statistics", async () => {
  const cases = [
    {
      response: {
        count: 1,
        text_indicator_to_statistics: [
          analyticsRow({text_indicator: {type: "URL", value: "https://example.org/"}}),
        ],
      },
      pattern: /mixed URL rows/,
    },
    {
      response: {count: 1, text_indicator_to_statistics: [{text_indicator: {type: "QUERY", value: "x"}, statistics: "no"}]},
      pattern: /statistics must be an array/,
    },
    {
      response: {
        count: 1,
        text_indicator_to_statistics: [
          analyticsRow({statistics: [{date: "2024-13-01", field: "CLICKS", value: 1}]}),
        ],
      },
      pattern: /statistics\.date/,
    },
    {
      response: {
        count: 1,
        text_indicator_to_statistics: [
          analyticsRow({statistics: [{date: "2024-01-01", field: "UNKNOWN", value: 1}]}),
        ],
      },
      pattern: /unknown statistics\.field/,
    },
    {
      response: {
        count: 1,
        text_indicator_to_statistics: [
          analyticsRow({statistics: [{date: "2024-01-01", field: "CLICKS", value: "1"}]}),
        ],
      },
      pattern: /finite number/,
    },
  ];
  for (const item of cases) {
    const {client} = fixture({analyticsResponse: item.response});
    await assert.rejects(client.analytics(), item.pattern);
  }
});

test("analytics rejects a page larger than the requested local limit", async () => {
  const {client} = fixture({
    analyticsResponse: {count: 2, text_indicator_to_statistics: [analyticsRow(), analyticsRow()]},
  });
  await assert.rejects(client.analytics({limit: 1}), /more rows than/);
});

test("history date range is sent and nested values are validated", async () => {
  const {client, calls} = fixture({
    indexingResponse: {
      indicators: {
        HTTP_2XX: [{date: "2024-01-01T00:00:00,000+0300", value: 5}],
        HTTP_4XX: [{date: "2024-01-02T00:00:00,000+0300", value: "0"}],
      },
    },
    inSearchResponse: {history: [{date: "2024-01-03T00:00:00,000+0300", value: 7}]},
  });

  const indexing = await client.indexingHistory({date_from: "2024-01-01", date_to: "2024-01-31"});
  assert.equal(indexing.data.indicators.HTTP_2XX[0].value, 5);
  assert.equal(indexing.data.indicators.HTTP_4XX[0].value, 0);
  assert.equal(indexing.parameters.date_from, "2024-01-01");
  assert.equal(indexing.parameters.date_to, "2024-01-31");
  assert.match(calls.at(-1).url, /\/indexing\/history\?date_from=2024-01-01&date_to=2024-01-31$/);

  const inSearch = await client.inSearchHistory({date_from: "2024-01-01"});
  assert.equal(inSearch.data.history[0].value, 7);
  assert.match(calls.at(-1).url, /\/search-urls\/in-search\/history\?date_from=2024-01-01$/);
});

test("history rejects invalid dates before network and invalid response shapes", async () => {
  const {client, calls} = fixture();
  await assert.rejects(client.indexingHistory({date_from: "2024-13-01"}), /invalid date_from/);
  await assert.rejects(client.indexingHistory({date_from: "2024-02-01", date_to: "2024-01-01"}), /must not be after/);
  assert.equal(calls.length, 0);

  const missing = fixture({indexingResponse: {}});
  await assert.rejects(missing.client.indexingHistory(), /invalid API response/);

  const unknown = fixture({indexingResponse: {indicators: {HTTP_999: []}}});
  await assert.rejects(unknown.client.indexingHistory(), /unknown indexing indicator/);

  const badValue = fixture({
    indexingResponse: {indicators: {HTTP_2XX: [{date: "2024-01-01T00:00:00,000+0300"}]}},
  });
  await assert.rejects(badValue.client.indexingHistory(), /must be a non-negative integer/);
});

test("network errors and error payloads are sanitized", async () => {
  const network = fixture({
    fetchImpl: async () => {
      throw new Error(token);
    },
  });
  await assert.rejects(network.client.status(), error => {
    assert.match(error.message, /network/);
    assert.equal(error.message.includes(token), false);
    return true;
  });

  const invalidJson = fixture({fetchImpl: async () => new Response("not json", {status: 200})});
  await assert.rejects(invalidJson.client.status(), /invalid JSON/);

  const errorPayload = fixture({
    fetchImpl: async () => new Response(JSON.stringify({error_code: "X", error_message: token}), {status: 500}),
  });
  await assert.rejects(errorPayload.client.status(), error => {
    assert.match(error.message, /HTTP 500/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
});

test("actual ACCESS_FORBIDDEN fixture is surfaced and pauses Webmaster", async () => {
  const forbidden = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "access-forbidden.json"), "utf8"));
  const hosts = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "hosts.json"), "utf8"));
  const client = createWebmasterClient({
    token,
    hostId,
    fetchImpl: async url => {
      if (url.endsWith("/user")) return Response.json({user_id: 123});
      if (url.endsWith("/hosts")) return Response.json(hosts);
      return Response.json(forbidden.body, {status: forbidden.http_status});
    },
  });
  await assert.rejects(client.summary(), error => {
    assert.match(error.message, /ACCESS_FORBIDDEN/);
    assert.match(error.message, /Required scope: COMMON/);
    assert.equal(error.scope, "host");
    assert.equal(error.providerCode, "ACCESS_FORBIDDEN");
    assert.equal(error.httpAttempts, 1);
    return true;
  });
  await assert.rejects(client.summary(), {code: "SOURCE_PAUSED", scope: "host", httpAttempts: 0, skipped: true});
});

test("actual HOST_NOT_LOADED fixture is baseline pending and does not pause Webmaster", async () => {
  const notLoaded = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "host-not-loaded.json"), "utf8"));
  const hosts = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "hosts.json"), "utf8"));
  let calls = 0;
  const client = createWebmasterClient({
    token,
    hostId,
    fetchImpl: async url => {
      calls += 1;
      if (url.endsWith("/user")) return Response.json({user_id: 123});
      if (url.endsWith("/hosts")) return Response.json(hosts);
      if (url.endsWith("/summary")) return Response.json(notLoaded.body, {status: notLoaded.http_status});
      return Response.json({problems: {}});
    },
  });
  await assert.rejects(client.summary(), error => {
    assert.match(error.message, /not loaded/);
    assert.match(error.message, /baseline pending/);
    return true;
  });
  const diagnostics = await client.diagnostics();
  assert.deepEqual(diagnostics.data, {problems: {}});
  assert.equal(calls, 4);
});

test("actual empty analytics fixture is a confirmed empty page, not an error", async () => {
  const empty = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "analytics-empty.json"), "utf8"));
  const {client} = fixture({analyticsResponse: empty});
  const result = await client.analytics({region_ids: [90002], limit: 10});
  assert.equal(result.count, 0);
  assert.equal(result.returned_count, 0);
  assert.deepEqual(result.rows, []);
  assert.equal(result.next_offset, null);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.parameters.region_ids, [90002]);
});

test("actual diagnostics fixture keeps all problem states", async () => {
  const diagnostics = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "diagnostics.json"), "utf8"));
  const hosts = JSON.parse(readFileSync(path.join(WEBMASTER_FIXTURES, "hosts.json"), "utf8"));
  const client = createWebmasterClient({
    token,
    hostId,
    fetchImpl: async url => {
      if (url.endsWith("/user")) return Response.json({user_id: 123});
      if (url.endsWith("/hosts")) return Response.json(hosts);
      return Response.json(diagnostics);
    },
  });
  const result = await client.diagnostics();
  assert.equal(Object.keys(result.data.problems).length, 3);
  assert.equal(result.data.problems.THREATS.state, "ABSENT");
  assert.equal(result.data.problems.DNS_ERROR.state, "NOT_APPLICABLE");
});

test("local Webmaster HTTP budget counts user, hosts and reads", async () => {
  const budget = createBudget({env: {WEBMASTER_MAX_HTTP_ATTEMPTS: "2"}});
  const {client, calls} = fixture({budget});
  const status = await client.status();
  assert.equal(status.host_id, hostId);
  assert.equal(calls.length, 2);
  await assert.rejects(client.summary(), /attempt limit exhausted/);
  assert.equal(calls.length, 2);
  assert.equal(budget.snapshot().sources.webmaster.http_attempts_used, 2);
});
