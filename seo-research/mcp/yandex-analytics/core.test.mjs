import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {
  SEARCH_DEFERRED_MIN_WAIT_MS,
  createYandexApi,
  decodeRawData,
  normalizeDynamics,
  normalizeRegionTree,
  normalizeRegions,
  normalizeSearchResults,
  normalizeTopRequests,
  parseDecimalLike,
  parseIntegerLike,
  parseSearchXml,
} from "./core.mjs";
import {createBudget} from "./budget.mjs";
import {errorDetails} from "./errors.mjs";

const BASE_FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const FIXTURES = path.join(BASE_FIXTURES, "search");
const fixture = name => readFileSync(path.join(FIXTURES, name), "utf8");
const base64 = value => Buffer.from(value, "utf8").toString("base64");
const xmlResponse = xml => ({rawData: base64(xml)});

const BASE_ENV = {
  WORDSTAT_API_KEY: "test-wordstat-key",
  WORDSTAT_FOLDER_ID: "b1gtestfolder",
  WORDSTAT_ALLOW_PAID: "true",
  WORDSTAT_MAX_PAID_REQUESTS: "50",
  SEARCH_API_KEY: "test-search-key",
  SEARCH_FOLDER_ID: "b1gsearchfolder",
  SEARCH_API_ALLOW_PAID: "true",
  SEARCH_API_MAX_PAID_REQUESTS: "10",
};

function makeEnv(overrides = {}) {
  return {...BASE_ENV, ...overrides};
}

function makeApi({env = {}, fetchImpl, ...rest} = {}) {
  return createYandexApi({
    env: makeEnv(env),
    fetchImpl,
    sleepImpl: async () => {},
    random: () => 0,
    now: () => 1700000000000,
    ...rest,
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {status, headers: {"Content-Type": "application/json"}});
}

function textResponse(text, status = 200) {
  return new Response(text, {status});
}

function wordstatInput(overrides = {}) {
  return {phrase: "test phrase", num_phrases: 5, regions: [], devices: [], ...overrides};
}

const daily = {period: "PERIOD_DAILY", from_date: "2026-01-01", to_date: "2026-01-05"};
const dailyNow = () => Date.parse("2026-03-01T00:00:00Z");
const periodRejected = () => jsonResponse({
  code: 3,
  message: "rpc error: code = InvalidArgument desc = The from field value is older than 60 days",
}, 400);

test("13 Wordstat rows with the same rejected period spend one attempt and keep independent results", async () => {
  const sent = [];
  const api = makeApi({
    now: dailyNow,
    env: {WORDSTAT_MAX_PAID_REQUESTS: "15"},
    fetchImpl: async (url, options) => {
      const {phrase, fromDate} = JSON.parse(options.body);
      sent.push(phrase);
      if (fromDate === "2026-01-01T00:00:00Z") return periodRejected();
      return jsonResponse({results: [{date: "2026-01-05T00:00:00Z", count: "0", share: 0}]});
    },
  });
  const journal = [];
  const results = [];
  const plan = [
    {...daily, from_date: "2026-01-02"},
    ...Array(13).fill(daily), {...daily, from_date: "2026-01-05"},
  ];
  for (const [index, dates] of plan.entries()) {
    const input = {...dates, phrase: "synthetic phrase " + index};
    try {
      results.push(await api.dynamics(input));
    } catch (error) {
      journal.push(errorDetails(error));
    }
  }
  assert.deepEqual(sent, ["synthetic phrase 0", "synthetic phrase 1", "synthetic phrase 14"]);
  assert.deepEqual(results.map(result => result.dynamics[0].count), [0, 0]);
  const first = journal[0];
  assert.equal(first.code, "HTTP_ERROR");
  assert.equal(first.http_status, 400);
  assert.equal(first.provider_code, 3);
  assert.equal(first.scope, "group");
  assert.equal(first.reason, "WORDSTAT_PERIOD_UNAVAILABLE");
  assert.deepEqual(first.group, {method: "dynamics", ...daily});
  assert.equal(first.http_attempts, 1);
  assert.equal(journal.slice(1).length, 12);
  for (const skipped of journal.slice(1)) {
    assert.equal(skipped.code, "GROUP_BLOCKED");
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.http_attempts, 0);
    assert.equal(skipped.http_status, null);
    assert.deepEqual(skipped.group, first.group);
  }
  const status = api.budgetStatus();
  assert.equal(status.paid_requests.wordstat.remaining, 12);
  assert.equal(status.sources.wordstat.http_attempts_used, 3);
  assert.equal(status.sources.wordstat.blocked, false);
  assert.deepEqual(status.wordstat_blocked_periods, [first]);
});

test("same-period requests queued concurrently, including equivalent raw requests, share the rejection", async () => {
  let calls = 0;
  const api = makeApi({
    now: dailyNow,
    env: {WORDSTAT_ALLOW_RAW_REQUEST: "true"},
    fetchImpl: async () => {
      calls++;
      return periodRejected();
    },
  });
  const results = await Promise.allSettled([
    api.dynamics({...daily, phrase: "control"}),
    api.rawRequest({path: "dynamics", body: {
      phrase: "raw", period: daily.period,
      fromDate: "2026-01-01T03:00:00+03:00", toDate: "2026-01-05T00:00:00.000Z",
    }}),
    ...Array.from({length: 11}, (_, index) => api.dynamics({...daily, phrase: "phrase " + index})),
  ]);
  assert.equal(calls, 1);
  assert.equal(results[0].reason.code, "HTTP_ERROR");
  assert.ok(results.slice(1).every(row => row.status === "rejected" && row.reason.code === "GROUP_BLOCKED"));
  assert.equal(api.budgetStatus().paid_requests.wordstat.used, 1);
});

