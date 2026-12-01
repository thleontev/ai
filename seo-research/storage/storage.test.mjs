import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {databaseInfo, openDatabase, withTransaction} from "./db.mjs";
import {MIGRATIONS} from "./schema.mjs";
import {
  ImportConflictError,
  IsolationError,
  StorageError,
  ValidationError,
  baselineStatus,
  compareCalls,
  getCall,
  getSite,
  importByKind,
  latestDemand,
  listChanges,
  listDecisions,
  recordChange,
  recordDecision,
  registerSite,
  startRun,
  storageSummary,
} from "./store.mjs";
import {runOfflineCycle} from "./offline-cycle.mjs";
import {
  normalizeDynamics,
  normalizeRegions,
  normalizeSearchResults,
  normalizeTopRequests,
  parseSearchXml,
} from "../mcp/yandex-analytics/core.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = join(HERE, "..");
const FIXTURES = join(WORKSPACE, "mcp", "yandex-analytics", "fixtures");
const fixture = (...parts) => readFileSync(join(FIXTURES, ...parts), "utf8");
const fixtureJson = (...parts) => JSON.parse(fixture(...parts));

const FRESHNESS = {
  source: "wordstat",
  status: "LIMITED_AFTER_CUTOFF",
  cutoff_date: "2026-10-07",
  as_of: null,
  window: "last_30_days",
  requested_to_date: null,
  requested_period_after_cutoff: null,
};

const ALPHA_HOST = "https:alpha.example:443";
const BETA_HOST = "https:beta.example:443";

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-store-"));
  const path = join(dir, "test.sqlite");
  const db = openDatabase({path});
  try {
    return fn(db, path);
  } finally {
    db.close();
    removeDir(dir);
  }
}

function removeDir(dir) {
  rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
}

function setup(db, siteId = "alpha", origin = "https://alpha.example", runId = "run-1", webmasterHostId = null) {
  registerSite(db, {siteId, origin, label: `Site ${siteId}`, webmasterHostId});
  startRun(db, {siteId, runId, goal: "test run"});
  return runId;
}

function topResult(overrides = {}) {
  const base = normalizeTopRequests(fixtureJson("wordstat", "top-requests.json"));
  return {...base, data_freshness: FRESHNESS, ...overrides};
}

function topInput(overrides = {}) {
  return {
    siteId: "alpha",
    runId: "run-1",
    callId: "call-top-1",
    collectedAt: "2026-11-30T10:00:00Z",
    request: {keyword: "sample query", regions: ["213"], devices: ["DEVICE_ALL"]},
    result: topResult(),
    ...overrides,
  };
}

function searchRequest(overrides = {}) {
  return {
    keyword: "sample query",
    region: "213",
    page: 0,
    limit: 10,
    search_type: "SEARCH_TYPE_RU",
    site: null,
    ...overrides,
  };
}

function analyticsRow(text, field = "IMPRESSIONS", date = "2026-11-20", indicator = "QUERY", value = 1) {
  return {
    text_indicator: {type: indicator, value: text},
    statistics: [{date, field, value}],
  };
}

function analyticsResult(rows, overrides = {}) {
  const indicator = overrides.indicator ?? "QUERY";
  const offset = overrides.offset ?? 0;
  const limit = overrides.limit ?? 20;
  return {
    host_id: ALPHA_HOST,
    fetched_at: "2026-11-30T10:05:00Z",
    parameters: {
      text_indicator: indicator,
      device_type_indicator: "ALL",
      search_location: "WEB_LOCATION",
      offset,
      limit,
      ...(overrides.region_ids ? {region_ids: overrides.region_ids} : {}),
    },
    count: rows.length,
    returned_count: rows.length,
    offset,
    limit,
    next_offset: null,
    incomplete: false,
    completeness: {api_count: rows.length, returned_count: rows.length, next_offset: null, incomplete: false},
    text_indicator_to_statistics: rows,
    ...overrides,
  };
}

function diagnosticsResult() {
  return {
    host_id: ALPHA_HOST,
    fetched_at: "2026-11-30T10:04:00Z",
    parameters: {},
    data: fixtureJson("webmaster", "diagnostics.json"),
  };
}

test("schema bootstrap enables foreign keys, WAL and a versioned migration", () => {
  withTempDb((db, path) => {
    const info = databaseInfo(db);
    assert.equal(info.schemaVersion, 2);
    assert.equal(info.foreignKeys, true);
    assert.equal(info.journalMode, "wal");
    assert.match(path, /test\.sqlite$/);
    assert.deepEqual(storageSummary(db), {
      sites: 0,
      runs: 0,
      source_calls: 0,
      demand_observations: 0,
      serp_results: 0,
      webmaster_daily: 0,
      site_health: 0,
      changes: 0,
      decisions: 0,
    });
  });
});

test("migration 2 upgrades a v1 database and preserves journal rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-migrate-"));
  const path = join(dir, "v1.sqlite");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(MIGRATIONS[0].sql);
    raw.exec("PRAGMA user_version = 1");
    raw.prepare("INSERT INTO sites (site_id, canonical_origin, created_at) VALUES (?, ?, ?)").run(
      "v1-site",
      "https://v1.example",
      "2026-11-30T00:00:00Z",
    );
    raw.prepare(
      `INSERT INTO decisions
       (decision_id, site_id, run_id, subject, evidence_refs_json, action, reason, status, created_at)
       VALUES ('v1-decision', 'v1-site', NULL, 'subject', '[]', 'action', 'reason', 'PROPOSED', '2026-11-30T00:00:00Z')`,
    ).run();
    raw.close();

    const db = openDatabase({path});
    assert.equal(databaseInfo(db).schemaVersion, 2);
    const decisionColumns = db.prepare("PRAGMA table_info(decisions)").all().map(row => row.name);
    const changeColumns = db.prepare("PRAGMA table_info(changes)").all().map(row => row.name);
    assert.ok(decisionColumns.includes("status_history"));
    assert.ok(changeColumns.includes("status_history"));
    assert.equal(db.prepare("SELECT status_history FROM decisions WHERE decision_id = 'v1-decision'").get().status_history, "[]");
    db.close();
  } finally {
    removeDir(dir);
  }
});

test("an unknown future schema is refused, and transactions roll back", () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-schema-"));
  const path = join(dir, "future.sqlite");
  const db = openDatabase({path});
  assert.throws(
    () =>
      withTransaction(db, () => {
        db.prepare("INSERT INTO sites (site_id, canonical_origin, created_at) VALUES (?, ?, ?)").run(
          "rollback-site",
          "https://rollback.example",
          "2026-11-30T00:00:00Z",
        );
        throw new Error("forced rollback");
      }),
    /forced rollback/,
  );
  assert.equal(getSite(db, "rollback-site"), null);
  db.exec("PRAGMA user_version = 99");
  db.close();
  try {
    assert.throws(() => openDatabase({path}), /newer than this code supports/);
  } finally {
    removeDir(dir);
  }
});

