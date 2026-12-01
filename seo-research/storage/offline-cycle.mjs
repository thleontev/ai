#!/usr/bin/env node
// End-to-end offline example: fixtures -> normalized MCP objects -> SQLite ->
// baseline and comparison. No network, no real credentials, no paid calls.
//
// Run from seo-research:
//   node storage/offline-cycle.mjs
//   node storage/offline-cycle.mjs --db tmp/offline.sqlite --keep

import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {databaseInfo, openDatabase} from "./db.mjs";
import {
  baselineStatus,
  compareCalls,
  finishRun,
  importByKind,
  latestDemand,
  registerSite,
  startRun,
  storageSummary,
} from "./store.mjs";
import {
  normalizeDynamics,
  normalizeRegions,
  normalizeSearchResults,
  normalizeTopRequests,
} from "../mcp/yandex-analytics/core.mjs";
import {createWebmasterClient} from "../mcp/yandex-analytics/webmaster.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "mcp", "yandex-analytics", "fixtures");
const readFixture = (...parts) => readFileSync(join(FIXTURES, ...parts), "utf8");
const readJsonFixture = (...parts) => JSON.parse(readFixture(...parts));

const WORDSTAT_FRESHNESS = Object.freeze({
  source: "wordstat",
  status: "LIMITED_AFTER_CUTOFF",
  cutoff_date: "2026-10-07",
  as_of: null,
  window: "last_30_days",
  requested_to_date: null,
  requested_period_after_cutoff: null,
  note: "Offline fixture: post-cutoff values are not presented as current.",
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}});
}

function makeWebmasterMock() {
  const hosts = structuredClone(readJsonFixture("webmaster", "hosts.json"));
  hosts.hosts[0].host_id = "https:alpha.example:443";
  hosts.hosts[0].ascii_host_url = "https://alpha.example/";
  hosts.hosts[0].unicode_host_url = "https://alpha.example/";
  const diagnostics = readJsonFixture("webmaster", "diagnostics.json");
  const analyticsEmpty = readJsonFixture("webmaster", "analytics-empty.json");
  const hostNotLoaded = readJsonFixture("webmaster", "host-not-loaded.json");

  const fetchImpl = url => {
    const text = String(url);
    if (text.endsWith("/user")) return Promise.resolve(jsonResponse({user_id: 1000001}));
    if (text.endsWith("/hosts")) return Promise.resolve(jsonResponse(hosts));
    if (text.endsWith("/diagnostics")) return Promise.resolve(jsonResponse(diagnostics));
    if (text.endsWith("/query-analytics/list")) return Promise.resolve(jsonResponse(analyticsEmpty));
    if (text.endsWith("/summary")) return Promise.resolve(jsonResponse(hostNotLoaded.body, hostNotLoaded.http_status));
    return Promise.resolve(jsonResponse({error_code: "NOT_FOUND"}, 404));
  };

  return {
    client: createWebmasterClient({
      token: "offline-test-token",
      hostId: "https:alpha.example:443",
      fetchImpl,
      now: () => 1764500000000,
    }),
    hostNotLoaded,
  };
}