test("invalid calendar, aggregation boundaries and clearly expired daily periods cost zero attempts", async () => {
  let calls = 0;
  const api = makeApi({now: dailyNow, fetchImpl: async () => { calls++; }});
  for (const overrides of [
    {from_date: "2026-02-31", to_date: "2026-03-01"},
    {from_date: "2026-01-06"},
    {from_date: "2025-12-30"},
    {period: "PERIOD_MONTHLY"},
    {period: "PERIOD_WEEKLY"},
    {period: "PERIOD_INVALID"},
  ]) {
    await assert.rejects(api.dynamics({...daily, ...overrides, phrase: "test"}), {
      code: "INVALID_ARGUMENT", scope: "group", httpAttempts: 0,
    });
  }
  assert.equal(calls, 0);
  assert.equal(api.budgetStatus().paid_requests.wordstat.used, 0);
  assert.equal(api.budgetStatus().sources.wordstat.http_attempts_used, 0);
});

test("phrase failures and unconfirmed Wordstat responses leave the group open", async () => {
  const api = makeApi({
    now: dailyNow,
    fetchImpl: async (url, options) => {
      const {phrase} = JSON.parse(options.body);
      if (phrase === "bad") return jsonResponse({code: 3, message: "Invalid phrase"}, 400);
      if (phrase === "unknown") return jsonResponse({});
      return jsonResponse({results: []});
    },
  });
  await assert.rejects(api.dynamics({...daily, phrase: "bad"}), {code: "HTTP_ERROR", scope: "request"});
  await assert.rejects(api.dynamics({...daily, phrase: "unknown"}), {
    code: "INVALID_RESPONSE", scope: "request", status: 200, httpAttempts: 1,
  });
  const valid = await Promise.all(["first", "second", "third"].map(phrase => api.dynamics({...daily, phrase})));
  assert.deepEqual(valid.map(result => result.phrase), ["first", "second", "third"]);
  assert.ok(valid.every(result => result.dynamics.length === 0));
  assert.equal(api.budgetStatus().sources.wordstat.http_attempts_used, 5);
  assert.deepEqual(api.budgetStatus().wordstat_blocked_periods, []);
});

test("parallel independent Wordstat groups cannot exceed the paid limit", async () => {
  let calls = 0;
  const api = makeApi({
    now: dailyNow,
    env: {WORDSTAT_MAX_PAID_REQUESTS: "2"},
    fetchImpl: async () => {
      calls++;
      return jsonResponse({results: []});
    },
  });
  const results = await Promise.allSettled(["01", "02", "03", "04", "05"].map((day, index) =>
    api.dynamics({...daily, phrase: "test " + index, from_date: "2026-01-" + day})));
  assert.equal(results.filter(row => row.status === "fulfilled").length, 2);
  for (const row of results.filter(row => row.status === "rejected")) {
    assert.equal(row.reason.code, "BUDGET_EXHAUSTED");
    assert.equal(row.reason.httpAttempts, 0);
  }
  assert.equal(calls, 2);
  assert.equal(api.budgetStatus().paid_requests.wordstat.remaining, 0);
});

test("integer and decimal parsing keeps missing distinct from a real zero", () => {
  assert.equal(parseIntegerLike(0, "count"), 0);
  assert.equal(parseIntegerLike("0", "count"), 0);
  assert.equal(parseIntegerLike(undefined, "count"), null);
  assert.equal(parseIntegerLike(null, "count"), null);
  assert.equal(parseIntegerLike("", "count"), null);
  assert.equal(parseIntegerLike("9007199254740993", "count"), "9007199254740993");
  assert.throws(() => parseIntegerLike(Number.MAX_SAFE_INTEGER + 1, "count"), /not representable/);
  assert.throws(() => parseIntegerLike("abc", "count"), /non-negative integer/);
  assert.throws(() => parseIntegerLike(-1, "count"), /non-negative integer/);
  assert.throws(() => parseIntegerLike({}, "count"), /unsupported type/);

  assert.equal(parseDecimalLike(0, "share"), 0);
  assert.equal(parseDecimalLike("0.0", "share"), 0);
  assert.equal(parseDecimalLike(undefined, "share"), null);
  assert.equal(parseDecimalLike("", "share"), null);
  assert.throws(() => parseDecimalLike("abc", "share"), /must be a number/);
  assert.throws(() => parseDecimalLike({}, "share"), /unsupported type/);
});

test("Wordstat topRequests normalizes counts and reports truncation without placeholder rows", () => {
  const result = normalizeTopRequests(
    {
      totalCount: "0",
      results: [
        {phrase: "a", count: "0"},
        {phrase: "b", count: null},
        {phrase: "c"},
      ],
      associations: [],
    },
    {maxItems: 2},
  );
  assert.equal(result.totalCount, 0);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].count, 0);
  assert.equal(result.results[1].count, null);
  assert.deepEqual(result.truncation.results, {returned_count: 2, total_count: 3, truncated: true});
  assert.equal(result.results.some(item => typeof item === "string"), false);
});