test("two sites stay isolated through runs, calls, queries and foreign keys", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-alpha");
    setup(db, "beta", "https://beta.example", "run-beta");
    assert.throws(
      () => registerSite(db, {siteId: "alpha-copy", origin: "https://alpha.example"}),
      /already registered/,
    );
    assert.throws(
      () => startRun(db, {siteId: "alpha", runId: "run-beta"}),
      error => error instanceof IsolationError,
    );

    importByKind(db, "wordstat_top", topInput({siteId: "alpha", runId: "run-alpha", callId: "alpha-call"}));
    assert.throws(
      () => importByKind(db, "wordstat_top", topInput({siteId: "beta", runId: "run-alpha", callId: "beta-call"})),
      error => error instanceof IsolationError,
    );
    assert.throws(
      () => importByKind(db, "wordstat_top", topInput({siteId: "beta", runId: "run-beta", callId: "alpha-call"})),
      error => error instanceof IsolationError,
    );

    const betaLatest = latestDemand(db, {siteId: "beta", keyword: "sample query"});
    assert.equal(betaLatest.observations, 0);
    assert.equal(latestDemand(db, {siteId: "alpha", keyword: "sample query"}).observations, 5);

    const call = getCall(db, {siteId: "alpha", callId: "alpha-call"});
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO demand_observations
             (row_key, site_id, call_id, keyword_id, metric, match_type, region_scope, device_scope)
             VALUES ('x', 'beta', 'alpha-call', ?, 'TOTAL_COUNT', 'BROAD', '["ALL"]', '["ALL"]')`,
          )
          .run(call.keyword_id),
      /FOREIGN KEY/,
    );
  });
});

test("re-import is idempotent, a changed call_id is a conflict, and a new call is a revision", () => {
  withTempDb(db => {
    setup(db);
    const first = importByKind(db, "wordstat_top", topInput());
    assert.equal(first.imported, true);
    assert.equal(first.status, "SUCCESS");
    const before = storageSummary(db);

    const duplicate = importByKind(db, "wordstat_top", topInput());
    assert.equal(duplicate.imported, false);
    assert.equal(duplicate.duplicate, true);
    assert.deepEqual(storageSummary(db), before);

    const changed = topResult();
    changed.results[0].count = 1100;
    assert.throws(
      () => importByKind(db, "wordstat_top", topInput({result: changed})),
      error => error instanceof ImportConflictError,
    );
    assert.deepEqual(storageSummary(db), before);

    const revision = topResult();
    revision.results[0].count = 1100;
    const second = importByKind(db, "wordstat_top", topInput({callId: "call-top-2", result: revision}));
    assert.equal(second.imported, true);
    assert.equal(storageSummary(db).source_calls, 2);

    const latest = latestDemand(db, {siteId: "alpha", keyword: "sample query"});
    const total = latest.latest.find(row => row.metric === "TOTAL_COUNT");
    assert.equal(total.value_num, 1000);
    assert.equal(total.call_id, "call-top-2");
  });
});

test("null, real zero, empty selection and source error are stored distinctly", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    const withUnknown = topResult({
      totalCount: null,
      results: [{phrase: "sample query", count: null}, {phrase: "sample query zero", count: 0}],
      associations: [],
    });
    importByKind(db, "wordstat_top", topInput({result: withUnknown}));
    const latest = latestDemand(db, {siteId: "alpha", keyword: "sample query"});
    const unknown = latest.latest.find(row => row.subject === "sample query" && row.match_type === "RETURNED");
    const zero = latest.latest.find(row => row.subject === "sample query zero");
    assert.equal(unknown.value_num, null);
    assert.equal(unknown.value_text, null);
    assert.equal(zero.value_num, 0);
    assert.equal(getCall(db, {siteId: "alpha", callId: "call-top-1"}).count, null);

    const empty = topResult({totalCount: 0, results: [], associations: []});
    importByKind(db, "wordstat_top", topInput({callId: "call-empty", result: empty}));
    assert.equal(getCall(db, {siteId: "alpha", callId: "call-empty"}).status, "EMPTY");

    importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "call-analytics-empty",
      result: analyticsResult([], {count: 0, returned_count: 0}),
    });
    const emptyAnalytics = getCall(db, {siteId: "alpha", callId: "call-analytics-empty"});
    assert.equal(emptyAnalytics.status, "EMPTY");
    assert.equal(emptyAnalytics.count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM webmaster_daily").get().n, 0);

    importByKind(db, "webmaster_error", {
      siteId: "alpha",
      runId: "run-1",
      callId: "call-host-not-loaded",
      method: "summary",
      httpStatus: 404,
      errorCode: "HOST_NOT_LOADED",
      hostId: ALPHA_HOST,
    });
    const errorCall = getCall(db, {siteId: "alpha", callId: "call-host-not-loaded"});
    assert.equal(errorCall.status, "ERROR");
    assert.equal(errorCall.error_code, "HOST_NOT_LOADED");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM webmaster_daily").get().n, 0);
    assert.equal(baselineStatus(db, {siteId: "alpha"}).status, "BASELINE_PENDING");
  });
});

test("Wordstat freshness, cutoff, truncation and exact large integers survive", () => {
  withTempDb(db => {
    setup(db);
    const result = topResult({
      totalCount: "9007199254740993",
      results: [1, 2, 3].map(index => ({phrase: `p${index}`, count: index})),
      associations: [],
      truncation: {
        results: {returned_count: 3, total_count: 4, truncated: true},
        associations: {returned_count: 0, total_count: 0, truncated: false},
      },
    });
    importByKind(db, "wordstat_top", topInput({result}));
    const call = getCall(db, {siteId: "alpha", callId: "call-top-1"});
    assert.equal(call.status, "PARTIAL");
    assert.equal(call.data_cutoff_date, "2026-10-07");
    assert.equal(call.data_freshness, "LIMITED_AFTER_CUTOFF");

    const latest = latestDemand(db, {siteId: "alpha", keyword: "sample query"});
    const total = latest.latest.find(row => row.metric === "TOTAL_COUNT");
    assert.equal(total.value_num, null);
    assert.equal(total.value_text, "9007199254740993");

    importByKind(db, "wordstat_top", topInput({callId: "call-top-2", result}));
    const comparison = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "call-top-1",
      currentCallId: "call-top-2",
    });
    assert.equal(comparison.comparable, true);
    assert.equal(comparison.partial, true);
    assert.equal(comparison.freshness.stale, true);
  });
});

test("dynamics and regional distribution keep native dates, region order and shares", () => {
  withTempDb(db => {
    setup(db);
    const dynamics = {...normalizeDynamics(fixtureJson("wordstat", "dynamics.json")), data_freshness: FRESHNESS};
    importByKind(db, "wordstat_dynamics", topInput({
      callId: "call-dynamics",
      request: {
        keyword: "sample query",
        regions: ["213"],
        devices: ["DEVICE_ALL"],
        period: "PERIOD_MONTHLY",
        from_date: "2025-11-01",
        to_date: "2025-12-31",
      },
      result: dynamics,
    }));
    const dynamoRows = db
      .prepare("SELECT metric, stat_date, value_num FROM demand_observations WHERE call_id = 'call-dynamics' ORDER BY row_key")
      .all();
    assert.deepEqual(
      dynamoRows.filter(row => row.metric === "DYNAMICS_COUNT").map(row => row.stat_date),
      ["2025-11-01", "2025-12-01"],
    );
    assert.equal(dynamoRows.find(row => row.metric === "DYNAMICS_SHARE").value_num, 0.0004);

    const regions = {...normalizeRegions(fixtureJson("wordstat", "regions.json")), data_freshness: FRESHNESS};
    importByKind(db, "wordstat_regions", topInput({
      callId: "call-regions",
      request: {keyword: "sample query", region_type: "REGION_REGIONS", devices: ["DEVICE_ALL"]},
      result: regions,
    }));
    const regionRows = db
      .prepare("SELECT region_id, metric, value_num FROM demand_observations WHERE call_id = 'call-regions' AND metric = 'REGION_COUNT' ORDER BY row_key")
      .all();
    assert.deepEqual(regionRows.map(row => row.region_id), ["1", "90002", "90004"]);
    assert.equal(regionRows[0].value_num, 1000);
  });
});

test("search keeps response order, stores Avito as an observation and never parses found", () => {
  withTempDb(db => {
    setup(db);
    const normalized = normalizeSearchResults(fixtureJson("search", "sync-response.json"));
    normalized.results.push({
      url: "https://marketplace.example/sample-offer?utm_source=test",
      title: "Sample Avito offer",
      snippet: "Sample",
      domain: "marketplace.example",
    });
    importByKind(db, "search_sync", topInput({
      callId: "call-search",
      request: searchRequest(),
      result: normalized,
    }));
    const serp = db
      .prepare("SELECT position, url, domain FROM serp_results WHERE call_id = 'call-search' ORDER BY position")
      .all();
    assert.equal(serp.length, 3);
    assert.deepEqual(serp.map(row => row.position), [1, 2, 3]);
    assert.equal(serp[2].domain, "marketplace.example");
    assert.match(serp[2].url, /utm_source=test/);
    const call = getCall(db, {siteId: "alpha", callId: "call-search"});
    assert.equal(call.found_text, "found 1,000 documents");
    assert.equal(call.count, null);
    assert.equal(call.returned_count, 3);
    assert.equal(call.params.parameters_source, "request");
  });
});

test("search distinguishes confirmed empty from unconfirmed zero results", () => {
  withTempDb(db => {
    setup(db);
    const empty = parseSearchXml(fixture("search", "empty-error15.xml"));
    assert.equal(empty.confirmedEmpty, true);
    importByKind(db, "search_sync", topInput({callId: "search-empty", request: searchRequest(), result: empty}));
    const emptyCall = getCall(db, {siteId: "alpha", callId: "search-empty"});
    assert.equal(emptyCall.status, "EMPTY");
    assert.equal(emptyCall.empty_confirmed, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM serp_results WHERE call_id = 'search-empty'").get().n, 0);

    importByKind(db, "search_sync", topInput({
      callId: "search-zero-unconfirmed",
      request: searchRequest(),
      result: {found: "found 0 documents", results: [], confirmedEmpty: false},
    }));
    const unconfirmed = getCall(db, {siteId: "alpha", callId: "search-zero-unconfirmed"});
    assert.equal(unconfirmed.status, "SUCCESS");
    assert.equal(unconfirmed.empty_confirmed, false);
    assert.match(unconfirmed.completeness, /zero_results_unconfirmed/);
  });
});

test("deferred Search and 429 are stored as blocked without automatic retry", () => {
  withTempDb(db => {
    setup(db);
    importByKind(db, "search_deferred", topInput({
      callId: "deferred-1",
      request: {keyword: "sample query", study_id: "study-1"},
      result: {status: "SUBMITTED", request_id: "operation-123", ready_after: "2026-11-30T10:10:00Z", query: "sample query"},
    }));
    const submitted = getCall(db, {siteId: "alpha", callId: "deferred-1"});
    assert.equal(submitted.status, "SUBMITTED");
    assert.equal(submitted.params.request_id, "operation-123");
    assert.equal(submitted.params.auto_retry, undefined);

    importByKind(db, "search_deferred", topInput({
      callId: "deferred-blocked",
      request: {keyword: "sample query", study_id: "study-1"},
      result: {status: "NOT_SUBMITTED", query: "sample query"},
    }));
    assert.equal(getCall(db, {siteId: "alpha", callId: "deferred-blocked"}).status, "BLOCKED");

    importByKind(db, "search_deferred", topInput({
      callId: "deferred-pending",
      request: {keyword: "sample query", study_id: "study-1"},
      result: {status: "PENDING", request_id: "operation-456", query: "sample query"},
    }));
    const pending = getCall(db, {siteId: "alpha", callId: "deferred-pending"});
    assert.equal(pending.status, "SUBMITTED");
    assert.match(pending.completeness, /"phase":"PENDING"/);

    importByKind(db, "search_error", {
      siteId: "alpha",
      runId: "run-1",
      callId: "search-429",
      keyword: "sample query",
      httpStatus: 429,
      errorCode: "RATE_LIMIT",
    });
    const blocked = getCall(db, {siteId: "alpha", callId: "search-429"});
    assert.equal(blocked.status, "BLOCKED");
    assert.equal(blocked.error_code, "RATE_LIMIT");
  });
});

test("Webmaster analytics keeps QUERY and URL separate and preserves null vs zero", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    const queryRows = [
      analyticsRow("sample query", "IMPRESSIONS", "2026-11-20", "QUERY"),
      {
        text_indicator: {type: "QUERY", value: "sample query"},
        statistics: [
          {date: "2026-11-20", field: "CLICKS", value: 0},
          {date: "2026-11-20", field: "POSITION", value: null},
        ],
      },
    ];
    importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "webmaster-query",
      result: analyticsResult(queryRows),
    });
    const rows = db
      .prepare("SELECT indicator, metric_field, value_num FROM webmaster_daily WHERE call_id = 'webmaster-query' ORDER BY row_key")
      .all();
    assert.equal(rows.length, 3);
    assert.ok(rows.every(row => row.indicator === "QUERY"));
    assert.equal(rows.find(row => row.metric_field === "CLICKS").value_num, 0);
    assert.equal(rows.find(row => row.metric_field === "POSITION").value_num, null);

    assert.throws(
      () =>
        importByKind(db, "webmaster_analytics", {
          siteId: "alpha",
          runId: "run-1",
          callId: "webmaster-mixed",
          result: analyticsResult([analyticsRow("url-row", "CLICKS", "2026-11-20", "URL")], {indicator: "QUERY"}),
        }),
      /mixes QUERY and URL/,
    );

    importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "webmaster-url",
      result: analyticsResult([analyticsRow("https://alpha.example/page", "CLICKS", "2026-11-20", "URL")], {indicator: "URL"}),
    });
    assert.deepEqual(
      db.prepare("SELECT DISTINCT indicator FROM webmaster_daily ORDER BY indicator").all().map(row => row.indicator),
      ["QUERY", "URL"],
    );
  });
});

test("Webmaster diagnostics preserves ABSENT and NOT_APPLICABLE and does not prove a KPI baseline", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    importByKind(db, "webmaster_diagnostics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "diagnostics-1",
      result: diagnosticsResult(),
    });
    const states = db.prepare("SELECT DISTINCT status FROM site_health ORDER BY status").all().map(row => row.status);
    assert.deepEqual(states, ["ABSENT", "NOT_APPLICABLE"]);
    const baseline = baselineStatus(db, {siteId: "alpha"});
    assert.equal(baseline.status, "BASELINE_PENDING");
    assert.equal(baseline.reason, "DIAGNOSTICS_ONLY");
    assert.equal(baseline.diagnostics.available, true);
    assert.equal(baseline.diagnostics.health_rows, 3);
    assert.equal(baseline.numeric_baseline.available, false);
  });
});

test("incomplete analytics pagination is stored and flagged as partial", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    const first = importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "analytics-page-0",
      result: analyticsResult([analyticsRow("q1")], {
        count: 10,
        returned_count: 1,
        next_offset: 1,
        incomplete: true,
      }),
    });
    assert.equal(first.status, "PARTIAL");
    const second = importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "analytics-page-0-repeat",
      result: analyticsResult([analyticsRow("q1"), analyticsRow("q2")], {
        count: 2,
        returned_count: 2,
        next_offset: null,
        incomplete: false,
      }),
    });
    assert.equal(second.status, "SUCCESS");
    const comparison = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "analytics-page-0",
      currentCallId: "analytics-page-0-repeat",
    });
    assert.equal(comparison.comparable, true);
    assert.equal(comparison.partial, true);

    importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "analytics-page-1",
      result: analyticsResult([analyticsRow("q2")], {
        count: 10,
        returned_count: 1,
        offset: 1,
        next_offset: null,
        incomplete: false,
      }),
    });
    const differentPage = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "analytics-page-0",
      currentCallId: "analytics-page-1",
    });
    assert.equal(differentPage.status, "NOT_COMPARABLE");
    assert.ok(differentPage.reasons.includes("DIFFERENT_SCOPE"));
  });
});

test("comparison accepts only matching scope and never fills missing values with zero", () => {
  withTempDb(db => {
    setup(db);
    const baseline = topResult({
      totalCount: 1000,
      results: [
        {phrase: "sample query", count: 1000},
        {phrase: "removed later", count: null},
      ],
      associations: [],
    });
    const current = topResult({
      totalCount: 1100,
      results: [{phrase: "sample query", count: 1100}],
      associations: [],
    });
    importByKind(db, "wordstat_top", topInput({callId: "baseline", result: baseline}));
    importByKind(db, "wordstat_top", topInput({callId: "current", result: current}));

    const comparison = compareCalls(db, {siteId: "alpha", baselineCallId: "baseline", currentCallId: "current"});
    assert.equal(comparison.status, "COMPARABLE");
    assert.equal(comparison.summary.changed, 2);
    const removed = comparison.units.find(unit => unit.subject === "removed later");
    assert.equal(removed.current, null);
    assert.equal(removed.missing_in_current, true);
    assert.equal(removed.delta, null);

    importByKind(db, "wordstat_top", topInput({
      callId: "other-region",
      request: {keyword: "sample query", regions: ["2"], devices: ["DEVICE_ALL"]},
      result: baseline,
    }));
    importByKind(db, "wordstat_top", topInput({
      callId: "other-keyword",
      request: {keyword: "another query", regions: ["213"], devices: ["DEVICE_ALL"]},
      result: baseline,
    }));
    const differentRegion = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "baseline",
      currentCallId: "other-region",
    });
    assert.equal(differentRegion.status, "NOT_COMPARABLE");
    assert.ok(differentRegion.reasons.includes("DIFFERENT_SCOPE"));

    const differentKeyword = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "baseline",
      currentCallId: "other-keyword",
    });
    assert.equal(differentKeyword.comparable, false);
    assert.ok(differentKeyword.reasons.includes("DIFFERENT_KEYWORD"));
  });
});

test("comparison reports baseline pending instead of comparing an error with a metric", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    importByKind(db, "wordstat_top", topInput({callId: "metric-call"}));
    importByKind(db, "webmaster_error", {
      siteId: "alpha",
      runId: "run-1",
      callId: "host-error",
      method: "summary",
      httpStatus: 404,
      errorCode: "HOST_NOT_LOADED",
      hostId: ALPHA_HOST,
    });
    const incompatible = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "host-error",
      currentCallId: "metric-call",
    });
    assert.equal(incompatible.comparable, false);
    assert.equal(incompatible.status, "BASELINE_PENDING");
    assert.deepEqual(incompatible.units, []);
    assert.deepEqual(incompatible.summary, {not_computed: true});

    importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "analytics-after-error",
      result: analyticsResult([analyticsRow("sample query")]),
    });
    const comparison = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "host-error",
      currentCallId: "analytics-after-error",
    });
    assert.equal(comparison.status, "BASELINE_PENDING");
    assert.equal(comparison.comparable, false);
  });
});

test("empty analytics snapshots compare as confirmed empty, not as zero metrics", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    for (const callId of ["empty-1", "empty-2"]) {
      importByKind(db, "webmaster_analytics", {
        siteId: "alpha",
        runId: "run-1",
        callId,
        result: analyticsResult([], {count: 0, returned_count: 0}),
      });
    }
    const comparison = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "empty-1",
      currentCallId: "empty-2",
    });
    assert.equal(comparison.comparable, true);
    assert.equal(comparison.empty, true);
    assert.equal(comparison.units.length, 0);
    assert.equal(comparison.summary.compared, 0);
    const baseline = baselineStatus(db, {siteId: "alpha"});
    assert.equal(baseline.status, "BASELINE_PENDING");
    assert.equal(baseline.reason, "CONFIRMED_EMPTY_SELECTION");
    assert.equal(baseline.empty_selection.confirmed, true);
    assert.equal(baseline.numeric_baseline.available, false);
  });
});

test("restart persistence keeps sites, calls and observations", () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-restart-"));
  const path = join(dir, "restart.sqlite");
  try {
    const first = openDatabase({path});
    setup(first);
    importByKind(first, "wordstat_top", topInput());
    first.close();

    const second = openDatabase({path});
    assert.equal(getSite(second, "alpha").label, "Site alpha");
    assert.equal(getCall(second, {siteId: "alpha", callId: "call-top-1"}).status, "SUCCESS");
    assert.equal(latestDemand(second, {siteId: "alpha", keyword: "sample query"}).observations, 5);
    second.close();
  } finally {
    removeDir(dir);
  }
});

test("URLs and evidence references are stripped of credentials and secrets at the database boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-secrets-"));
  const path = join(dir, "secrets.sqlite");
  const secret = "super-secret-token-value";
  let db = null;
  try {
    db = openDatabase({path});
    setup(db);
    importByKind(db, "search_sync", topInput({
      callId: "secret-search",
      request: searchRequest(),
      evidenceRef: `seo-research-runs/alpha/evidence/search.json?token=${secret}`,
      result: {
        found: "found 1 documents",
        confirmedEmpty: false,
        results: [
          {
            url: `https://user:password@alpha.example/page?utm_source=test&token=${secret}`,
            title: "Sample",
            domain: "alpha.example",
          },
        ],
      },
    }));
    const serp = db.prepare("SELECT url FROM serp_results WHERE call_id = 'secret-search'").get();
    assert.equal(serp.url.includes(secret), false);
    assert.equal(serp.url.includes("password"), false);
    assert.match(serp.url, /utm_source=test/);
    assert.equal(
      getCall(db, {siteId: "alpha", callId: "secret-search"}).evidence_ref.includes(secret),
      false,
    );

    recordDecision(db, {
      siteId: "alpha",
      decisionId: "decision-1",
      subject: "Sample decision",
      action: "Keep observing",
      evidenceRefs: [`https://alpha.example/report?access_token=${secret}`],
    });
    assert.equal(JSON.stringify(listDecisions(db, {siteId: "alpha"})).includes(secret), false);

    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    db = null;
    const bytes = readFileSync(path).toString("utf8");
    assert.equal(bytes.includes(secret), false);
    assert.equal(bytes.includes("super-secret"), false);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
    removeDir(dir);
  }
});