export async function runOfflineCycle({dbPath}) {
  const db = openDatabase({path: dbPath});
  const report = {
    mode: "OFFLINE_FIXTURES",
    live: false,
    mock: true,
    synthetic: true,
    synthetic_analytics: true,
    note:
      "All values come from synthetic fixtures in mcp/yandex-analytics/fixtures. " +
      "The numeric Webmaster analytics baseline is synthetic. " +
      "No Yandex API call was made and no commercial data is stored.",
  };
  const imports = [];
  const importOne = (siteId, runId, callId, kind, input) => {
    const result = importByKind(db, kind, {siteId, runId, callId, ...input});
    imports.push({site_id: siteId, call_id: callId, kind, status: result.status, counts: result.counts});
    return result;
  };

  try {
    registerSite(db, {
      siteId: "alpha-demo",
      origin: "https://alpha.example",
      label: "Offline synthetic site A",
      webmasterHostId: "https:alpha.example:443",
    });
    registerSite(db, {
      siteId: "beta-demo",
      origin: "https://beta.example",
      label: "Offline synthetic site B",
      webmasterHostId: "https:beta.example:443",
    });
    startRun(db, {siteId: "alpha-demo", runId: "run-alpha-1", goal: "Offline fixture cycle"});
    startRun(db, {siteId: "beta-demo", runId: "run-beta-1", goal: "Second-site isolation fixture"});

    const topFixture = readJsonFixture("wordstat", "top-requests.json");
    const dynamicsFixture = readJsonFixture("wordstat", "dynamics.json");
    const regionsFixture = readJsonFixture("wordstat", "regions.json");
    const searchFixture = readJsonFixture("search", "sync-response.json");

    const topNormalized = {...normalizeTopRequests(topFixture), data_freshness: WORDSTAT_FRESHNESS};
    const dynamicsNormalized = {...normalizeDynamics(dynamicsFixture), data_freshness: WORDSTAT_FRESHNESS};
    const regionsNormalized = {...normalizeRegions(regionsFixture), data_freshness: WORDSTAT_FRESHNESS};
    const searchNormalized = normalizeSearchResults(searchFixture);

    importOne("alpha-demo", "run-alpha-1", "alpha-top-1", "wordstat_top", {
      request: {keyword: "sample query", regions: ["213"], devices: ["DEVICE_ALL"], num_phrases: 20},
      result: topNormalized,
      collectedAt: "2026-11-30T10:00:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/wordstat-top.json",
    });
    importOne("alpha-demo", "run-alpha-1", "alpha-dynamics-1", "wordstat_dynamics", {
      request: {
        keyword: "sample query",
        regions: ["213"],
        devices: ["DEVICE_ALL"],
        period: "PERIOD_MONTHLY",
        from_date: "2025-11-01",
        to_date: "2025-12-31",
      },
      result: dynamicsNormalized,
      collectedAt: "2026-11-30T10:01:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/wordstat-dynamics.json",
    });
    importOne("alpha-demo", "run-alpha-1", "alpha-regions-1", "wordstat_regions", {
      request: {keyword: "sample query", region_type: "REGION_REGIONS", devices: ["DEVICE_ALL"]},
      result: regionsNormalized,
      collectedAt: "2026-11-30T10:02:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/wordstat-regions.json",
    });
    importOne("alpha-demo", "run-alpha-1", "alpha-search-1", "search_sync", {
      request: {keyword: "sample query", region: "213", page: 0, limit: 10, search_type: "SEARCH_TYPE_RU", site: null},
      result: searchNormalized,
      collectedAt: "2026-11-30T10:03:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/search.json",
    });

    const webmaster = makeWebmasterMock();
    const diagnostics = await webmaster.client.diagnostics();
    importOne("alpha-demo", "run-alpha-1", "alpha-webmaster-diagnostics-1", "webmaster_diagnostics", {
      result: diagnostics,
      collectedAt: "2026-11-30T10:04:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/webmaster-diagnostics.json",
    });
    const syntheticAnalytics = {
      host_id: "https:alpha.example:443",
      fetched_at: "2026-11-30T10:05:00Z",
      parameters: {
        text_indicator: "QUERY",
        device_type_indicator: "ALL",
        search_location: "WEB_LOCATION",
        offset: 0,
        limit: 20,
      },
      count: 2,
      returned_count: 2,
      offset: 0,
      limit: 20,
      next_offset: null,
      incomplete: false,
      completeness: {api_count: 2, returned_count: 2, next_offset: null, incomplete: false},
      text_indicator_to_statistics: [
        {
          text_indicator: {type: "QUERY", value: "sample query"},
          statistics: [
            {date: "2026-11-20", field: "IMPRESSIONS", value: 120},
            {date: "2026-11-20", field: "CLICKS", value: 7},
          ],
        },
        {
          text_indicator: {type: "QUERY", value: "second sample"},
          statistics: [{date: "2026-11-20", field: "IMPRESSIONS", value: 40}],
        },
      ],
    };
    importOne("alpha-demo", "run-alpha-1", "alpha-webmaster-analytics-numeric-1", "webmaster_analytics", {
      result: syntheticAnalytics,
      collectedAt: "2026-11-30T10:05:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/webmaster-analytics-synthetic.json",
    });
    const analytics = await webmaster.client.analytics({
      text_indicator: "QUERY",
      region_ids: [],
      device_type_indicator: "ALL",
      offset: 0,
      limit: 20,
    });
    importOne("alpha-demo", "run-alpha-1", "alpha-webmaster-analytics-1", "webmaster_analytics", {
      result: analytics,
      collectedAt: "2026-11-30T10:06:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/webmaster-analytics-query.json",
    });

    // Second site: same public fixture shape, different synthetic keyword and
    // region. Data must not leak into alpha-demo.
    importOne("beta-demo", "run-beta-1", "beta-top-1", "wordstat_top", {
      request: {keyword: "second sample", regions: ["2"], devices: ["DEVICE_DESKTOP"], num_phrases: 20},
      result: topNormalized,
      collectedAt: "2026-11-30T11:00:00Z",
      evidenceRef: "seo-research-runs/beta-demo/run-beta-1/evidence/wordstat-top.json",
    });
    importOne("beta-demo", "run-beta-1", "beta-webmaster-error-1", "webmaster_error", {
      method: "summary",
      httpStatus: webmaster.hostNotLoaded.http_status,
      errorCode: webmaster.hostNotLoaded.body.error_code,
      hostId: "https:beta.example:443",
      collectedAt: "2026-11-30T11:01:00Z",
      evidenceRef: "seo-research-runs/beta-demo/run-beta-1/evidence/webmaster-summary.json",
    });

    // A new call_id is a new revision. The second value is synthetic and is
    // marked as such in this report, not presented as a real measurement.
    const revised = structuredClone(topNormalized);
    if (revised.results[0]) revised.results[0].count = 1100;
    importOne("alpha-demo", "run-alpha-1", "alpha-top-2", "wordstat_top", {
      request: {keyword: "sample query", regions: ["213"], devices: ["DEVICE_ALL"], num_phrases: 20},
      result: revised,
      collectedAt: "2026-11-30T12:00:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/wordstat-top-revision.json",
    });

    // A deliberately different scope, to show that incompatible snapshots are
    // not compared as if they were the same measurement.
    importOne("alpha-demo", "run-alpha-1", "alpha-top-other-region-1", "wordstat_top", {
      request: {keyword: "sample query", regions: ["2"], devices: ["DEVICE_ALL"], num_phrases: 20},
      result: topNormalized,
      collectedAt: "2026-11-30T12:05:00Z",
      evidenceRef: "seo-research-runs/alpha-demo/run-alpha-1/evidence/wordstat-top-region-2.json",
    });

    const comparison = compareCalls(db, {
      siteId: "alpha-demo",
      baselineCallId: "alpha-top-1",
      currentCallId: "alpha-top-2",
    });
    const incompatible = compareCalls(db, {
      siteId: "alpha-demo",
      baselineCallId: "alpha-top-1",
      currentCallId: "alpha-top-other-region-1",
    });
    const latest = latestDemand(db, {siteId: "alpha-demo", keyword: "sample query", limit: 200});

    finishRun(db, {siteId: "alpha-demo", runId: "run-alpha-1", status: "COMPLETED"});
    finishRun(db, {siteId: "beta-demo", runId: "run-beta-1", status: "COMPLETED"});

    return {
      ...report,
      schema: databaseInfo(db),
      imports,
      baseline: {
        alpha: baselineStatus(db, {siteId: "alpha-demo"}),
        beta: baselineStatus(db, {siteId: "beta-demo"}),
      },
      comparison: {
        status: comparison.status,
        comparable: comparison.comparable,
        partial: comparison.partial,
        stale: comparison.freshness.stale,
        summary: comparison.summary,
        changed_units: comparison.units.filter(unit => unit.changed === true).map(unit => unit.key),
      },
      incompatible: {
        status: incompatible.status,
        comparable: incompatible.comparable,
        reasons: incompatible.reasons,
      },
      latest: {
        site_id: latest.site_id,
        keyword: latest.keyword,
        observations: latest.observations,
        latest_rows: latest.latest.length,
      },
      rows: storageSummary(db),
    };
  } finally {
    db.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const keep = args.includes("--keep");
  const dbIndex = args.indexOf("--db");
  const tempDir = dbIndex === -1 ? mkdtempSync(join(tmpdir(), "seo-research-seo-")) : null;
  const dbPath = dbIndex === -1 ? join(tempDir, "offline.sqlite") : resolve(args[dbIndex + 1]);

  try {
    const report = await runOfflineCycle({dbPath});
    report.database = keep || dbIndex !== -1 ? dbPath : "(temporary database removed)";
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    if (tempDir && !keep) {
      try {
        rmSync(tempDir, {recursive: true, force: true});
      } catch {
        // Windows may still hold a WAL sidecar briefly; the temp directory is
        // outside the repository and can be removed by the OS later.
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write(`OFFLINE_CYCLE_ERROR: ${error.message}\n`);
    process.exit(1);
  });
}