test("Wordstat validates shapes instead of replacing errors with empty arrays", () => {
  assert.throws(() => normalizeTopRequests({}), /neither totalCount nor results/);
  assert.throws(() => normalizeTopRequests({results: "nope"}), /results must be an array/);
  assert.throws(() => normalizeTopRequests({results: [{phrase: "a", count: "abc"}]}), /non-negative integer/);
  assert.throws(() => normalizeDynamics({}), /no results array/);
  assert.throws(
    () => normalizeDynamics({results: [{date: "not-a-date", count: "1"}]}),
    /date must be a date string/,
  );
  assert.throws(() => normalizeRegions({results: [{region: 1}]}), /region must be a string/);
  assert.throws(() => normalizeRegions({}), /no results array/);
  assert.throws(() => normalizeRegionTree({regions: [{label: "x"}]}), /region id/);
});

test("Wordstat dynamics keeps a real zero and a missing metric distinct", () => {
  const result = normalizeDynamics({
    results: [
      {date: "2024-01-01T00:00:00Z", count: "0", share: "0"},
      {date: "2024-02-01T00:00:00Z"},
    ],
  });
  assert.equal(result.dynamics[0].count, 0);
  assert.equal(result.dynamics[0].share, 0);
  assert.equal(result.dynamics[1].count, null);
  assert.equal(result.dynamics[1].share, null);
});

test("synthetic regions tree fixture keeps ids, labels and children", () => {
  const data = JSON.parse(readFileSync(path.join(BASE_FIXTURES, "wordstat", "regions-tree.json"), "utf8"));
  const tree = normalizeRegionTree(data);
  assert.equal(tree.regions[0].id, "90000");
  assert.equal(tree.regions[0].label, "Example country");
  const district = tree.regions[0].children[0];
  assert.equal(district.label, "Example district");
  const region = district.children.find(node => node.id === "90002");
  assert.equal(region.label, "Example region");
  assert.ok(region.children.some(node => node.id === "90003" && node.label === "Example city"));
  const island = district.children.find(node => node.id === "90004");
  assert.equal(island.label, "Example island");
  assert.deepEqual(island.children, []);
});

test("synthetic Wordstat fixtures normalize numeric counts and timestamped dates", () => {
  const top = normalizeTopRequests(
    JSON.parse(readFileSync(path.join(BASE_FIXTURES, "wordstat", "top-requests.json"), "utf8")),
  );
  assert.equal(top.totalCount, 1000);
  assert.equal(top.results[0].count, 1000);

  const dynamics = normalizeDynamics(
    JSON.parse(readFileSync(path.join(BASE_FIXTURES, "wordstat", "dynamics.json"), "utf8")),
  );
  assert.equal(dynamics.dynamics[0].count, 1000);
  assert.equal(dynamics.dynamics[0].share, 0.0004);

  const regions = normalizeRegions(
    JSON.parse(readFileSync(path.join(BASE_FIXTURES, "wordstat", "regions.json"), "utf8")),
  );
  assert.equal(regions.regions[1].region, "90002");
  assert.equal(regions.regions[0].affinityIndex, 75.3);
});

test("synthetic Search response parses without markup leakage", () => {
  const data = JSON.parse(readFileSync(path.join(FIXTURES, "sync-response.json"), "utf8"));
  const result = normalizeSearchResults(data);
  assert.equal(result.confirmedEmpty, false);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].domain, "example.org");
  assert.equal(result.results[0].url, "https://example.org/sample-page");
  assert.equal(result.found, "found 1,000 documents");
});

test("Wordstat accepts confirmed empty result lists but not a missing envelope", () => {
  const top = normalizeTopRequests({totalCount: "0", results: [], associations: []});
  assert.equal(top.totalCount, 0);
  assert.deepEqual(top.results, []);
  assert.deepEqual(top.associations, []);
  assert.equal(top.truncation.results.truncated, false);

  const dynamics = normalizeDynamics({results: []});
  assert.deepEqual(dynamics.dynamics, []);
  const regions = normalizeRegions({results: []});
  assert.deepEqual(regions.regions, []);
  const tree = normalizeRegionTree({regions: []});
  assert.deepEqual(tree.regions, []);
});

test("HTTP 200 with invalid JSON or an unexpected shape is a source error", async () => {
  let calls = 0;
  const invalidJson = makeApi({
    fetchImpl: async () => {
      calls += 1;
      return textResponse("<html>not json</html>");
    },
  });
  await assert.rejects(invalidJson.topRequests(wordstatInput()), /invalid JSON/);
  assert.equal(calls, 1);

  const arrayJson = makeApi({fetchImpl: async () => jsonResponse([])});
  await assert.rejects(arrayJson.topRequests(wordstatInput()), /unexpected JSON shape/);

  const emptyBody = makeApi({fetchImpl: async () => textResponse("")});
  await assert.rejects(emptyBody.topRequests(wordstatInput()), /empty body/);
});

test("401, 403 and 429 stop the source without retries", async () => {
  for (const status of [401, 403, 429]) {
    let calls = 0;
    const api = makeApi({
      fetchImpl: async () => {
        calls += 1;
        return textResponse("test-wordstat-key", status);
      },
    });
    await assert.rejects(api.topRequests(wordstatInput()), {
      status, scope: "source", httpAttempts: 1, code: status === 429 ? "RATE_LIMIT" : "AUTH",
    });
    assert.equal(calls, 1);
    await assert.rejects(api.topRequests(wordstatInput()), {code: "SOURCE_PAUSED", httpAttempts: 0, skipped: true});
    assert.equal(calls, 1);
  }
});