test("decision and change journals keep explicit status history and reject content conflicts", () => {
  withTempDb(db => {
    setup(db);
    const decisionBase = {
      siteId: "alpha",
      decisionId: "decision-1",
      runId: "run-1",
      subject: "sample query",
      action: "Optimize existing page",
      reason: "Measured demand and SERP mismatch",
      evidenceRefs: ["seo-research-runs/alpha/evidence/wordstat.json"],
    };
    const createdDecision = recordDecision(db, {...decisionBase, status: "PROPOSED"});
    assert.equal(createdDecision.created, true);
    assert.equal(createdDecision.status_history.length, 1);

    const noopDecision = recordDecision(db, {...decisionBase, status: "PROPOSED"});
    assert.equal(noopDecision.created, false);
    assert.equal(noopDecision.updated, false);
    assert.equal(noopDecision.status_history.length, 1);

    assert.throws(
      () => recordDecision(db, {...decisionBase, subject: "different subject", status: "PROPOSED"}),
      error => error instanceof StorageError && error.code === "JOURNAL_CONFLICT",
    );
    assert.throws(
      () => recordDecision(db, {...decisionBase, status: "IMPLEMENTED"}),
      /transition PROPOSED -> IMPLEMENTED is not allowed/,
    );

    const approved = recordDecision(db, {...decisionBase, status: "APPROVED", reason: "Approved by owner"});
    assert.equal(approved.updated, true);
    assert.equal(approved.transition, true);
    assert.deepEqual(approved.status_history.map(item => item.status), ["PROPOSED", "APPROVED"]);

    const implemented = recordDecision(db, {...decisionBase, status: "IMPLEMENTED", reason: "Published"});
    assert.equal(implemented.transition, true);
    assert.deepEqual(implemented.status_history.map(item => item.status), ["PROPOSED", "APPROVED", "IMPLEMENTED"]);

    const changeBase = {
      siteId: "alpha",
      changeId: "change-1",
      urls: ["https://alpha.example/page?utm_source=test"],
      summary: "Planned title update",
      hypothesis: "Better title may improve CTR",
      targetKpi: "CTR",
      plannedAt: "2026-12-01T00:00:00Z",
    };
    const createdChange = recordChange(db, {...changeBase, status: "PLANNED"});
    assert.equal(createdChange.created, true);
    assert.equal(createdChange.status_history.length, 1);

    const noopChange = recordChange(db, {...changeBase, status: "PLANNED"});
    assert.equal(noopChange.updated, false);
    assert.throws(
      () => recordChange(db, {...changeBase, summary: "Different summary", status: "PLANNED"}),
      error => error instanceof StorageError && error.code === "JOURNAL_CONFLICT",
    );
    assert.throws(
      () => recordChange(db, {...changeBase, status: "REVERTED"}),
      /transition PLANNED -> REVERTED is not allowed/,
    );

    const published = recordChange(db, {
      ...changeBase,
      status: "PUBLISHED",
      publishedAt: "2026-12-02T00:00:00Z",
      commitRef: "commit-1",
      prRef: "PR-1",
    });
    assert.equal(published.updated, true);
    assert.equal(published.transition, true);
    assert.deepEqual(published.status_history.map(item => item.status), ["PLANNED", "PUBLISHED"]);

    const reverted = recordChange(db, {
      ...changeBase,
      status: "REVERTED",
      revertedAt: "2026-12-03T00:00:00Z",
    });
    assert.equal(reverted.transition, true);
    assert.deepEqual(reverted.status_history.map(item => item.status), ["PLANNED", "PUBLISHED", "REVERTED"]);

    const changes = listChanges(db, {siteId: "alpha"});
    assert.equal(changes.length, 1);
    assert.equal(changes[0].status, "REVERTED");
    assert.equal(changes[0].published_at, "2026-12-02T00:00:00.000Z");
    assert.equal(changes[0].reverted_at, "2026-12-03T00:00:00.000Z");
    assert.equal(changes[0].status_history.length, 3);

    assert.throws(
      () => recordChange(db, {
        siteId: "beta",
        changeId: "change-1",
        summary: "Cross-site duplicate",
      }),
      error => error instanceof ValidationError || error instanceof IsolationError,
    );
  });
});

test("the CLI performs an offline import, baseline and comparison on a temporary database", () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-cli-"));
  const dbPath = join(dir, "cli.sqlite");
  const requestPath = join(dir, "request.json");
  const resultPath = join(dir, "result.json");
  const result = topResult();
  writeFileSync(requestPath, JSON.stringify({keyword: "sample query", regions: ["213"], devices: ["DEVICE_ALL"]}));
  writeFileSync(resultPath, JSON.stringify(result));
  const cli = (...args) =>
    spawnSync(process.execPath, ["storage/cli.mjs", ...args, "--db", dbPath], {
      cwd: WORKSPACE,
      encoding: "utf8",
      env: {...process.env, NODE_NO_WARNINGS: "1"},
    });
  try {
    const init = cli("init");
    assert.equal(init.status, 0, init.stderr);
    assert.equal(JSON.parse(init.stdout).schemaVersion, 2);

    assert.equal(cli("site-add", "--site-id", "alpha", "--origin", "https://alpha.example").status, 0);
    assert.equal(cli("run-start", "--site-id", "alpha", "--run-id", "run-1").status, 0);
    const imported = cli(
      "import",
      "--site-id", "alpha",
      "--run-id", "run-1",
      "--call-id", "cli-call-1",
      "--kind", "wordstat_top",
      "--request", requestPath,
      "--file", resultPath,
      "--collected-at", "2026-11-30T10:00:00Z",
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(JSON.parse(imported.stdout).status, "SUCCESS");

    const latest = cli("latest", "--site-id", "alpha", "--keyword", "sample query");
    assert.equal(latest.status, 0, latest.stderr);
    assert.equal(JSON.parse(latest.stdout).latest.length, 5);

    const baseline = cli("baseline", "--site-id", "alpha");
    assert.equal(baseline.status, 0, baseline.stderr);
    assert.equal(JSON.parse(baseline.stdout).status, "BASELINE_PENDING");
  } finally {
    removeDir(dir);
  }
});