test("temporary 5xx retries are bounded and counted for the free regions tree", async () => {
  let calls = 0;
  const api = makeApi({
    env: {WORDSTAT_MAX_RETRIES: "2"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({error: {message: "server error test-wordstat-key"}}, 500);
    },
  });
  await assert.rejects(api.regionsTree(), error => {
    assert.match(error.message, /HTTP 500/);
    assert.equal(error.message.includes("test-wordstat-key"), false);
    assert.equal(error.httpAttempts, 3);
    return true;
  });
  assert.equal(calls, 3);
});

test("billable Wordstat requests do not retry and report an unknown outcome", async () => {
  let calls = 0;
  const api = makeApi({
    env: {WORDSTAT_MAX_RETRIES: "3"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({error: {message: "boom"}}, 500);
    },
  });
  await assert.rejects(api.topRequests(wordstatInput()), error => {
    assert.match(error.message, /HTTP 500/);
    assert.equal(error.message.includes("do not retry blindly"), true);
    assert.equal(error.indeterminate, true);
    return true;
  });
  assert.equal(calls, 1);
});

test("local HTTP attempt limit stops retries before the next network call", async () => {
  let calls = 0;
  const api = makeApi({
    env: {WORDSTAT_MAX_RETRIES: "3", WORDSTAT_MAX_HTTP_ATTEMPTS: "1"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({error: {message: "boom"}}, 500);
    },
  });
  await assert.rejects(api.regionsTree(), {code: "BUDGET_EXHAUSTED", httpAttempts: 1, skipped: false});
  assert.equal(calls, 1);
});

test("billable Wordstat fails closed without permission while regions_tree stays free", async () => {
  let calls = 0;
  const denied = makeApi({
    env: {WORDSTAT_ALLOW_PAID: "false", WORDSTAT_MAX_PAID_REQUESTS: "0"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({totalCount: "0", results: [], associations: []});
    },
  });
  await assert.rejects(denied.topRequests(wordstatInput()), /disabled locally/);
  assert.equal(calls, 0);

  const free = makeApi({
    env: {WORDSTAT_ALLOW_PAID: "false", WORDSTAT_MAX_PAID_REQUESTS: "0"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({regions: []});
    },
  });
  const tree = await free.regionsTree();
  assert.deepEqual(tree.regions, []);
  assert.equal(calls, 1);
});

test("all billable Wordstat methods share the paid gate", async () => {
  let calls = 0;
  const api = makeApi({
    env: {WORDSTAT_ALLOW_PAID: "false", WORDSTAT_MAX_PAID_REQUESTS: "0"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({results: []});
    },
  });
  await assert.rejects(
    api.dynamics({
      phrase: "test",
      period: "PERIOD_MONTHLY",
      from_date: "2026-01-01",
      to_date: "2026-01-31",
      regions: [],
      devices: [],
    }),
    /disabled locally/,
  );
  await assert.rejects(
    api.regionsDistribution({phrase: "test", region_type: "REGION_REGIONS", devices: []}),
    /disabled locally/,
  );
  assert.equal(calls, 0);
});

test("billable Wordstat limit is enforced before network", async () => {
  let calls = 0;
  const api = makeApi({
    env: {WORDSTAT_MAX_PAID_REQUESTS: "1"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({totalCount: "0", results: [], associations: []});
    },
  });
  await api.topRequests(wordstatInput());
  assert.equal(calls, 1);
  await assert.rejects(api.topRequests(wordstatInput()), /limit would be exceeded/);
  assert.equal(calls, 1);
});

test("free regions_tree does not consume the paid Wordstat counter", async () => {
  const env = makeEnv({WORDSTAT_MAX_PAID_REQUESTS: "1"});
  const budget = createBudget({env});
  const api = createYandexApi({
    env,
    budget,
    sleepImpl: async () => {},
    now: () => 1700000000000,
    fetchImpl: async url => {
      if (url.endsWith("/getRegionsTree")) return jsonResponse({regions: []});
      return jsonResponse({totalCount: "0", results: [], associations: []});
    },
  });
  await api.regionsTree();
  assert.equal(budget.usage().paid_requests.wordstat.used, 0);
  await api.topRequests(wordstatInput());
  assert.equal(budget.usage().paid_requests.wordstat.used, 1);
});

test("freshness metadata reports the configured Wordstat cutoff without claiming current data", async () => {
  const api = makeApi({
    now: () => Date.parse("2026-12-01T00:00:00Z"),
    fetchImpl: async () => jsonResponse({totalCount: "0", results: [], associations: []}),
  });
  const result = await api.topRequests(wordstatInput());
  assert.equal(result.phrase, "test phrase");
  assert.deepEqual(result.parameters, {regions: [], devices: [], num_phrases: 5});
  assert.equal(result.data_freshness.status, "LIMITED_AFTER_CUTOFF");
  assert.equal(result.data_freshness.cutoff_date, "2026-10-07");
  assert.equal(result.data_freshness.as_of, null);
  assert.match(result.data_freshness.note, /does not prove freshness/);
  const status = api.budgetStatus();
  assert.equal(status.paid_requests.wordstat.allowed, true);
  assert.match(JSON.stringify(status), /LIMITED_AFTER_CUTOFF/);
});