test("the full offline fixture cycle runs on two sites with baseline pending and comparable revisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-cycle-"));
  const dbPath = join(dir, "cycle.sqlite");
  try {
    const report = await runOfflineCycle({dbPath});
    assert.equal(report.live, false);
    assert.equal(report.mock, true);
    assert.equal(report.synthetic_analytics, true);
    assert.equal(report.schema.foreignKeys, true);
    assert.equal(report.schema.schemaVersion, 2);
    assert.equal(report.rows.sites, 2);
    assert.equal(report.rows.source_calls, 11);
    assert.equal(report.baseline.alpha.status, "BASELINE_READY");
    assert.equal(report.baseline.alpha.reason, "NUMERIC_BASELINE_PRESENT");
    assert.equal(report.baseline.alpha.numeric_baseline.rows, 3);
    assert.equal(report.baseline.alpha.empty_selection.confirmed, true);
    assert.equal(report.baseline.beta.status, "BASELINE_PENDING");
    assert.equal(report.baseline.beta.reason, "HOST_NOT_LOADED");
    assert.equal(report.comparison.status, "COMPARABLE");
    assert.equal(report.comparison.summary.changed, 1);
    assert.equal(report.comparison.stale, true);
    assert.equal(report.incompatible.status, "NOT_COMPARABLE");
    assert.deepEqual(report.incompatible.reasons, ["DIFFERENT_SCOPE"]);
    assert.equal(report.latest.site_id, "alpha-demo");
    assert.equal(report.rows.demand_observations, 33);
    assert.equal(report.rows.webmaster_daily, 3);
    assert.equal(report.rows.site_health, 3);
  } finally {
    removeDir(dir);
  }
});

test("Webmaster summary state with no metrics is baseline pending, not zero", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    importByKind(db, "webmaster_error", {
      siteId: "alpha",
      runId: "run-1",
      callId: "forbidden",
      method: "analytics",
      httpStatus: 403,
      errorCode: "ACCESS_FORBIDDEN",
      hostId: ALPHA_HOST,
    });
    const baseline = baselineStatus(db, {siteId: "alpha"});
    assert.equal(baseline.status, "BASELINE_PENDING");
    assert.equal(baseline.daily_rows, 0);
    assert.equal(baseline.health_rows, 0);
    assert.equal(baseline.numeric_baseline.available, false);
  });
});

test("latestDemand keeps each region/device scope and applies limit after dedup", () => {
  withTempDb(db => {
    setup(db);
    const combos = [
      {regions: ["90002"], devices: ["DEVICE_ALL"], total: 100, count: 10},
      {regions: ["90002"], devices: ["DEVICE_DESKTOP"], total: 80, count: 8},
      {regions: ["90004"], devices: ["DEVICE_ALL"], total: 60, count: 6},
      {regions: ["90004"], devices: ["DEVICE_DESKTOP"], total: 40, count: 4},
    ];
    combos.forEach((combo, index) => {
      importByKind(db, "wordstat_top", topInput({
        callId: `scope-${index}`,
        collectedAt: `2026-11-30T10:0${index}:00Z`,
        request: {keyword: "sample query", regions: combo.regions, devices: combo.devices},
        result: {
          phrase: "sample query",
          totalCount: combo.total,
          results: [{phrase: "sample query", count: combo.count}],
          associations: [],
          data_freshness: FRESHNESS,
        },
      }));
    });

    const latest = latestDemand(db, {siteId: "alpha", keyword: "sample query"});
    const totals = latest.latest.filter(row => row.metric === "TOTAL_COUNT");
    assert.equal(totals.length, 4);
    const value = (region, device) =>
      totals.find(row => row.region_scope[0] === region && row.device_scope[0] === device).value_num;
    assert.equal(value("90002", "DEVICE_ALL"), 100);
    assert.equal(value("90002", "DEVICE_DESKTOP"), 80);
    assert.equal(value("90004", "DEVICE_ALL"), 60);
    assert.equal(value("90004", "DEVICE_DESKTOP"), 40);

    importByKind(db, "wordstat_top", topInput({
      callId: "scope-revision",
      collectedAt: "2026-11-30T10:10:00Z",
      request: {keyword: "sample query", regions: ["90002"], devices: ["DEVICE_ALL"]},
      result: {
        phrase: "sample query",
        totalCount: 110,
        results: [{phrase: "sample query", count: 11}],
        associations: [],
        data_freshness: FRESHNESS,
      },
    }));
    const afterRevision = latestDemand(db, {siteId: "alpha", keyword: "sample query"});
    const revisedTotals = afterRevision.latest.filter(row => row.metric === "TOTAL_COUNT");
    assert.equal(revisedTotals.length, 4);
    assert.equal(
      revisedTotals.find(row => row.region_scope[0] === "90002" && row.device_scope[0] === "DEVICE_ALL").value_num,
      110,
    );
    assert.equal(
      revisedTotals.find(row => row.region_scope[0] === "90004" && row.device_scope[0] === "DEVICE_DESKTOP").value_num,
      40,
    );

    const limited = latestDemand(db, {siteId: "alpha", keyword: "sample query", limit: 1});
    assert.equal(limited.latest.length, 1);
    assert.equal(limited.truncated_output, true);
    assert.equal(limited.latest_count, afterRevision.latest_count);
  });
});