test("freshness metadata flags a requested period beyond the cutoff and unknown/off/not-reached states", async () => {
  const afterCutoff = makeApi({
    now: () => Date.parse("2026-12-01T00:00:00Z"),
    fetchImpl: async () => jsonResponse({results: []}),
  });
  const dynamics = await afterCutoff.dynamics({
    phrase: "test",
    period: "PERIOD_MONTHLY",
    from_date: "2026-01-01",
    to_date: "2026-12-31",
    regions: [],
    devices: [],
  });
  assert.equal(dynamics.phrase, "test");
  assert.equal(dynamics.data_freshness.requested_period_after_cutoff, true);
  assert.equal(dynamics.data_freshness.requested_to_date, "2026-12-31");

  const beforeCutoff = makeApi({
    now: () => Date.parse("2026-09-01T00:00:00Z"),
    fetchImpl: async () => jsonResponse({totalCount: "0", results: [], associations: []}),
  });
  assert.equal((await beforeCutoff.topRequests(wordstatInput())).data_freshness.status, "CUTOFF_NOT_REACHED");

  const unknown = makeApi({
    env: {WORDSTAT_DATA_CUTOFF_DATE: "off"},
    fetchImpl: async () => jsonResponse({totalCount: "0", results: [], associations: []}),
  });
  const unknownResult = await unknown.topRequests(wordstatInput());
  assert.equal(unknownResult.data_freshness.status, "UNKNOWN");
  assert.equal(unknownResult.data_freshness.cutoff_date, null);

  const literalEnv = makeApi({
    env: {WORDSTAT_DATA_CUTOFF_DATE: "{env:WORDSTAT_DATA_CUTOFF_DATE}"},
    fetchImpl: async () => jsonResponse({totalCount: "0", results: [], associations: []}),
  });
  const literalResult = await literalEnv.topRequests(wordstatInput());
  assert.equal(literalResult.data_freshness.cutoff_date, "2026-10-07");
});

test("invalid Wordstat cutoff fails before network", async () => {
  let calls = 0;
  const api = makeApi({
    env: {WORDSTAT_DATA_CUTOFF_DATE: "2026-13-40"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({totalCount: "0", results: [], associations: []});
    },
  });
  await assert.rejects(api.topRequests(wordstatInput()), /invalid WORDSTAT_DATA_CUTOFF_DATE/);
  assert.equal(calls, 0);
});

test("Cloud requests disable automatic redirects", async () => {
  const redirects = [];
  const api = makeApi({
    fetchImpl: async (url, options) => {
      redirects.push(options.redirect);
      if (url.endsWith("/getRegionsTree")) return jsonResponse({regions: []});
      return jsonResponse(xmlResponse(fixture("results.xml")));
    },
  });
  await api.regionsTree();
  await api.searchSync({query: "test"});
  assert.deepEqual(redirects, ["error", "error"]);
});

test("paid Search API is disabled by default and fails closed before network", async () => {
  let calls = 0;
  const api = makeApi({
    env: {SEARCH_API_ALLOW_PAID: "false", SEARCH_API_MAX_PAID_REQUESTS: "0"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse(xmlResponse(fixture("results.xml")));
    },
  });
  await assert.rejects(api.searchSync({query: "test"}), /disabled locally/);
  assert.equal(calls, 0);
});

test("paid Search API limit is enforced before any request", async () => {
  let calls = 0;
  const api = makeApi({
    env: {SEARCH_API_MAX_PAID_REQUESTS: "1"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse(xmlResponse(fixture("results.xml")));
    },
  });
  const first = await api.searchSync({query: "test"});
  assert.equal(first.results.length, 2);
  assert.equal(calls, 1);
  await assert.rejects(api.searchSync({query: "second"}), /limit would be exceeded/);
  assert.equal(calls, 1);
});

test("paid sync network failure is indeterminate and is not retried", async () => {
  let calls = 0;
  const api = makeApi({
    fetchImpl: async () => {
      calls += 1;
      throw new Error("secret test-search-key");
    },
  });
  await assert.rejects(api.searchSync({query: "test"}), error => {
    assert.match(error.message, /outcome is unknown/);
    assert.equal(error.indeterminate, true);
    assert.equal(error.message.includes("test-search-key"), false);
    return true;
  });
  assert.equal(calls, 1);
});

test("paid batch limit is checked before any network call", async () => {
  let calls = 0;
  const api = makeApi({
    env: {SEARCH_API_MAX_PAID_REQUESTS: "2"},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({id: "op"});
    },
  });
  await assert.rejects(
    api.searchDeferredSubmit({queries: [{query: "one"}, {query: "two"}, {query: "three"}]}),
    /limit would be exceeded/,
  );
  assert.equal(calls, 0);
});

test("Search deferred preflight excludes locally invalid phrases from the paid plan", async () => {
  const api = makeApi({
    env: {SEARCH_API_MAX_PAID_REQUESTS: "1"},
    fetchImpl: async () => jsonResponse({id: "op"}),
  });
  const result = await api.searchDeferredSubmit({queries: [{query: " "}, {query: "valid phrase"}]});
  assert.deepEqual(result.results.map(item => item.status), ["ERROR", "SUBMITTED"]);
  assert.equal(result.results[0].failure.http_attempts, 0);
  assert.equal(result.results[1].http_attempts, 1);
  assert.equal(result.usage.paid_requests.search.used, 1);
});