test("Webmaster import rejects a mismatched or missing host identity without writing", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    setup(db, "beta", "https://beta.example", "run-beta", BETA_HOST);

    assert.throws(
      () => registerSite(db, {siteId: "bad-origin", origin: "https://b.example", webmasterHostId: ALPHA_HOST}),
      /does not match the canonical origin/,
    );
    assert.throws(
      () => registerSite(db, {siteId: "alpha-two", origin: "https://alpha.example", webmasterHostId: ALPHA_HOST}),
      /already registered/,
    );
    setup(db, "rebind", "https://rebind.example", "run-rebind");
    assert.throws(
      () => registerSite(db, {siteId: "rebind", origin: "https://rebind.example", webmasterHostId: ALPHA_HOST}),
      /does not match the canonical origin/,
    );
    assert.equal(
      registerSite(db, {
        siteId: "rebind",
        origin: "https://rebind.example",
        webmasterHostId: "https:rebind.example:443",
      }).updated,
      true,
    );
    const idnOrigin = "https://пример.example";
    const idnHost = `https:${new URL(idnOrigin).hostname}:443`;
    assert.equal(
      registerSite(db, {siteId: "idn", origin: idnOrigin, webmasterHostId: idnHost}).created,
      true,
    );

    assert.throws(
      () => importByKind(db, "webmaster_analytics", {
        siteId: "beta",
        runId: "run-beta",
        callId: "wrong-host",
        result: analyticsResult([analyticsRow("sample query")], {host_id: ALPHA_HOST}),
      }),
      error => error instanceof IsolationError,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM source_calls WHERE call_id = 'wrong-host'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM webmaster_daily WHERE call_id = 'wrong-host'").get().n, 0);

    const missingHost = analyticsResult([analyticsRow("sample query")]);
    delete missingHost.host_id;
    assert.throws(
      () => importByKind(db, "webmaster_analytics", {
        siteId: "alpha",
        runId: "run-1",
        callId: "missing-host",
        hostId: ALPHA_HOST,
        result: missingHost,
      }),
      /result\.host_id: required/,
    );
    assert.throws(
      () => importByKind(db, "webmaster_error", {
        siteId: "alpha",
        runId: "run-1",
        callId: "error-missing-host",
        method: "summary",
        httpStatus: 404,
        errorCode: "HOST_NOT_LOADED",
      }),
      /host_id: required/,
    );
    assert.throws(
      () => importByKind(db, "webmaster_error", {
        siteId: "alpha",
        runId: "run-1",
        callId: "error-wrong-host",
        method: "summary",
        httpStatus: 404,
        errorCode: "HOST_NOT_LOADED",
        hostId: BETA_HOST,
      }),
      error => error instanceof IsolationError,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM source_calls WHERE call_id IN ('missing-host', 'error-missing-host', 'error-wrong-host')").get().n,
      0,
    );

    assert.equal(importByKind(db, "webmaster_error", {
      siteId: "alpha",
      runId: "run-1",
      callId: "error-valid-host",
      method: "summary",
      httpStatus: 404,
      errorCode: "HOST_NOT_LOADED",
      hostId: ALPHA_HOST,
    }).status, "ERROR");

    setup(db, "gamma", "https://gamma.example", "run-gamma");
    assert.throws(
      () => importByKind(db, "webmaster_error", {
        siteId: "gamma",
        runId: "run-gamma",
        callId: "gamma-no-registration",
        method: "summary",
        httpStatus: 404,
        errorCode: "HOST_NOT_LOADED",
        hostId: "https:gamma.example:443",
      }),
      /no registered webmaster_host_id/,
    );
  });
});

test("baseline separates numeric KPI readiness from diagnostics, empty selections and order", () => {
  withTempDb(db => {
    const sites = {
      alpha: {origin: "https://alpha.example", host: "https:alpha.example:443"},
      beta: {origin: "https://beta.example", host: "https:beta.example:443"},
      gamma: {origin: "https://gamma.example", host: "https:gamma.example:443"},
      delta: {origin: "https://delta.example", host: "https:delta.example:443"},
      epsilon: {origin: "https://epsilon.example", host: "https:epsilon.example:443"},
    };
    for (const [siteId, config] of Object.entries(sites)) {
      setup(db, siteId, config.origin, `run-${siteId}`, config.host);
    }
    const analytics = (siteId, host, rows, overrides = {}) =>
      importByKind(db, "webmaster_analytics", {
        siteId,
        runId: `run-${siteId}`,
        callId: overrides.callId,
        collectedAt: overrides.collectedAt,
        result: analyticsResult(rows, {host_id: host, ...overrides.result}),
      });
    const empty = (siteId, host, callId, collectedAt) =>
      analytics(siteId, host, [], {callId, collectedAt, result: {count: 0, returned_count: 0}});
    const numeric = (siteId, host, callId, collectedAt) =>
      analytics(siteId, host, [analyticsRow("sample query", "IMPRESSIONS", "2026-11-20", "QUERY", 5)], {
        callId,
        collectedAt,
      });
    const error = (siteId, host, callId, collectedAt) =>
      importByKind(db, "webmaster_error", {
        siteId,
        runId: `run-${siteId}`,
        callId,
        collectedAt,
        method: "summary",
        httpStatus: 404,
        errorCode: "HOST_NOT_LOADED",
        hostId: host,
      });

    error("alpha", sites.alpha.host, "alpha-error", "2026-11-30T10:00:00Z");
    empty("alpha", sites.alpha.host, "alpha-empty", "2026-11-30T11:00:00Z");
    const alpha = baselineStatus(db, {siteId: "alpha"});
    assert.equal(alpha.status, "BASELINE_PENDING");
    assert.equal(alpha.reason, "CONFIRMED_EMPTY_SELECTION");
    assert.equal(alpha.numeric_baseline.available, false);

    empty("beta", sites.beta.host, "beta-empty", "2026-11-30T10:00:00Z");
    error("beta", sites.beta.host, "beta-error", "2026-11-30T11:00:00Z");
    const beta = baselineStatus(db, {siteId: "beta"});
    assert.equal(beta.status, "BASELINE_PENDING");
    assert.equal(beta.reason, "HOST_NOT_LOADED");
    assert.equal(beta.empty_selection.confirmed, true);

    const diagnostics = diagnosticsResult();
    diagnostics.host_id = sites.gamma.host;
    importByKind(db, "webmaster_diagnostics", {
      siteId: "gamma",
      runId: "run-gamma",
      callId: "gamma-diagnostics",
      collectedAt: "2026-11-30T10:00:00Z",
      result: diagnostics,
    });
    empty("gamma", sites.gamma.host, "gamma-empty", "2026-11-30T11:00:00Z");
    const gamma = baselineStatus(db, {siteId: "gamma"});
    assert.equal(gamma.status, "BASELINE_PENDING");
    assert.equal(gamma.reason, "CONFIRMED_EMPTY_SELECTION");
    assert.equal(gamma.diagnostics.available, true);

    numeric("delta", sites.delta.host, "delta-numeric", "2026-11-30T10:00:00Z");
    error("delta", sites.delta.host, "delta-error", "2026-11-30T11:00:00Z");
    const delta = baselineStatus(db, {siteId: "delta"});
    assert.equal(delta.status, "BASELINE_READY");
    assert.equal(delta.reason, "NUMERIC_BASELINE_PRESENT_CURRENT_UNAVAILABLE");
    assert.equal(delta.current_unavailable, true);
    assert.equal(delta.numeric_baseline.rows, 1);

    numeric("epsilon", sites.epsilon.host, "epsilon-numeric", "2026-11-30T10:00:00Z");
    empty("epsilon", sites.epsilon.host, "epsilon-empty", "2026-11-30T11:00:00Z");
    const epsilon = baselineStatus(db, {siteId: "epsilon"});
    assert.equal(epsilon.status, "BASELINE_READY");
    assert.equal(epsilon.reason, "NUMERIC_BASELINE_PRESENT");
    assert.equal(epsilon.empty_selection.confirmed, true);
    assert.equal(epsilon.numeric_baseline.rows, 1);
  });
});