test("Search XML fixture is parsed without markup leakage", () => {
  const result = normalizeSearchResults(xmlResponse(fixture("results.xml")));
  assert.equal(result.found, "found 2 results");
  assert.equal(result.confirmedEmpty, false);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].title, "Example first & title");
  assert.equal(result.results[0].snippet, 'First headline with "quotes".');
  assert.equal(result.results[0].domain, "example.org");
  assert.equal(result.results[0].language, "ru");
  assert.equal(result.results[1].snippet, "Second passage text.");
});

test("Search XML distinguishes missing rawData, corrupt XML, API error and confirmed empty", () => {
  assert.throws(() => normalizeSearchResults({}), /no rawData/);
  assert.throws(() => normalizeSearchResults({rawData: "!!!!"}), /not valid base64/);
  assert.throws(() => normalizeSearchResults({rawData: base64("not xml")}), /not a Yandex Search XML/);
  assert.throws(() => normalizeSearchResults(xmlResponse(fixture("corrupt.xml"))), /corrupt or truncated/);
  assert.throws(
    () => normalizeSearchResults(xmlResponse(fixture("error-code2.xml"))),
    /Search API error \(code 2\)/,
  );

  const empty = normalizeSearchResults(xmlResponse(fixture("empty-error15.xml")));
  assert.equal(empty.confirmedEmpty, true);
  assert.equal(empty.found, "0");
  assert.deepEqual(empty.results, []);
});

test("Search XML accepts rawData nested in an operation response", () => {
  const xml = fixture("results.xml");
  const result = parseSearchXml(decodeRawData({response: {rawData: base64(xml)}}));
  assert.equal(result.results.length, 2);
});

test("deferred batch preserves submitted ids and reports every element on partial failure", async () => {
  const calls = [];
  const api = makeApi({
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({url, body});
      const query = body.query.queryText;
      if (query === "ok") return jsonResponse({id: "op_1"});
      if (query === "timeout") throw new Error("secret test-search-key");
      return jsonResponse({id: "op_3"});
    },
  });

  const submitted = await api.searchDeferredSubmit({
    study_id: "study-test",
    queries: [{query: "ok"}, {query: "timeout"}, {query: "later"}],
  });
  assert.deepEqual(
    submitted.results.map(item => item.status),
    ["SUBMITTED", "UNKNOWN", "NOT_SUBMITTED"],
  );
  assert.equal(submitted.results[0].request_id, "op_1");
  assert.equal(submitted.results[0].study_id, "study-test");
  assert.equal(submitted.results[0].parameters.query.queryText, "ok");
  assert.equal(submitted.results[1].may_have_been_submitted, true);
  assert.equal(submitted.results[1].failure.http_attempts, 1);
  assert.equal(submitted.results[1].failure.retryable, false);
  assert.equal(submitted.results[2].http_attempts, 0);
  assert.equal(JSON.stringify(submitted).includes("test-search-key"), false);
  assert.deepEqual(submitted.counts, {
    requested: 3,
    submitted: 1,
    failed: 0,
    unknown: 1,
    not_submitted: 1,
  });
  assert.equal(calls.length, 2);

  const list = await api.searchDeferredList();
  assert.equal(list.pending.length, 1);
  assert.equal(list.pending[0].request_id, "op_1");
  assert.equal(list.pending[0].study_id, "study-test");
  assert.equal(list.pending[0].status, "WAITING");
  assert.ok(Date.parse(list.pending[0].ready_after) >= 1700000000000 + SEARCH_DEFERRED_MIN_WAIT_MS);
});

test("deferred batch continues after a deterministic per-query error", async () => {
  const api = makeApi({
    fetchImpl: async (url, options) => {
      const query = JSON.parse(options.body).query.queryText;
      if (query === "bad") return jsonResponse({error: {message: "bad query"}}, 400);
      return jsonResponse({id: "op_good"});
    },
  });
  const result = await api.searchDeferredSubmit({queries: [{query: "bad"}, {query: "good"}]});
  assert.deepEqual(result.results.map(item => item.status), ["ERROR", "SUBMITTED"]);
  assert.equal(result.results[1].request_id, "op_good");
  assert.equal(result.counts.failed, 1);
  assert.equal(result.counts.submitted, 1);
});

test("deferred get and list isolate operations by study", async () => {
  let calls = 0;
  const api = makeApi({
    fetchImpl: async (url, options) => {
      calls += 1;
      const body = JSON.parse(options.body);
      if (body.query) return jsonResponse({id: "op_study"});
      return jsonResponse({done: false});
    },
  });
  await api.searchDeferredSubmit({study_id: "study-a", queries: [{query: "q"}]});
  const blocked = await api.searchDeferredGet({request_ids: ["op_study"], study_id: "study-b"});
  assert.equal(blocked.results[0].status, "ERROR");
  assert.match(blocked.results[0].error, /another study/);
  assert.equal(calls, 1);
  assert.equal((await api.searchDeferredList({study_id: "study-b"})).pending.length, 0);
  assert.equal((await api.searchDeferredList({study_id: "study-a"})).pending.length, 1);
});

test("deferred get validates operations and stops after an auth error", async () => {
  const api = makeApi({
    fetchImpl: async url => {
      if (url.endsWith("/operations/op_1")) {
        return jsonResponse({done: true, response: xmlResponse(fixture("results.xml"))});
      }
      if (url.endsWith("/operations/op_bad")) return jsonResponse({done: "yes"});
      if (url.endsWith("/operations/op_missing")) return jsonResponse({error: {message: "not found"}}, 404);
      return jsonResponse({done: false});
    },
  });

  const done = await api.searchDeferredGet({request_ids: ["op_1"]});
  assert.equal(done.results[0].status, "DONE");
  assert.equal(done.results[0].results.length, 2);

  const malformed = await api.searchDeferredGet({request_ids: ["op_bad"]});
  assert.equal(malformed.results[0].status, "ERROR");
  assert.match(malformed.results[0].error, /done must be a boolean/);

  const missing = await api.searchDeferredGet({request_ids: ["op_missing"]});
  assert.equal(missing.results[0].status, "ERROR");
  assert.match(missing.results[0].error, /HTTP 404/);

  let calls = 0;
  const blockedApi = makeApi({
    fetchImpl: async () => {
      calls += 1;
      return textResponse("nope", 401);
    },
  });
  const blocked = await blockedApi.searchDeferredGet({request_ids: ["op_a", "op_b"]});
  assert.equal(blocked.results[0].status, "ERROR");
  assert.equal(blocked.results[1].status, "NOT_CHECKED");
  assert.equal(calls, 1);
});

test("raw_request is disabled by default, allowlisted and budgeted", async () => {
  let calls = 0;
  const disabled = makeApi({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({});
    },
  });
  await assert.rejects(disabled.rawRequest({path: "topRequests"}), /disabled by default/);
  assert.equal(calls, 0);

  const enabled = makeApi({
    env: {WORDSTAT_ALLOW_RAW_REQUEST: "true"},
    fetchImpl: async (url, options) => {
      calls += 1;
      assert.equal(JSON.parse(options.body).folderId, "b1gtestfolder");
      return jsonResponse({totalCount: "1", results: [], associations: []});
    },
  });
  await assert.rejects(enabled.rawRequest({path: "deleteSomething"}), /not allowlisted/);
  assert.equal(calls, 0);
  const result = await enabled.rawRequest({path: "topRequests", body: {phrase: "x"}});
  assert.equal(result.path, "topRequests");
  assert.equal(calls, 1);
});

test("raw_request billable paths obey the Wordstat paid gate; the free path does not", async () => {
  let calls = 0;
  const denied = makeApi({
    env: {
      WORDSTAT_ALLOW_RAW_REQUEST: "true",
      WORDSTAT_ALLOW_PAID: "false",
      WORDSTAT_MAX_PAID_REQUESTS: "0",
    },
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({totalCount: "0", results: [], associations: []});
    },
  });
  await assert.rejects(denied.rawRequest({path: "topRequests"}), /disabled locally/);
  assert.equal(calls, 0);

  const free = makeApi({
    env: {
      WORDSTAT_ALLOW_RAW_REQUEST: "true",
      WORDSTAT_ALLOW_PAID: "false",
      WORDSTAT_MAX_PAID_REQUESTS: "0",
    },
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({regions: []});
    },
  });
  const result = await free.rawRequest({path: "getRegionsTree"});
  assert.equal(calls, 1);
  assert.equal(result.data_freshness, undefined);
});

test("errors and budget status never expose configured secrets", async () => {
  const api = makeApi({
    fetchImpl: async () =>
      jsonResponse(
        {error: {message: "Authorization: Api-Key test-wordstat-key folderId b1gtestfolder"}},
        500,
      ),
  });
  await assert.rejects(api.topRequests(wordstatInput()), error => {
    assert.equal(error.message.includes("test-wordstat-key"), false);
    assert.equal(error.message.includes("b1gtestfolder"), false);
    return true;
  });
  const status = JSON.stringify(api.budgetStatus());
  assert.equal(status.includes("test-wordstat-key"), false);
  assert.equal(status.includes("b1gtestfolder"), false);
  assert.match(status, /in-memory/);
});

// --- Wordstat response and Search parameter regressions ---

test("Wordstat: confirmed zero stays a measurement, missing both fields stays an error", () => {
  const zeroFixture = JSON.parse(
    readFileSync(path.join(BASE_FIXTURES, "wordstat", "top-requests-zero.json"), "utf8"),
  );
  const zero = normalizeTopRequests(zeroFixture);
  assert.equal(zero.totalCount, 0);
  assert.deepEqual(zero.results, []);
  assert.deepEqual(zero.truncation.results, {returned_count: 0, total_count: 0, truncated: false});

  // Synthetic reconstruction of the confirmed predicate: both fields were absent.
  // The original response bodies were not saved.
  const missingFields = JSON.parse(
    readFileSync(path.join(BASE_FIXTURES, "wordstat", "top-requests-unconfirmed-empty.json"), "utf8"),
  );
  assert.throws(
    () => normalizeTopRequests(missingFields),
    error => {
      assert.equal(error.code, "INVALID_RESPONSE");
      assert.match(error.message, /neither totalCount nor results/);
      assert.match(error.message, /top-level keys: none; unknown_key_count: 0\)/);
      assert.match(error.message, /not treated as zero demand/);
      return true;
    },
  );
});