test("NOT_COMPARABLE calls return no units, delta or changed aggregates", () => {
  withTempDb(db => {
    setup(db);
    importByKind(db, "wordstat_top", topInput({
      callId: "region-a",
      request: {keyword: "sample query", regions: ["213"], devices: ["DEVICE_ALL"]},
      result: {
        phrase: "sample query",
        totalCount: 100,
        results: [{phrase: "sample query", count: 100}],
        associations: [],
        data_freshness: FRESHNESS,
      },
    }));
    importByKind(db, "wordstat_top", topInput({
      callId: "region-b",
      request: {keyword: "sample query", regions: ["2"], devices: ["DEVICE_ALL"]},
      result: {
        phrase: "sample query",
        totalCount: 900,
        results: [{phrase: "sample query", count: 900}],
        associations: [],
        data_freshness: FRESHNESS,
      },
    }));
    const comparison = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "region-a",
      currentCallId: "region-b",
    });
    assert.equal(comparison.status, "NOT_COMPARABLE");
    assert.deepEqual(comparison.reasons, ["DIFFERENT_SCOPE"]);
    assert.deepEqual(comparison.units, []);
    assert.deepEqual(comparison.summary, {not_computed: true});
    assert.equal(comparison.empty, false);
    assert.match(comparison.note, /not computed/);
  });
});

test("Webmaster pagination is page-valid and snapshot-incomplete until the full set is collected", () => {
  withTempDb(db => {
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    const pageRows = (count, start = 0) =>
      Array.from({length: count}, (_, index) => analyticsRow(`query-${start + index}`));
    const importPage = (callId, rows, overrides) =>
      importByKind(db, "webmaster_analytics", {
        siteId: "alpha",
        runId: "run-1",
        callId,
        result: analyticsResult(rows, {host_id: ALPHA_HOST, ...overrides}),
      });

    assert.equal(importPage("page-0", pageRows(20), {
      count: 100,
      returned_count: 20,
      offset: 0,
      limit: 20,
      next_offset: 20,
      incomplete: false,
    }).status, "PARTIAL");
    const page0 = getCall(db, {siteId: "alpha", callId: "page-0"});
    const page0Completeness = JSON.parse(page0.completeness);
    assert.equal(page0Completeness.page_valid, true);
    assert.equal(page0Completeness.snapshot_complete, false);

    assert.equal(importPage("page-last", pageRows(20, 80), {
      count: 100,
      returned_count: 20,
      offset: 80,
      limit: 20,
      next_offset: null,
      incomplete: false,
    }).status, "PARTIAL");
    assert.equal(JSON.parse(getCall(db, {siteId: "alpha", callId: "page-last"}).completeness).snapshot_complete, false);

    assert.equal(importPage("page-single", pageRows(20), {
      count: 20,
      returned_count: 20,
      offset: 0,
      limit: 20,
      next_offset: null,
      incomplete: false,
    }).status, "SUCCESS");
    assert.equal(JSON.parse(getCall(db, {siteId: "alpha", callId: "page-single"}).completeness).snapshot_complete, true);

    const invalidPage = importPage("page-invalid", [], {
      count: 10,
      returned_count: 0,
      offset: 0,
      limit: 20,
      next_offset: null,
      incomplete: false,
    });
    assert.equal(invalidPage.status, "PARTIAL");
    assert.equal(getCall(db, {siteId: "alpha", callId: "page-invalid"}).status, "PARTIAL");
    assert.equal(getCall(db, {siteId: "alpha", callId: "page-invalid"}).empty_confirmed, false);

    const empty = importPage("page-empty", [], {
      count: 0,
      returned_count: 0,
      offset: 0,
      limit: 20,
      next_offset: null,
      incomplete: false,
    });
    assert.equal(empty.status, "EMPTY");
    assert.equal(JSON.parse(getCall(db, {siteId: "alpha", callId: "page-empty"}).completeness).confirmed_empty, true);

    const repeat = importPage("page-0-repeat", pageRows(20), {
      count: 100,
      returned_count: 20,
      offset: 0,
      limit: 20,
      next_offset: 20,
      incomplete: false,
    });
    assert.equal(repeat.status, "PARTIAL");
    const partialComparison = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "page-0",
      currentCallId: "page-0-repeat",
    });
    assert.equal(partialComparison.comparable, true);
    assert.equal(partialComparison.partial, true);

    const differentPage = compareCalls(db, {
      siteId: "alpha",
      baselineCallId: "page-0",
      currentCallId: "page-last",
    });
    assert.equal(differentPage.status, "NOT_COMPARABLE");
    assert.deepEqual(differentPage.units, []);
  });
});

test("agreed limits, labels, keywords and analytics URLs are allowlisted and redacted", () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-research-allowlist-"));
  const path = join(dir, "allowlist.sqlite");
  const sentinels = [
    "sentinel-agreed",
    "sentinel-goal",
    "sentinel-label",
    "sentinel-keyword",
    "sentinel-url",
    "sentinel-skill",
    "sentinel-ref",
  ];
  let db = null;
  try {
    db = openDatabase({path});
    setup(db, "alpha", "https://alpha.example", "run-1", ALPHA_HOST);
    assert.throws(
      () => startRun(db, {siteId: "alpha", runId: "bad-limits", agreedLimits: {api_key: "sentinel-agreed"}}),
      /unsupported field/,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE run_id = 'bad-limits'").get().n, 0);
    assert.throws(
      () => startRun(db, {siteId: "alpha", runId: "bad-goal", goal: "Bearer sentinel-goal"}),
      /credential-like/,
    );
    assert.throws(
      () => startRun(db, {siteId: "alpha", runId: "bad-skill", skill: "Bearer sentinel-skill"}),
      /credential-like/,
    );
    assert.throws(
      () => registerSite(db, {siteId: "label-site", origin: "https://label.example", label: "Api-Key sentinel-label"}),
      /credential-like/,
    );
    assert.throws(
      () => recordChange(db, {
        siteId: "alpha",
        changeId: "bad-ref",
        summary: "Safe summary",
        commitRef: "Bearer sentinel-ref",
      }),
      /credential-like/,
    );

    startRun(db, {
      siteId: "alpha",
      runId: "limits-ok",
      agreedLimits: {wordstat_max: 12, wordstat_paid_allowed: false, approved_rub: 0},
    });
    const limits = JSON.parse(db.prepare("SELECT agreed_limits FROM runs WHERE run_id = 'limits-ok'").get().agreed_limits);
    assert.deepEqual(limits, {wordstat_max: 12, wordstat_paid_allowed: false, approved_rub: 0});

    assert.throws(
      () => importByKind(db, "wordstat_top", topInput({
        callId: "bad-keyword",
        request: {keyword: "Api-Key sentinel-keyword", regions: ["213"], devices: ["DEVICE_ALL"]},
        result: topResult(),
      })),
      /credential-like/,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM source_calls WHERE call_id = 'bad-keyword'").get().n, 0);

    const urlRow = analyticsRow(
      "https://alpha.example/page?token=sentinel-url&utm_source=test",
      "CLICKS",
      "2026-11-20",
      "URL",
      1,
    );
    importByKind(db, "webmaster_analytics", {
      siteId: "alpha",
      runId: "run-1",
      callId: "url-analytics",
      result: analyticsResult([urlRow], {indicator: "URL"}),
    });
    const stored = db.prepare("SELECT text_value FROM webmaster_daily WHERE call_id = 'url-analytics'").get().text_value;
    assert.equal(stored.includes("sentinel-url"), false);
    assert.match(stored, /utm_source=test/);

    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    db = null;
    const bytes = readFileSync(path).toString("utf8");
    for (const sentinel of sentinels) {
      assert.equal(bytes.includes(sentinel), false, `database must not contain ${sentinel}`);
    }
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
    removeDir(dir);
  }
});

test("imports use actual MCP phrase/query and store Wordstat errors without metrics", () => {
  withTempDb(db => {
    setup(db);
    importByKind(db, "wordstat_top", {
      siteId: "alpha",
      runId: "run-1",
      callId: "actual-phrase",
      request: {regions: ["ALL"], devices: ["ALL"]},
      result: {
        phrase: "actual phrase",
        totalCount: 3,
        results: [{phrase: "actual phrase", count: 3}],
        associations: [],
        data_freshness: FRESHNESS,
      },
    });
    const actualKeyword = latestDemand(db, {siteId: "alpha", keyword: "actual phrase"});
    assert.equal(actualKeyword.keyword.phrase, "actual phrase");
    assert.equal(actualKeyword.latest.length > 0, true);

    assert.throws(
      () => importByKind(db, "wordstat_top", topInput({
        callId: "wrong-phrase",
        request: {keyword: "different phrase", regions: ["213"], devices: ["DEVICE_ALL"]},
        result: {
          phrase: "actual phrase",
          totalCount: 3,
          results: [],
          associations: [],
          data_freshness: FRESHNESS,
        },
      })),
      /does not match the actual MCP phrase/,
    );

    importByKind(db, "search_sync", {
      siteId: "alpha",
      runId: "run-1",
      callId: "actual-query",
      result: {
        query: "actual query",
        parameters: {
          query: {
            queryText: "actual query site:alpha.example",
            page: 0,
            searchType: "SEARCH_TYPE_RU",
            familyMode: "FAMILY_MODE_NONE",
          },
          groupSpec: {groupsOnPage: 10},
          region: "213",
          l10n: "LOCALIZATION_RU",
        },
        found: "found 1 documents",
        confirmedEmpty: false,
        results: [{url: "https://alpha.example/page", title: "Title", domain: "alpha.example"}],
      },
    });
    const searchCall = getCall(db, {siteId: "alpha", callId: "actual-query"});
    assert.equal(searchCall.params.page, 0);
    assert.equal(searchCall.params.limit, 10);
    assert.equal(searchCall.params.region, "213");
    assert.equal(searchCall.params.site, "alpha.example");
    assert.equal(searchCall.params.search_type, "SEARCH_TYPE_RU");
    assert.equal(searchCall.params.parameters_source, "mcp_parameters");

    assert.throws(
      () => importByKind(db, "search_sync", {
        siteId: "alpha",
        runId: "run-1",
        callId: "wrong-page",
        request: {keyword: "actual query", page: 1},
        result: {
          query: "actual query",
          parameters: {
            query: {queryText: "actual query", page: 0, searchType: "SEARCH_TYPE_RU"},
            groupSpec: {groupsOnPage: 10},
          },
          found: "found 1 documents",
          confirmedEmpty: false,
          results: [{url: "https://alpha.example/page", title: "Title", domain: "alpha.example"}],
        },
      }),
      /request.page/,
    );

    importByKind(db, "wordstat_error", {
      siteId: "alpha",
      runId: "run-1",
      callId: "wordstat-429",
      keyword: "actual phrase",
      method: "top_requests",
      httpStatus: 429,
      errorCode: "RATE_LIMIT",
      collectedAt: "2026-11-30T12:00:00Z",
    });
    const errorCall = getCall(db, {siteId: "alpha", callId: "wordstat-429"});
    assert.equal(errorCall.status, "BLOCKED");
    assert.equal(errorCall.error_code, "RATE_LIMIT");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM demand_observations WHERE call_id = 'wordstat-429'").get().n,
      0,
    );
  });
});