test("Wordstat invalid response reports allowlisted keys and only a count for unknown keys", () => {
  const payload = {
    arbitraryAsciiKey: "synthetic-private-value",
    AQVN_testCredential123: "synthetic-token-value",
    customerId987654321: "customer@example.org",
    error: {nestedPrivateField: "private nested value"},
    message: "private provider message",
  };
  assert.throws(
    () => normalizeTopRequests(payload),
    error => {
      assert.equal(error.code, "INVALID_RESPONSE");
      for (const privateText of [
        "arbitraryAsciiKey", "AQVN_testCredential123", "customerId987654321",
        "synthetic-private-value", "synthetic-token-value", "customer@example.org",
        "nestedPrivateField", "private nested value", "private provider message",
      ]) {
        assert.equal(error.message.includes(privateText), false);
      }
      assert.match(error.message, /top-level keys: error, message; unknown_key_count: 3\)/);
      return true;
    },
  );
});

test("Search sort_by accepts only the documented public values", async () => {
  const bodies = [];
  const api = makeApi({
    fetchImpl: async (url, options) => {
      bodies.push(JSON.parse(options.body));
      return jsonResponse({rawData: base64(fixture("results.xml"))});
    },
  });

  await api.searchSync({query: "q relevance", sort_by: "relevance"});
  await api.searchSync({query: "q time", sort_by: "time"});
  await api.searchSync({query: "q default"});

  assert.equal(bodies[0].sortSpec.sortMode, "SORT_MODE_BY_RELEVANCE");
  assert.equal(bodies[0].sortSpec.sortOrder, "SORT_ORDER_DESC");
  assert.equal(bodies[1].sortSpec.sortMode, "SORT_MODE_BY_TIME");
  assert.equal(Object.hasOwn(bodies[2], "sortSpec"), false);
});

test("Search rejects provider-style sort_by before network and before spending budget", async () => {
  let calls = 0;
  const api = makeApi({
    fetchImpl: async (url) => {
      calls += 1;
      if (url.endsWith("/searchAsync")) return jsonResponse({id: "op_demo"});
      return jsonResponse({rawData: base64(fixture("results.xml"))});
    },
  });

  await assert.rejects(api.searchSync({query: "q", sort_by: "SORT_BY_RELEVANCE"}), error => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, /invalid sort_by/);
    assert.match(error.message, /"relevance"/);
    return true;
  });
  assert.equal(calls, 0);
  const usage = api.budgetStatus();
  assert.equal(usage.paid_requests.search.used, 0);
  assert.equal(usage.sources.search.http_attempts_used, 0);

  // The same contract is enforced per deferred item: one bad item never reaches the network.
  const deferred = await api.searchDeferredSubmit({
    queries: [{query: "q1", sort_by: "SORT_MODE_BY_TIME"}, {query: "q2", sort_by: "time"}],
  });
  assert.equal(deferred.results[0].status, "ERROR");
  assert.match(deferred.results[0].error, /invalid sort_by/);
  assert.equal(calls, 1);
  assert.equal(deferred.results[1].status, "SUBMITTED");
});

test("Search rejects a long credential-like sort_by without reflecting it or spending budget", async () => {
  let calls = 0;
  const api = makeApi({
    fetchImpl: async () => {
      calls += 1;
      throw new Error("An invalid sort_by must not reach fetch");
    },
  });
  const sortBy = "AQVN_TEST_SORT_SECRET_" + "credential-fragment".repeat(5);
  const message = 'invalid sort_by; accepted values are "relevance" and "time".';

  await assert.rejects(api.searchSync({query: "q", sort_by: sortBy}), error => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.equal(error.message, message);
    return true;
  });
  const deferred = await api.searchDeferredSubmit({queries: [{query: "q", sort_by: sortBy}]});
  assert.equal(deferred.results[0].status, "ERROR");
  assert.equal(deferred.results[0].error, message);
  assert.equal(calls, 0);
  const usage = api.budgetStatus();
  assert.equal(usage.sources.search.http_attempts_used, 0);
  assert.equal(usage.paid_requests.search.used, 0);
});

test("HTTP 429 records Retry-After, pauses the source and is not retried", async () => {
  let calls = 0;
  const api = makeApi({
    fetchImpl: async () => {
      calls += 1;
      return new Response("quota", {status: 429, headers: {"Retry-After": "42"}});
    },
  });

  await assert.rejects(api.searchSync({query: "q"}), error => {
    assert.equal(error.code, "RATE_LIMIT");
    assert.equal(error.status, 429);
    assert.match(error.message, /HTTP 429 \(Retry-After: 42s\)/);
    assert.match(error.message, /paused for this run/);
    return true;
  });
  assert.equal(calls, 1);

  await assert.rejects(api.searchSync({query: "q2"}), /source paused after HTTP 429/);
  assert.equal(calls, 1);
});

test("HTTP 429 omits unsupported and invalid Retry-After values and still pauses the source", async () => {
  for (const header of ["Wed, 21 Oct 2015 07:28:00 GMT", "private-header-value", "1234567"]) {
    let calls = 0;
    const api = makeApi({
      fetchImpl: async () => {
        calls += 1;
        return new Response("quota", {status: 429, headers: {"Retry-After": header}});
      },
    });

    await assert.rejects(api.searchSync({query: "q"}), error => {
      assert.equal(error.code, "RATE_LIMIT");
      assert.equal(error.status, 429);
      assert.match(error.message, /HTTP 429\. Source paused for this run/);
      assert.equal(error.message.includes(header), false);
      assert.doesNotMatch(error.message, /Retry-After/i);
      return true;
    });
    await assert.rejects(api.searchSync({query: "q2"}), {code: "SOURCE_PAUSED"});
    assert.equal(calls, 1);
    assert.equal(api.budgetStatus().paid_requests.search.used, 1);
  }
});