test("actual request scope is not invented and request aliases are checked", () => {
  withTempDb(db => {
    setup(db);
    const actualTop = {
      phrase: "actual phrase",
      parameters: {regions: ["90002"], devices: ["DEVICE_ALL"], num_phrases: 20},
      totalCount: 1,
      results: [{phrase: "actual phrase", count: 1}],
      associations: [],
      data_freshness: FRESHNESS,
    };
    assert.throws(
      () => importByKind(db, "wordstat_top", {
        siteId: "alpha",
        runId: "run-1",
        callId: "phrase-alias-mismatch",
        request: {phrase: "different phrase", regions: ["90002"], devices: ["DEVICE_ALL"]},
        result: actualTop,
      }),
      /does not match the actual MCP phrase/,
    );
    assert.throws(
      () => importByKind(db, "wordstat_top", {
        siteId: "alpha",
        runId: "run-1",
        callId: "region-mismatch",
        request: {keyword: "actual phrase", regions: ["213"], devices: ["DEVICE_ALL"]},
        result: actualTop,
      }),
      /request\.regions does not match actual MCP parameters/,
    );
    assert.throws(
      () => importByKind(db, "wordstat_top", {
        siteId: "alpha",
        runId: "run-1",
        callId: "device-mismatch",
        request: {keyword: "actual phrase", regions: ["90002"], devices: ["DEVICE_DESKTOP"]},
        result: actualTop,
      }),
      /request\.devices does not match actual MCP parameters/,
    );
    assert.throws(
      () => importByKind(db, "wordstat_top", {
        siteId: "alpha",
        runId: "run-1",
        callId: "unknown-scope",
        result: {
          phrase: "actual phrase",
          totalCount: 1,
          results: [],
          associations: [],
          data_freshness: FRESHNESS,
        },
      }),
      /provide explicit request\.regions/,
    );

    importByKind(db, "wordstat_top", {
      siteId: "alpha",
      runId: "run-1",
      callId: "actual-ok",
      request: {keyword: "actual phrase", regions: ["90002"], devices: ["DEVICE_ALL"]},
      result: actualTop,
    });
    const actualCall = getCall(db, {siteId: "alpha", callId: "actual-ok"});
    assert.equal(actualCall.params.parameters_source, "mcp_parameters");
    assert.deepEqual(actualCall.params.regions, ["90002"]);

    assert.throws(
      () => importByKind(db, "search_sync", {
        siteId: "alpha",
        runId: "run-1",
        callId: "search-region-invented",
        request: searchRequest({keyword: "actual query", region: "213"}),
        result: {
          query: "actual query",
          parameters: {
            query: {queryText: "actual query", page: 0, searchType: "SEARCH_TYPE_RU"},
            groupSpec: {groupsOnPage: 10},
          },
          found: "found 0 documents",
          confirmedEmpty: false,
          results: [],
        },
      }),
      /request\.region: actual MCP parameters do not contain/,
    );
    assert.throws(
      () => importByKind(db, "search_sync", {
        siteId: "alpha",
        runId: "run-1",
        callId: "search-no-full-request",
        request: {keyword: "actual query"},
        result: {query: "actual query", found: "found 0 documents", confirmedEmpty: false, results: []},
      }),
      /request\.page: required when the MCP result has no parameters/,
    );
  });
});

test("known credential env values are rejected and never reach DB/WAL", () => {
  const envNames = ["WEBMASTER_OAUTH_TOKEN", "WORDSTAT_API_KEY", "SEARCH_API_KEY"];
  const saved = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  const oauthSecret = "env-oauth-token-sentinel-654321";
  const apiKeySecret = "env-api-key-sentinel-123456";
  const dir = mkdtempSync(join(tmpdir(), "seo-research-envsecrets-"));
  const path = join(dir, "envsecrets.sqlite");
  let db = null;
  try {
    process.env.WEBMASTER_OAUTH_TOKEN = oauthSecret;
    process.env.WORDSTAT_API_KEY = apiKeySecret;
    process.env.SEARCH_API_KEY = "env-search-key-sentinel-000000";

    db = openDatabase({path});
    setup(db);
    assert.throws(
      () => registerSite(db, {
        siteId: "secret-label",
        origin: "https://secret.example",
        label: `prefix ${oauthSecret}`,
      }),
      /configured local credential/,
    );
    assert.throws(
      () => startRun(db, {siteId: "alpha", runId: "secret-goal", goal: `prefix ${apiKeySecret}`}),
      /configured local credential/,
    );
    assert.throws(
      () => importByKind(db, "wordstat_top", topInput({
        callId: "secret-keyword",
        request: {keyword: `prefix ${apiKeySecret}`, regions: ["213"], devices: ["DEVICE_ALL"]},
        result: topResult(),
      })),
      /configured local credential/,
    );
    assert.throws(
      () => importByKind(db, "search_sync", topInput({
        callId: "secret-url",
        request: searchRequest(),
        result: {
          found: "found 1 documents",
          confirmedEmpty: false,
          results: [{
            url: `https://alpha.example/path/${oauthSecret}?utm_source=test`,
            title: "Title",
            domain: "alpha.example",
          }],
        },
      })),
      /configured local credential/,
    );
    assert.throws(
      () => recordChange(db, {
        siteId: "alpha",
        changeId: "secret-ref",
        summary: "Safe summary",
        commitRef: `prefix ${oauthSecret}`,
      }),
      /configured local credential/,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM source_calls WHERE call_id IN ('secret-keyword', 'secret-url')").get().n,
      0,
    );

    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    db = null;
    const bytes = readFileSync(path).toString("utf8");
    assert.equal(bytes.includes(oauthSecret), false);
    assert.equal(bytes.includes(apiKeySecret), false);
    assert.equal(bytes.includes("env-search-key-sentinel-000000"), false);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
    for (const name of envNames) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    removeDir(dir);
  }
});
