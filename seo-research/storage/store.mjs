// Bounded local storage operations for the SEO Research skill.
//
// The exporter/importer accepts only normalized objects produced by the
// yandex-analytics MCP code or fixtures, validates allowlisted fields and
// never stores raw HTTP payloads, headers, tokens or arbitrary SQL.

import {createHash} from "node:crypto";
import {withTransaction} from "./db.mjs";
import {
  CALL_ID_PATTERN,
  REQUEST_ID_PATTERN,
  ValidationError,
  assertArray,
  assertCallId,
  assertCalendarDate,
  assertIdentifier,
  assertNoSecrets,
  assertObject,
  assertOptionalCalendarDate,
  assertOptionalText,
  assertSiteId,
  assertText,
  canonicalJson,
  datePart,
  decimalValue,
  integerValue,
  isPlainObject,
  normalizeDeviceScope,
  normalizeInstant,
  normalizeKeyword,
  normalizeOrigin,
  normalizeRegionScope,
  normalizeWebmasterHostId,
  nowIso,
  sanitizeDomain,
  sanitizeEvidenceRef,
  sanitizeUrl,
} from "./validate.mjs";

export {ValidationError};

export class StorageError extends Error {
  constructor(message, {code = "STORAGE_ERROR", ...details} = {}) {
    super(String(message));
    this.name = "StorageError";
    this.code = code;
    Object.assign(this, details);
  }
}

export class IsolationError extends StorageError {
  constructor(message, details = {}) {
    super(message, {code: "SITE_ISOLATION", ...details});
    this.name = "IsolationError";
  }
}

export class ImportConflictError extends StorageError {
  constructor(message, details = {}) {
    super(message, {code: "IMPORT_CONFLICT", ...details});
    this.name = "ImportConflictError";
  }
}

const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");
const CALL_STATUSES = new Set([
  "SUCCESS",
  "EMPTY",
  "PARTIAL",
  "ERROR",
  "BLOCKED",
  "SUBMITTED",
  "UNKNOWN",
]);
const RUN_STATUSES = new Set(["IN_PROGRESS", "COMPLETED", "FAILED", "ABORTED"]);
const TERMINAL_RUN_STATUSES = new Set(["COMPLETED", "FAILED", "ABORTED"]);
const UNAVAILABLE_CALL_STATUSES = new Set(["ERROR", "BLOCKED", "SUBMITTED", "UNKNOWN"]);
const DECISION_STATUSES = new Set(["PROPOSED", "APPROVED", "REJECTED", "IMPLEMENTED"]);
const CHANGE_STATUSES = new Set(["PLANNED", "PUBLISHED", "REVERTED", "CANCELLED"]);
const DECISION_TRANSITIONS = Object.freeze({
  PROPOSED: ["APPROVED", "REJECTED"],
  APPROVED: ["IMPLEMENTED", "REJECTED"],
  REJECTED: [],
  IMPLEMENTED: [],
});
const CHANGE_TRANSITIONS = Object.freeze({
  PLANNED: ["PUBLISHED", "CANCELLED"],
  PUBLISHED: ["REVERTED"],
  REVERTED: [],
  CANCELLED: [],
});
const ANALYTICS_FIELDS = new Set(["CLICKS", "POSITION", "IMPRESSIONS", "CTR", "DEMAND"]);
const WEBMASTER_METHODS = new Set([
  "status",
  "summary",
  "diagnostics",
  "indexing_history",
  "in_search_history",
  "analytics",
]);
const INDEXING_SERIES = new Set(["HTTP_2XX", "HTTP_3XX", "HTTP_4XX", "HTTP_5XX", "OTHER"]);

function requireObject(value, label) {
  return assertObject(value, label);
}

function optionalTruncation(info, label) {
  if (info === undefined || info === null) return null;
  const value = requireObject(info, label);
  const returned = integerValue(value.returned_count, `${label}.returned_count`);
  const total = integerValue(value.total_count, `${label}.total_count`);
  if (typeof value.truncated !== "boolean") {
    throw new ValidationError(`${label}.truncated: expected a boolean.`);
  }
  return {returned_count: returned.num, total_count: total.num, truncated: value.truncated};
}

function freshnessOf(result) {
  const freshness = result?.data_freshness;
  if (freshness === undefined || freshness === null) {
    return {status: null, cutoff: null, asOf: null, window: null};
  }
  const value = requireObject(freshness, "result.data_freshness");
  const status = assertOptionalText(value.status, "result.data_freshness.status", {max: 40});
  const cutoff = assertOptionalCalendarDate(value.cutoff_date, "result.data_freshness.cutoff_date");
  const asOf = value.as_of === null || value.as_of === undefined ? null : normalizeInstant(value.as_of, "result.data_freshness.as_of");
  const window = assertOptionalText(value.window, "result.data_freshness.window", {max: 60});
  return {status, cutoff, asOf, window};
}

function callBase(input, {source, method, keywordPhrase = null}) {
  const siteId = assertSiteId(input?.siteId);
  const runId = assertIdentifier(input?.runId, "run_id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, {max: 128});
  const callId = assertCallId(input?.callId);
  const collectedAt = normalizeInstant(input?.collectedAt ?? nowIso(), "collected_at");
  const evidenceRef = sanitizeEvidenceRef(input?.evidenceRef);
  return {
    siteId,
    runId,
    callId,
    collectedAt,
    evidenceRef,
    source,
    method,
    keyword: keywordPhrase ? normalizeKeyword(keywordPhrase) : null,
  };
}

function compareScope(parts) {
  return canonicalJson(parts);
}

function errorCodeValue(value) {
  if (value === undefined || value === null || value === "") return null;
  return assertIdentifier(value, "error_code", /^[A-Z0-9_]{1,60}$/, {max: 60});
}

function resolveKeyword({input, request, actual = null, label = "keyword"}) {
  const requestedValues = [request.keyword, request.phrase, request.query, input.keyword].filter(
    value => value !== undefined && value !== null && value !== "",
  );
  const normalizedRequested = requestedValues.map(value => normalizeKeyword(value));
  if (new Set(normalizedRequested.map(item => item.normalizedKey)).size > 1) {
    throw new ValidationError("request keyword/query aliases disagree with each other.");
  }
  const requested = normalizedRequested[0] ?? null;
  const actualPhrase = actual === undefined || actual === null ? null : assertText(actual, label, {max: 400});
  const normalizedActual = actualPhrase === null ? null : normalizeKeyword(actualPhrase);
  if (requested !== null && normalizedActual !== null) {
    if (requested.normalizedKey !== normalizedActual.normalizedKey) {
      throw new ValidationError("request.keyword/query does not match the actual MCP phrase/query.");
    }
    return normalizedActual;
  }
  const phrase = normalizedActual ?? requested;
  if (phrase === null) {
    throw new ValidationError(`${label}: actual MCP phrase/query or request.keyword is required.`);
  }
  return phrase;
}

function demandDates(request) {
  const from = assertOptionalCalendarDate(request.from_date, "request.from_date");
  const to = assertOptionalCalendarDate(request.to_date, "request.to_date");
  if (from && to && from > to) throw new ValidationError("request: from_date must not be after to_date.");
  return {from, to};
}

const AGREED_LIMIT_FIELDS = Object.freeze({
  approved_rub: "money",
  wordstat_max: "int",
  search_queries_max: "int",
  public_pages_max: "int",
  wordstat_paid_allowed: "bool",
  wordstat_paid_max: "int",
  paid_search_allowed: "bool",
  paid_search_max: "int",
  actual_wordstat: "int",
  actual_search_queries: "int",
  actual_public_pages: "int",
  actual_paid_wordstat_requests: "int",
  actual_paid_search_requests: "int",
  webmaster_analytics_pages_max: "int",
  actual_webmaster_analytics_pages: "int",
});

// Runs store an explicit, small budget shape, not an arbitrary JSON payload.
function sanitizeAgreedLimits(value) {
  const limits = requireObject(value, "agreed_limits");
  const clean = {};
  for (const key of Object.keys(limits)) {
    if (!Object.hasOwn(AGREED_LIMIT_FIELDS, key)) {
      throw new ValidationError(`agreed_limits.${key}: unsupported field.`);
    }
    const kind = AGREED_LIMIT_FIELDS[key];
    const item = limits[key];
    if (kind === "bool") {
      if (typeof item !== "boolean") throw new ValidationError(`agreed_limits.${key}: expected a boolean.`);
      clean[key] = item;
    } else if (kind === "int") {
      const parsed = integerValue(item, `agreed_limits.${key}`, {required: true});
      if (parsed.num === null) throw new ValidationError(`agreed_limits.${key}: expected a safe integer.`);
      clean[key] = parsed.num;
    } else {
      if (item === null) {
        clean[key] = null;
      } else {
        const parsed = decimalValue(item, `agreed_limits.${key}`);
        if (parsed === null || parsed < 0) {
          throw new ValidationError(`agreed_limits.${key}: expected a non-negative amount.`);
        }
        clean[key] = parsed;
      }
    }
  }
  return clean;
}

// ---------------------------------------------------------------------------
// Sites, runs, keywords
// ---------------------------------------------------------------------------

export function registerSite(db, {siteId, origin, label = null, webmasterHostId = null, clock = Date.now} = {}) {
  const id = assertSiteId(siteId);
  const canonicalOrigin = normalizeOrigin(origin);
  const cleanLabel = assertNoSecrets(assertOptionalText(label, "label", {max: 200}), "label");
  const host = webmasterHostId === null || webmasterHostId === undefined || webmasterHostId === ""
    ? null
    : normalizeWebmasterHostId(webmasterHostId);
  if (host && host.origin !== canonicalOrigin) {
    throw new ValidationError("webmaster_host_id does not match the canonical origin.");
  }
  const hostId = host?.hostId ?? null;

  const existing = db.prepare("SELECT * FROM sites WHERE site_id = ?").get(id);
  if (existing) {
    if (existing.canonical_origin !== canonicalOrigin) {
      throw new ValidationError("site_id is already registered with a different canonical origin.");
    }
    if (hostId && existing.webmaster_host_id && existing.webmaster_host_id !== hostId) {
      throw new ValidationError("site_id is already registered with a different webmaster_host_id.");
    }
    if (hostId && !existing.webmaster_host_id) {
      const hostOwner = db
        .prepare("SELECT site_id FROM sites WHERE webmaster_host_id = ? AND site_id <> ?")
        .get(hostId, id);
      if (hostOwner) throw new ValidationError("webmaster_host_id is already registered to another site_id.");
      db.prepare("UPDATE sites SET webmaster_host_id = ? WHERE site_id = ?").run(hostId, id);
      return {created: false, updated: true, site: mapSite(db.prepare("SELECT * FROM sites WHERE site_id = ?").get(id))};
    }
    return {created: false, site: mapSite(existing)};
  }
  const originOwner = db.prepare("SELECT site_id FROM sites WHERE canonical_origin = ?").get(canonicalOrigin);
  if (originOwner) {
    throw new ValidationError("canonical origin is already registered to another site_id.");
  }
  if (hostId) {
    const hostOwner = db.prepare("SELECT site_id FROM sites WHERE webmaster_host_id = ?").get(hostId);
    if (hostOwner) throw new ValidationError("webmaster_host_id is already registered to another site_id.");
  }
  db.prepare(
    "INSERT INTO sites (site_id, canonical_origin, label, webmaster_host_id, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, canonicalOrigin, cleanLabel, hostId, nowIso(clock));
  return {created: true, site: mapSite(db.prepare("SELECT * FROM sites WHERE site_id = ?").get(id))};
}

function mapSite(row) {
  return {
    site_id: row.site_id,
    canonical_origin: row.canonical_origin,
    label: row.label,
    webmaster_host_id: row.webmaster_host_id,
    created_at: row.created_at,
  };
}

export function getSite(db, siteId) {
  const id = assertSiteId(siteId);
  const row = db.prepare("SELECT * FROM sites WHERE site_id = ?").get(id);
  return row ? mapSite(row) : null;
}

export function listSites(db) {
  return db.prepare("SELECT * FROM sites ORDER BY site_id").all().map(mapSite);
}

function assertSite(db, siteId) {
  if (!getSite(db, siteId)) throw new ValidationError("site_id is not registered.");
}

export function startRun(db, {siteId, runId, goal = null, skill = "seo-research", skillVersion = null, regionScope = null, agreedLimits = null, clock = Date.now} = {}) {
  const id = assertSiteId(siteId);
  assertSite(db, id);
  const rid = assertIdentifier(runId, "run_id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, {max: 128});
  const cleanGoal = assertNoSecrets(assertOptionalText(goal, "goal", {max: 500}), "goal");
  const cleanSkill = assertNoSecrets(assertOptionalText(skill, "skill", {max: 80}) ?? "seo-research", "skill");
  const cleanSkillVersion = assertNoSecrets(assertOptionalText(skillVersion, "skill_version", {max: 80}), "skill_version");
  const cleanRegion = regionScope === null ? null : canonicalJson(normalizeRegionScope(regionScope));
  const cleanLimits = agreedLimits === null ? null : canonicalJson(sanitizeAgreedLimits(agreedLimits));
  const existing = db.prepare("SELECT * FROM runs WHERE run_id = ?").get(rid);
  if (existing) {
    if (existing.site_id !== id) throw new IsolationError("run_id belongs to another site.");
    return {created: false, run: mapRun(existing)};
  }
  db.prepare(
    "INSERT INTO runs (run_id, site_id, started_at, status, goal, skill, skill_version, region_scope, agreed_limits) VALUES (?, ?, ?, 'IN_PROGRESS', ?, ?, ?, ?, ?)",
  ).run(rid, id, nowIso(clock), cleanGoal, cleanSkill, cleanSkillVersion, cleanRegion, cleanLimits);
  return {created: true, run: mapRun(db.prepare("SELECT * FROM runs WHERE run_id = ?").get(rid))};
}

function mapRun(row) {
  return {
    run_id: row.run_id,
    site_id: row.site_id,
    started_at: row.started_at,
    completed_at: row.completed_at,
    status: row.status,
    goal: row.goal,
    skill: row.skill,
    skill_version: row.skill_version,
    region_scope: row.region_scope,
    agreed_limits: row.agreed_limits,
  };
}

export function finishRun(db, {siteId, runId, status, clock = Date.now} = {}) {
  const id = assertSiteId(siteId);
  const rid = assertIdentifier(runId, "run_id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, {max: 128});
  if (!TERMINAL_RUN_STATUSES.has(status)) {
    throw new ValidationError("status: expected COMPLETED, FAILED or ABORTED.");
  }
  const result = db
    .prepare("UPDATE runs SET status = ?, completed_at = ? WHERE site_id = ? AND run_id = ?")
    .run(status, nowIso(clock), id, rid);
  if (result.changes === 0) throw new ValidationError("run not found for this site.");
  return {run: mapRun(db.prepare("SELECT * FROM runs WHERE run_id = ?").get(rid))};
}

function ensureKeyword(db, siteId, phrase, clock) {
  const {phrase: cleanPhrase, normalizedKey} = normalizeKeyword(phrase);
  const keywordId = `kw_${sha256(`${siteId}\u0000${normalizedKey}`).slice(0, 24)}`;
  db.prepare(
    "INSERT OR IGNORE INTO keywords (keyword_id, site_id, phrase, normalized_key, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(keywordId, siteId, cleanPhrase, normalizedKey, nowIso(clock));
  const row = db.prepare("SELECT * FROM keywords WHERE site_id = ? AND keyword_id = ?").get(siteId, keywordId);
  return {keyword_id: row.keyword_id, phrase: row.phrase, normalized_key: row.normalized_key};
}

// ---------------------------------------------------------------------------
// Importers (normalized MCP output only)
// ---------------------------------------------------------------------------

const WORDSTAT_PERIODS = new Set(["PERIOD_DAILY", "PERIOD_WEEKLY", "PERIOD_MONTHLY"]);
const WORDSTAT_REGION_TYPES = new Set(["REGION_ALL", "REGION_CITIES", "REGION_REGIONS"]);
const WORDSTAT_METHODS = new Set(["top_requests", "dynamics", "regions_distribution"]);

function wordstatScopeValue({actual, request, field, label, normalize, required = true}) {
  const actualHas = actual !== null && Object.hasOwn(actual, field);
  const requestHas = Object.hasOwn(request, field);
  if (actual !== null) {
    if (!actualHas && required) {
      throw new ValidationError(`${label}: actual MCP parameters lack ${field}; scope is not invented.`);
    }
    const value = actualHas ? normalize(actual[field], `${label}.${field}`) : null;
    if (requestHas) {
      const requested = normalize(request[field], `request.${field}`);
      if (canonicalJson(value) !== canonicalJson(requested)) {
        throw new ValidationError(`${label}: request.${field} does not match actual MCP parameters.`);
      }
    }
    return value;
  }
  if (!requestHas && required) {
    throw new ValidationError(`${label}: result has no parameters; provide explicit request.${field}.`);
  }
  return requestHas ? normalize(request[field], `request.${field}`) : null;
}

function wordstatRequest(input, result, kind) {
  const request = input.request === undefined ? {} : requireObject(input.request, "request");
  const actual = isPlainObject(result?.parameters) ? result.parameters : null;
  const keyword = resolveKeyword({input, request, actual: result?.phrase, label: "result.phrase"});
  const regionsRequired = kind === "top" || kind === "dynamics";
  const regions = wordstatScopeValue({
    actual,
    request,
    field: "regions",
    label: "Wordstat",
    normalize: value => normalizeRegionScope(value),
    required: regionsRequired,
  });
  const devices = wordstatScopeValue({
    actual,
    request,
    field: "devices",
    label: "Wordstat",
    normalize: value => normalizeDeviceScope(value),
  });
  const numPhrases = wordstatScopeValue({
    actual,
    request,
    field: "num_phrases",
    label: "Wordstat",
    normalize: (value, label) => {
      const parsed = integerValue(value, label, {required: true});
      if (parsed.num === null) throw new ValidationError(`${label}: expected a safe integer.`);
      return parsed.num;
    },
    required: false,
  });
  const period = wordstatScopeValue({
    actual,
    request,
    field: "period",
    label: "Wordstat",
    normalize: (value, label) => assertText(value, label, {max: 20}),
    required: kind === "dynamics",
  });
  if (period !== null && !WORDSTAT_PERIODS.has(period)) {
    throw new ValidationError("request.period: unsupported Wordstat period.");
  }
  const dates = {
    from: wordstatScopeValue({
      actual,
      request,
      field: "from_date",
      label: "Wordstat",
      normalize: (value, label) => assertOptionalCalendarDate(value, label),
      required: kind === "dynamics",
    }),
    to: wordstatScopeValue({
      actual,
      request,
      field: "to_date",
      label: "Wordstat",
      normalize: (value, label) => assertOptionalCalendarDate(value, label),
      required: kind === "dynamics",
    }),
  };
  if (dates.from && dates.to && dates.from > dates.to) {
    throw new ValidationError("request: from_date must not be after to_date.");
  }
  const regionType = wordstatScopeValue({
    actual,
    request,
    field: "region_type",
    label: "Wordstat",
    normalize: (value, label) => assertText(value, label, {max: 20}),
    required: kind === "regions",
  });
  if (regionType !== null && !WORDSTAT_REGION_TYPES.has(regionType)) {
    throw new ValidationError("request.region_type: unsupported Wordstat region type.");
  }
  return {
    request: {
      ...request,
      num_phrases: numPhrases,
      period,
      from_date: dates.from,
      to_date: dates.to,
      region_type: regionType,
    },
    keyword,
    regions: regions ?? ["ALL"],
    devices,
    provenance: actual === null ? "request" : "mcp_parameters",
  };
}

export function buildWordstatTop(input) {
  const result = requireObject(input.result, "result");
  const {request, keyword, regions, devices, provenance} = wordstatRequest(input, result, "top");
  const base = callBase(input, {source: "wordstat", method: "top_requests", keywordPhrase: keyword.phrase});
  const total = integerValue(result.totalCount, "result.totalCount");
  const results = assertArray(result.results ?? [], "result.results");
  const associations = assertArray(result.associations ?? [], "result.associations");
  const resultTruncation = optionalTruncation(result.truncation?.results, "result.truncation.results");
  const associationTruncation = optionalTruncation(result.truncation?.associations, "result.truncation.associations");
  const fresh = freshnessOf(result);

  const rows = [];
  if (total.num !== null || total.text !== null) {
    rows.push({
      row_key: "total",
      metric: "TOTAL_COUNT",
      match_type: "BROAD",
      subject: keyword.phrase,
      region_id: null,
      region_scope: regions,
      device_scope: devices,
      date_from: null,
      date_to: null,
      stat_date: null,
      as_of: fresh.asOf,
      value_num: total.num,
      value_text: total.text,
      unit: "count",
      evidence_ref: base.evidenceRef,
    });
  }
  for (const [index, item] of results.entries()) {
    const row = requireObject(item, `result.results[${index}]`);
    const phrase = assertNoSecrets(
      assertText(row.phrase, `result.results[${index}].phrase`, {max: 400}),
      `result.results[${index}].phrase`,
    );
    const value = integerValue(row.count, `result.results[${index}].count`);
    rows.push({
      row_key: `returned:${index}`,
      metric: "PHRASE_COUNT",
      match_type: "RETURNED",
      subject: phrase,
      region_id: null,
      region_scope: regions,
      device_scope: devices,
      date_from: null,
      date_to: null,
      stat_date: null,
      as_of: fresh.asOf,
      value_num: value.num,
      value_text: value.text,
      unit: "count",
      evidence_ref: base.evidenceRef,
    });
  }
  for (const [index, item] of associations.entries()) {
    const row = requireObject(item, `result.associations[${index}]`);
    const phrase = assertNoSecrets(
      assertText(row.phrase, `result.associations[${index}].phrase`, {max: 400}),
      `result.associations[${index}].phrase`,
    );
    const value = integerValue(row.count, `result.associations[${index}].count`);
    rows.push({
      row_key: `association:${index}`,
      metric: "PHRASE_COUNT",
      match_type: "ASSOCIATION",
      subject: phrase,
      region_id: null,
      region_scope: regions,
      device_scope: devices,
      date_from: null,
      date_to: null,
      stat_date: null,
      as_of: fresh.asOf,
      value_num: value.num,
      value_text: value.text,
      unit: "count",
      evidence_ref: base.evidenceRef,
    });
  }

  const truncated = resultTruncation?.truncated === true || associationTruncation?.truncated === true;
  const confirmedEmpty = total.num === 0 && results.length === 0 && associations.length === 0;
  const status = confirmedEmpty ? "EMPTY" : truncated ? "PARTIAL" : "SUCCESS";
  return {
    spec: {
      ...base,
      status,
      errorCode: null,
      countNum: total.num,
      returnedCount: results.length,
      offset: 0,
      limitValue: request.num_phrases ?? null,
      nextOffset: null,
      completeness: canonicalJson({
        results: resultTruncation,
        associations: associationTruncation,
        total_count_known: total.num !== null || total.text !== null,
      }),
      comparisonScope: compareScope({
        kind: "wordstat_top",
        keyword: keyword.normalized_key,
        regions,
        devices,
        num_phrases: request.num_phrases ?? null,
        window: "last_30_days",
      }),
      params: {
        keyword: keyword.phrase,
        regions,
        devices,
        num_phrases: request.num_phrases ?? null,
        window: "last_30_days",
        parameters_source: provenance,
      },
      dataCutoffDate: fresh.cutoff,
      dataFreshness: fresh.status,
      asOf: fresh.asOf,
      foundText: null,
      emptyConfirmed: confirmedEmpty,
    },
    rows: {demand: rows},
  };
}

export function buildWordstatDynamics(input) {
  const result = requireObject(input.result, "result");
  const {request, keyword, regions, devices, provenance} = wordstatRequest(input, result, "dynamics");
  const base = callBase(input, {source: "wordstat", method: "dynamics", keywordPhrase: keyword.phrase});
  const list = assertArray(result.dynamics ?? result.results ?? [], "result.dynamics");
  const truncation = optionalTruncation(result.truncation?.dynamics, "result.truncation.dynamics");
  const dates = demandDates(request);
  if (!request.period) throw new ValidationError("request.period: required for Wordstat dynamics.");
  if (!dates.from || !dates.to) {
    throw new ValidationError("request.from_date and request.to_date: required for Wordstat dynamics.");
  }
  const fresh = freshnessOf(result);
  const rows = [];

  for (const [index, item] of list.entries()) {
    const row = requireObject(item, `result.dynamics[${index}]`);
    const statDate = datePart(row.date, `result.dynamics[${index}].date`);
    const count = integerValue(row.count, `result.dynamics[${index}].count`);
    const share = decimalValue(row.share, `result.dynamics[${index}].share`);
    rows.push({
      row_key: `count:${index}`,
      metric: "DYNAMICS_COUNT",
      match_type: "DYNAMICS",
      subject: keyword.phrase,
      region_id: null,
      region_scope: regions,
      device_scope: devices,
      date_from: dates.from,
      date_to: dates.to,
      stat_date: statDate,
      as_of: fresh.asOf,
      value_num: count.num,
      value_text: count.text,
      unit: "count",
      evidence_ref: base.evidenceRef,
    });
    rows.push({
      row_key: `share:${index}`,
      metric: "DYNAMICS_SHARE",
      match_type: "DYNAMICS",
      subject: keyword.phrase,
      region_id: null,
      region_scope: regions,
      device_scope: devices,
      date_from: dates.from,
      date_to: dates.to,
      stat_date: statDate,
      as_of: fresh.asOf,
      value_num: share,
      value_text: null,
      unit: "share",
      evidence_ref: base.evidenceRef,
    });
  }

  const status = list.length === 0 ? "EMPTY" : truncation?.truncated === true ? "PARTIAL" : "SUCCESS";
  return {
    spec: {
      ...base,
      status,
      errorCode: null,
      countNum: null,
      returnedCount: list.length,
      offset: 0,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({dynamics: truncation}),
      comparisonScope: compareScope({
        kind: "wordstat_dynamics",
        keyword: keyword.normalized_key,
        regions,
        devices,
        period: request.period ?? null,
        from_date: dates.from,
        to_date: dates.to,
      }),
      params: {
        keyword: keyword.phrase,
        regions,
        devices,
        period: request.period ?? null,
        from_date: dates.from,
        to_date: dates.to,
        window: "requested_period",
        parameters_source: provenance,
      },
      dataCutoffDate: fresh.cutoff,
      dataFreshness: fresh.status,
      asOf: fresh.asOf,
      foundText: null,
      emptyConfirmed: status === "EMPTY",
    },
    rows: {demand: rows},
  };
}

export function buildWordstatRegions(input) {
  const result = requireObject(input.result, "result");
  const {request, keyword, regions, devices, provenance} = wordstatRequest(input, result, "regions");
  const base = callBase(input, {source: "wordstat", method: "regions_distribution", keywordPhrase: keyword.phrase});
  const list = assertArray(result.regions ?? result.results ?? [], "result.regions");
  const truncation = optionalTruncation(result.truncation?.regions, "result.truncation.regions");
  if (!request.region_type) throw new ValidationError("request.region_type: required for Wordstat regions.");
  const fresh = freshnessOf(result);
  const rows = [];

  for (const [index, item] of list.entries()) {
    const row = requireObject(item, `result.regions[${index}]`);
    const regionId = assertText(String(row.region ?? ""), `result.regions[${index}].region`, {max: 40});
    const count = integerValue(row.count, `result.regions[${index}].count`);
    const share = decimalValue(row.share, `result.regions[${index}].share`);
    const affinity = decimalValue(row.affinityIndex, `result.regions[${index}].affinityIndex`);
    rows.push({
      row_key: `count:${index}`,
      metric: "REGION_COUNT",
      match_type: "DISTRIBUTION",
      subject: regionId,
      region_id: regionId,
      region_scope: regions,
      device_scope: devices,
      date_from: null,
      date_to: null,
      stat_date: null,
      as_of: fresh.asOf,
      value_num: count.num,
      value_text: count.text,
      unit: "count",
      evidence_ref: base.evidenceRef,
    });
    rows.push({
      row_key: `share:${index}`,
      metric: "REGION_SHARE",
      match_type: "DISTRIBUTION",
      subject: regionId,
      region_id: regionId,
      region_scope: regions,
      device_scope: devices,
      date_from: null,
      date_to: null,
      stat_date: null,
      as_of: fresh.asOf,
      value_num: share,
      value_text: null,
      unit: "share",
      evidence_ref: base.evidenceRef,
    });
    rows.push({
      row_key: `affinity:${index}`,
      metric: "REGION_AFFINITY",
      match_type: "DISTRIBUTION",
      subject: regionId,
      region_id: regionId,
      region_scope: regions,
      device_scope: devices,
      date_from: null,
      date_to: null,
      stat_date: null,
      as_of: fresh.asOf,
      value_num: affinity,
      value_text: null,
      unit: "index",
      evidence_ref: base.evidenceRef,
    });
  }

  const status = list.length === 0 ? "EMPTY" : truncation?.truncated === true ? "PARTIAL" : "SUCCESS";
  return {
    spec: {
      ...base,
      status,
      errorCode: null,
      countNum: null,
      returnedCount: list.length,
      offset: 0,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({regions: truncation}),
      comparisonScope: compareScope({
        kind: "wordstat_regions",
        keyword: keyword.normalized_key,
        region_type: request.region_type ?? null,
        devices,
        window: "last_30_days",
      }),
      params: {
        keyword: keyword.phrase,
        region_type: request.region_type ?? null,
        regions,
        devices,
        window: "last_30_days",
        parameters_source: provenance,
      },
      dataCutoffDate: fresh.cutoff,
      dataFreshness: fresh.status,
      asOf: fresh.asOf,
      foundText: null,
      emptyConfirmed: status === "EMPTY",
    },
    rows: {demand: rows},
  };
}

const SORT_CANONICAL = Object.freeze({
  SORT_MODE_BY_RELEVANCE: "relevance",
  SORT_MODE_BY_TIME: "time",
  relevance: "relevance",
  time: "time",
});

function checkedActual(actual, requested, label, {strictMissing = false} = {}) {
  const a = actual === undefined || actual === null ? null : String(actual);
  const r = requested === undefined || requested === null ? null : String(requested);
  if (a !== null && r !== null && a !== r) {
    throw new ValidationError(`${label}: request value does not match the actual MCP parameters.`);
  }
  if (strictMissing && a === null && r !== null) {
    throw new ValidationError(`${label}: actual MCP parameters do not contain this value; scope is not invented.`);
  }
  return a ?? r ?? null;
}

function searchSettings(request, result) {
  const hasActual = isPlainObject(result.parameters);
  const parameters = hasActual ? result.parameters : {};
  const query = isPlainObject(parameters.query) ? parameters.query : {};
  const group = isPlainObject(parameters.groupSpec) ? parameters.groupSpec : {};
  const queryText = typeof query.queryText === "string" ? query.queryText : null;
  const siteMatch = queryText ? /(?:^|\s)site:([^\s]+)\s*$/i.exec(queryText) : null;
  const actualSite = hasActual && siteMatch ? siteMatch[1] : null;
  const actualRegion = hasActual && Object.hasOwn(parameters, "region") ? parameters.region : null;

  if (!hasActual) {
    for (const field of ["page", "limit", "search_type", "region", "site"]) {
      if (!Object.hasOwn(request, field)) {
        throw new ValidationError(`request.${field}: required when the MCP result has no parameters.`);
      }
    }
  }

  const page = checkedActual(query.page ?? (hasActual ? 0 : null), request.page, "request.page") ?? 0;
  const limit = checkedActual(group.groupsOnPage ?? (hasActual ? 10 : null), request.limit, "request.limit") ?? 10;
  const searchType =
    checkedActual(query.searchType ?? (hasActual ? "SEARCH_TYPE_RU" : null), request.search_type, "request.search_type") ??
    "SEARCH_TYPE_RU";
  const familyMode =
    checkedActual(query.familyMode ?? (hasActual ? "FAMILY_MODE_NONE" : null), request.family_mode, "request.family_mode") ??
    "FAMILY_MODE_NONE";
  const l10n =
    checkedActual(parameters.l10n ?? (hasActual ? "LOCALIZATION_RU" : null), request.l10n, "request.l10n") ??
    "LOCALIZATION_RU";
  const actualSort = hasActual ? parameters.sortSpec?.sortMode ?? "SORT_MODE_BY_RELEVANCE" : null;
  const requestedSort = request.sort_by;
  const sortBy =
    checkedActual(
      actualSort ? SORT_CANONICAL[actualSort] ?? actualSort : null,
      requestedSort ? SORT_CANONICAL[requestedSort] ?? requestedSort : null,
      "request.sort_by",
    ) ?? "relevance";
  const actualFixTypo = query.fixTypoMode === undefined ? null : query.fixTypoMode !== "FIX_TYPO_MODE_OFF";
  const requestedFixTypo = typeof request.fix_typo === "boolean" ? request.fix_typo : null;
  if (actualFixTypo !== null && requestedFixTypo !== null && actualFixTypo !== requestedFixTypo) {
    throw new ValidationError("request.fix_typo: request value does not match the actual MCP parameters.");
  }

  const region = checkedActual(actualRegion, request.region, "request.region", {strictMissing: hasActual});
  if (region !== null && !/^[A-Za-z0-9_-]{1,40}$/.test(region)) {
    throw new ValidationError("request.region: unsupported region ID format.");
  }
  const site = checkedActual(actualSite, request.site, "request.site", {strictMissing: hasActual});
  const cleanSite = site === null ? null : sanitizeDomain(site);
  if (!/^SEARCH_TYPE_[A-Z]{2,4}$/.test(searchType)) {
    throw new ValidationError("request.search_type: unsupported search type.");
  }
  if (!/^FAMILY_MODE_[A-Z]+$/.test(familyMode)) {
    throw new ValidationError("request.family_mode: unsupported family mode.");
  }
  if (!/^LOCALIZATION_[A-Z]+$/.test(l10n)) {
    throw new ValidationError("request.l10n: unsupported localization.");
  }
  if (!["relevance", "time"].includes(sortBy)) {
    throw new ValidationError("request.sort_by: unsupported sort order.");
  }

  return {
    region,
    page: integerValue(page, "request.page", {required: true}).num,
    limit: integerValue(limit, "request.limit", {required: true}).num,
    site: cleanSite,
    search_type: searchType,
    sort_by: sortBy,
    fix_typo: actualFixTypo ?? requestedFixTypo,
    family_mode: familyMode,
    l10n,
  };
}

export function buildSearchSync(input) {
  const result = requireObject(input.result, "result");
  const request = input.request === undefined ? {} : requireObject(input.request, "request");
  const keyword = resolveKeyword({input, request, actual: result.query, label: "result.query"});
  const settings = searchSettings(request, result);
  const base = callBase(input, {source: "search", method: "search_sync", keywordPhrase: keyword.phrase});
  const list = assertArray(result.results ?? [], "result.results");
  const confirmedEmpty = result.confirmedEmpty === true;
  if (confirmedEmpty && list.length > 0) {
    throw new ValidationError("result: confirmedEmpty cannot be true with non-empty results.");
  }
  const foundText = result.found === undefined || result.found === null ? null : assertNoSecrets(assertText(result.found, "result.found", {max: 120}), "result.found");

  const rows = [];
  for (const [index, item] of list.entries()) {
    const row = requireObject(item, `result.results[${index}]`);
    const url = sanitizeUrl(row.url, `result.results[${index}].url`);
    const domain = row.domain
      ? sanitizeDomain(row.domain)
      : sanitizeDomain(new URL(url).hostname);
    rows.push({
      row_key: `result:${index}`,
      position: index + 1,
      page: settings.page,
      url,
      domain,
      title: assertNoSecrets(
        assertOptionalText(row.title, `result.results[${index}].title`, {max: 500}),
        `result.results[${index}].title`,
      ),
      confirmed_empty: 0,
    });
  }

  const status = confirmedEmpty ? "EMPTY" : "SUCCESS";
  return {
    spec: {
      ...base,
      status,
      errorCode: null,
      countNum: null,
      returnedCount: list.length,
      offset: settings.page * settings.limit,
      limitValue: settings.limit,
      nextOffset: null,
      completeness: canonicalJson({
        confirmed_empty: confirmedEmpty,
        zero_results_unconfirmed: !confirmedEmpty && list.length === 0,
        returned_count: list.length,
      }),
      comparisonScope: compareScope({kind: "search_sync", keyword: keyword.normalized_key, ...settings}),
      params: {
        keyword: keyword.phrase,
        ...settings,
        parameters_source: isPlainObject(result.parameters) ? "mcp_parameters" : "request",
      },
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText,
      emptyConfirmed: confirmedEmpty,
    },
    rows: {serp: rows},
  };
}

export function buildSearchDeferred(input) {
  const result = requireObject(input.result, "result");
  const request = input.request === undefined ? {} : requireObject(input.request, "request");
  const keyword = resolveKeyword({input, request, actual: result.query, label: "result.query"});
  const base = callBase(input, {source: "search", method: "search_deferred", keywordPhrase: keyword.phrase});
  const map = {
    SUBMITTED: "SUBMITTED",
    PENDING: "SUBMITTED",
    NOT_CHECKED: "SUBMITTED",
    ERROR: "ERROR",
    UNKNOWN: "UNKNOWN",
    NOT_SUBMITTED: "BLOCKED",
  };
  if (result.status === "DONE") {
    throw new ValidationError("DONE deferred results must be imported with kind search_sync.");
  }
  if (!Object.hasOwn(map, result.status)) {
    throw new ValidationError("result.status: expected SUBMITTED, PENDING, NOT_CHECKED, ERROR, UNKNOWN or NOT_SUBMITTED.");
  }
  const phase = result.status;
  const status = map[result.status];
  const requestId =
    result.request_id === undefined || result.request_id === null
      ? null
      : assertIdentifier(result.request_id, "result.request_id", REQUEST_ID_PATTERN, {max: 200});
  const readyAfter = result.ready_after === undefined ? null : normalizeInstant(result.ready_after, "result.ready_after");
  const studyId = assertNoSecrets(
    assertOptionalText(request.study_id ?? result.study_id, "request.study_id", {max: 100}),
    "request.study_id",
  );

  return {
    spec: {
      ...base,
      status,
      errorCode: status === "BLOCKED" ? "NOT_SUBMITTED" : null,
      countNum: null,
      returnedCount: 0,
      offset: null,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({deferred: true, phase, may_have_been_submitted: status === "UNKNOWN"}),
      comparisonScope: compareScope({kind: "search_deferred", keyword: keyword.normalized_key, study_id: studyId}),
      params: {keyword: keyword.phrase, request_id: requestId, study_id: studyId, ready_after: readyAfter},
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: false,
    },
    rows: {},
  };
}

export function buildSearchError(input) {
  const request = isPlainObject(input.request) ? input.request : {};
  const keyword = resolveKeyword({input, request, actual: null, label: "keyword"});
  const base = callBase(input, {source: "search", method: "search_error", keywordPhrase: keyword.phrase});
  const httpStatus = integerValue(input.httpStatus, "http_status", {required: true}).num;
  const errorCode = errorCodeValue(input.errorCode);
  const status = [401, 403, 429].includes(httpStatus) || errorCode === "RATE_LIMIT" ? "BLOCKED" : "ERROR";
  return {
    spec: {
      ...base,
      status,
      errorCode,
      countNum: null,
      returnedCount: 0,
      offset: null,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({http_status: httpStatus, retried: false}),
      comparisonScope: compareScope({kind: "search_error", keyword: keyword.normalized_key}),
      params: {keyword: keyword.phrase, http_status: httpStatus},
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: false,
    },
    rows: {},
  };
}

export function buildWordstatError(input) {
  const request = isPlainObject(input.request) ? input.request : {};
  const keyword = resolveKeyword({input, request, actual: null, label: "keyword"});
  const method = assertText(input.method ?? "top_requests", "method", {max: 40});
  if (!WORDSTAT_METHODS.has(method)) throw new ValidationError("method: unsupported Wordstat method.");
  const base = callBase(input, {source: "wordstat", method, keywordPhrase: keyword.phrase});
  const httpStatus = integerValue(input.httpStatus, "http_status", {required: true}).num;
  const errorCode = errorCodeValue(input.errorCode);
  const status = [401, 403, 429].includes(httpStatus) || errorCode === "RATE_LIMIT" ? "BLOCKED" : "ERROR";
  return {
    spec: {
      ...base,
      status,
      errorCode,
      countNum: null,
      returnedCount: 0,
      offset: null,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({http_status: httpStatus, retried: false}),
      comparisonScope: compareScope({kind: "wordstat_error", keyword: keyword.normalized_key, method}),
      params: {keyword: keyword.phrase, method, http_status: httpStatus},
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: false,
    },
    rows: {},
  };
}

function webmasterBase(input, method, result = null) {
  const base = callBase(input, {source: "webmaster", method});
  if (result !== null) {
    if (result.host_id === undefined || result.host_id === null || result.host_id === "") {
      throw new ValidationError("result.host_id: required for a successful Webmaster import.");
    }
    const actual = normalizeWebmasterHostId(result.host_id).hostId;
    if (input.hostId !== undefined && input.hostId !== null) {
      const explicit = normalizeWebmasterHostId(input.hostId).hostId;
      if (explicit !== actual) throw new ValidationError("result.host_id does not match --host-id.");
    }
    return {...base, webmasterHostId: actual};
  }
  if (input.hostId === undefined || input.hostId === null || input.hostId === "") {
    throw new ValidationError("host_id: required for a Webmaster error import.");
  }
  return {...base, webmasterHostId: normalizeWebmasterHostId(input.hostId).hostId};
}

function webmasterScope(parameters, request) {
  const rawIndicator = parameters.text_indicator ?? request.text_indicator;
  if (rawIndicator === undefined || rawIndicator === null) {
    throw new ValidationError("request.text_indicator: required (QUERY or URL).");
  }
  const indicator = assertText(rawIndicator, "request.text_indicator", {max: 10});
  if (!["QUERY", "URL"].includes(indicator)) throw new ValidationError("request.text_indicator: expected QUERY or URL.");
  const device = normalizeDeviceScope([parameters.device_type_indicator ?? request.device_type_indicator ?? "ALL"]);
  const regionScope = normalizeRegionScope(parameters.region_ids ?? request.region_ids ?? []);
  const placement = assertNoSecrets(
    assertText(parameters.search_location ?? request.search_location ?? "WEB_LOCATION", "request.search_location", {max: 40}),
    "request.search_location",
  );
  return {indicator, device, regionScope, placement};
}

export function buildWebmasterAnalytics(input) {
  const result = requireObject(input.result, "result");
  const request = input.request === undefined ? {} : requireObject(input.request, "request");
  const parameters = isPlainObject(result.parameters) ? result.parameters : request;
  const scope = webmasterScope(parameters, request);
  const base = webmasterBase(input, "webmaster_analytics", result);
  const offset = integerValue(parameters.offset ?? request.offset ?? 0, "request.offset", {required: true}).num;
  const limit = integerValue(parameters.limit ?? request.limit ?? 20, "request.limit", {required: true}).num;
  const countValue = integerValue(result.count, "result.count", {required: true});
  if (countValue.num === null) throw new ValidationError("result.count: expected a safe integer.");
  const count = countValue.num;
  const rows = assertArray(result.text_indicator_to_statistics ?? result.rows ?? [], "result.text_indicator_to_statistics");
  const nextOffset = result.next_offset === null || result.next_offset === undefined
    ? null
    : integerValue(result.next_offset, "result.next_offset", {required: true}).num;
  const incomplete = result.incomplete === true;
  const dailyRows = [];

  for (const [rowIndex, item] of rows.entries()) {
    const row = requireObject(item, `result.rows[${rowIndex}]`);
    const indicator = requireObject(row.text_indicator, `result.rows[${rowIndex}].text_indicator`);
    if (indicator.type !== scope.indicator) {
      throw new ValidationError("result: analytics response mixes QUERY and URL indicators.");
    }
    const textValue =
      scope.indicator === "URL"
        ? sanitizeUrl(indicator.value, `result.rows[${rowIndex}].text_indicator.value`)
        : assertNoSecrets(
            assertText(indicator.value, `result.rows[${rowIndex}].text_indicator.value`, {max: 500}),
            `result.rows[${rowIndex}].text_indicator.value`,
          );
    const statistics = assertArray(row.statistics, `result.rows[${rowIndex}].statistics`);
    for (const [statIndex, stat] of statistics.entries()) {
      const point = requireObject(stat, `result.rows[${rowIndex}].statistics[${statIndex}]`);
      const statDate = assertCalendarDate(point.date, `result.rows[${rowIndex}].statistics[${statIndex}].date`);
      const field = assertText(point.field, `result.rows[${rowIndex}].statistics[${statIndex}].field`, {max: 20});
      if (!ANALYTICS_FIELDS.has(field)) {
        throw new ValidationError("result: unknown Webmaster statistics field.");
      }
      const value = decimalValue(point.value, `result.rows[${rowIndex}].statistics[${statIndex}].value`);
      dailyRows.push({
        row_key: `${rowIndex}:${statIndex}`,
        indicator: scope.indicator,
        text_value: textValue,
        stat_date: statDate,
        metric_field: field,
        device_scope: scope.device,
        region_scope: scope.regionScope,
        placement: scope.placement,
        offset_value: offset,
        limit_value: limit,
        value_num: value,
        evidence_ref: base.evidenceRef,
      });
    }
  }

  const confirmedEmpty = count === 0 && rows.length === 0 && offset === 0 && nextOffset === null && !incomplete;
  const pageValid = !incomplete && rows.length <= limit && (rows.length > 0 || count === 0);
  const snapshotComplete = confirmedEmpty || (offset === 0 && nextOffset === null && !incomplete && rows.length === count);
  const status = confirmedEmpty ? "EMPTY" : snapshotComplete ? "SUCCESS" : "PARTIAL";
  return {
    spec: {
      ...base,
      status,
      errorCode: null,
      countNum: count,
      returnedCount: rows.length,
      offset,
      limitValue: limit,
      nextOffset,
      completeness: canonicalJson({
        api_count: count,
        returned_count: rows.length,
        offset,
        limit,
        next_offset: nextOffset,
        incomplete,
        page_valid: pageValid,
        snapshot_complete: snapshotComplete,
        confirmed_empty: confirmedEmpty,
      }),
      comparisonScope: compareScope({
        kind: "webmaster_analytics",
        indicator: scope.indicator,
        device_scope: scope.device,
        region_scope: scope.regionScope,
        placement: scope.placement,
        offset,
        limit,
      }),
      params: {
        indicator: scope.indicator,
        device_scope: scope.device,
        region_scope: scope.regionScope,
        placement: scope.placement,
        offset,
        limit,
      },
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: confirmedEmpty,
    },
    rows: {daily: dailyRows},
  };
}

export function buildWebmasterDiagnostics(input) {
  const result = requireObject(input.result, "result");
  const data = requireObject(result.data, "result.data");
  const problems = requireObject(data.problems ?? {}, "result.data.problems");
  const base = webmasterBase(input, "webmaster_diagnostics", result);
  const observedAt = normalizeInstant(result.fetched_at ?? input.collectedAt ?? nowIso(), "result.fetched_at");
  const healthRows = [];

  for (const code of Object.keys(problems).sort()) {
    if (!/^[A-Z0-9_]{1,80}$/.test(code)) throw new ValidationError("result.data.problems: unsupported check code.");
    const problem = requireObject(problems[code], `result.data.problems.${code}`);
    const state = assertNoSecrets(
      assertText(problem.state, `result.data.problems.${code}.state`, {max: 40}),
      `result.data.problems.${code}.state`,
    );
    const severity = assertNoSecrets(
      assertOptionalText(problem.severity, `result.data.problems.${code}.severity`, {max: 40}),
      `result.data.problems.${code}.severity`,
    );
    const lastUpdate =
      problem.last_state_update === undefined || problem.last_state_update === null
        ? null
        : datePart(problem.last_state_update, `result.data.problems.${code}.last_state_update`);
    healthRows.push({
      row_key: `diagnostic:${code}`,
      observed_at: observedAt,
      scope: "SITE",
      metric: code,
      status: state,
      severity,
      stat_date: lastUpdate,
      value_num: null,
      value_text: null,
      evidence_ref: base.evidenceRef,
    });
  }

  return {
    spec: {
      ...base,
      status: healthRows.length ? "SUCCESS" : "EMPTY",
      errorCode: null,
      countNum: healthRows.length,
      returnedCount: healthRows.length,
      offset: null,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({checks: healthRows.length}),
      comparisonScope: compareScope({kind: "webmaster_diagnostics"}),
      params: {},
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: healthRows.length === 0,
    },
    rows: {health: healthRows},
  };
}

export function buildWebmasterHistory(input, kind) {
  const result = requireObject(input.result, "result");
  const data = requireObject(result.data, "result.data");
  const parameters = isPlainObject(result.parameters) ? result.parameters : {};
  const method = kind === "indexing" ? "webmaster_indexing_history" : "webmaster_in_search_history";
  const base = webmasterBase(input, method, result);
  const observedAt = normalizeInstant(result.fetched_at ?? input.collectedAt ?? nowIso(), "result.fetched_at");
  const healthRows = [];

  if (kind === "indexing") {
    const indicators = requireObject(data.indicators, "result.data.indicators");
    for (const key of Object.keys(indicators).sort()) {
      if (!INDEXING_SERIES.has(key)) throw new ValidationError("result.data.indicators: unknown indexing series.");
      const series = assertArray(indicators[key], `result.data.indicators.${key}`);
      for (const [index, point] of series.entries()) {
        const item = requireObject(point, `result.data.indicators.${key}[${index}]`);
        const value = integerValue(item.value, `result.data.indicators.${key}[${index}].value`, {required: true});
        healthRows.push({
          row_key: `indexing:${key}:${index}`,
          observed_at: observedAt,
          scope: "SITE",
          metric: `indexing:${key}`,
          status: null,
          severity: null,
          stat_date: datePart(item.date, `result.data.indicators.${key}[${index}].date`),
          value_num: value.num,
          value_text: value.text,
          evidence_ref: base.evidenceRef,
        });
      }
    }
  } else {
    const history = assertArray(data.history, "result.data.history");
    for (const [index, point] of history.entries()) {
      const item = requireObject(point, `result.data.history[${index}]`);
      const value = integerValue(item.value, `result.data.history[${index}].value`, {required: true});
      healthRows.push({
        row_key: `pages:${index}`,
        observed_at: observedAt,
        scope: "SITE",
        metric: "pages_in_search",
        status: null,
        severity: null,
        stat_date: datePart(item.date, `result.data.history[${index}].date`),
        value_num: value.num,
        value_text: value.text,
        evidence_ref: base.evidenceRef,
      });
    }
  }

  return {
    spec: {
      ...base,
      status: healthRows.length ? "SUCCESS" : "EMPTY",
      errorCode: null,
      countNum: healthRows.length,
      returnedCount: healthRows.length,
      offset: null,
      limitValue: null,
      nextOffset: null,
      completeness: canonicalJson({points: healthRows.length}),
      comparisonScope: compareScope({
        kind: `webmaster_${kind}`,
        from_date: assertOptionalCalendarDate(parameters.date_from, "request.date_from"),
        to_date: assertOptionalCalendarDate(parameters.date_to, "request.date_to"),
      }),
      params: {
        date_from: assertOptionalCalendarDate(parameters.date_from, "request.date_from"),
        date_to: assertOptionalCalendarDate(parameters.date_to, "request.date_to"),
      },
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: healthRows.length === 0,
    },
    rows: {health: healthRows},
  };
}

export function buildWebmasterError(input) {
  const method = assertText(input.method ?? "summary", "method", {max: 60});
  if (!WEBMASTER_METHODS.has(method)) {
    throw new ValidationError("method: unsupported Webmaster method.");
  }
  const base = webmasterBase(input, method);
  const httpStatus = integerValue(input.httpStatus, "http_status", {required: true}).num;
  const errorCode = errorCodeValue(input.errorCode);
  const status =
    [401, 403, 429].includes(httpStatus) || ["ACCESS_FORBIDDEN", "TOO_MANY_REQUESTS_ERROR"].includes(errorCode)
      ? "BLOCKED"
      : "ERROR";
  return {
    spec: {
      ...base,
      status,
      errorCode,
      countNum: null,
      returnedCount: 0,
      offset: null,
      limitValue: null,
      nextOffset: null,
      // HTTP body/message is deliberately not stored.
      completeness: canonicalJson({http_status: httpStatus, retried: false}),
      comparisonScope: compareScope({kind: `webmaster_${method}`}),
      params: {},
      dataCutoffDate: null,
      dataFreshness: null,
      asOf: null,
      foundText: null,
      emptyConfirmed: false,
    },
    rows: {},
  };
}

// ---------------------------------------------------------------------------
// Transactional persistence and idempotency
// ---------------------------------------------------------------------------

function validateRun(db, siteId, runId) {
  const row = db.prepare("SELECT site_id FROM runs WHERE run_id = ?").get(runId);
  if (!row) throw new ValidationError("run_id is not registered.");
  if (row.site_id !== siteId) throw new IsolationError("run_id belongs to another site.");
}

function assertWebmasterIdentity(db, spec) {
  if (spec.source !== "webmaster") return;
  const site = getSite(db, spec.siteId);
  if (!site?.webmaster_host_id) {
    throw new ValidationError(
      "site has no registered webmaster_host_id; register it with site-add --host-id before importing Webmaster data.",
    );
  }
  if (!spec.webmasterHostId) {
    throw new ValidationError(
      "Webmaster host_id is missing; provide the verified host_id in site registration or --host-id.",
    );
  }
  const registeredHost = normalizeWebmasterHostId(site.webmaster_host_id).hostId;
  if (spec.webmasterHostId !== registeredHost) {
    throw new IsolationError("Webmaster host_id does not match the registered site host.");
  }
}

function payloadFingerprint(spec, rows) {
  // collected_at of the first import is kept; it is provenance, not content.
  const {collectedAt, ...stable} = spec;
  return sha256(canonicalJson({...stable, rows}));
}

function saveCall(db, built, clock = Date.now) {
  const {spec, rows} = built;
  validateRun(db, spec.siteId, spec.runId);
  assertWebmasterIdentity(db, spec);
  if (!CALL_STATUSES.has(spec.status)) throw new ValidationError("status: unsupported call status.");
  const fingerprint = payloadFingerprint(spec, rows);

  return withTransaction(db, () => {
    const existing = db
      .prepare("SELECT site_id, status, payload_hash FROM source_calls WHERE call_id = ?")
      .get(spec.callId);
    if (existing) {
      if (existing.site_id !== spec.siteId) {
        throw new IsolationError("call_id belongs to another site.");
      }
      if (existing.payload_hash === fingerprint) {
        return {imported: false, duplicate: true, callId: spec.callId, status: existing.status, counts: {}};
      }
      throw new ImportConflictError(
        "call_id already exists with different normalized content; use a new call_id for a revision.",
        {callId: spec.callId},
      );
    }

    let keywordId = null;
    if (spec.keyword) {
      const keyword = ensureKeyword(db, spec.siteId, spec.keyword.phrase, clock);
      keywordId = keyword.keyword_id;
    }
    if ((rows.demand?.length ?? 0) > 0 && !keywordId) {
      throw new ValidationError("keyword is required for demand observations.");
    }

    db.prepare(
      `INSERT INTO source_calls (
        call_id, site_id, run_id, keyword_id, source, method, collected_at, status, error_code,
        count, returned_count, offset, limit_value, next_offset, completeness, comparison_scope,
        params_json, data_cutoff_date, data_freshness, as_of, found_text, empty_confirmed,
        evidence_ref, payload_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      spec.callId,
      spec.siteId,
      spec.runId,
      keywordId,
      spec.source,
      spec.method,
      spec.collectedAt,
      spec.status,
      spec.errorCode,
      spec.countNum,
      spec.returnedCount,
      spec.offset,
      spec.limitValue,
      spec.nextOffset,
      spec.completeness,
      spec.comparisonScope,
      canonicalJson(spec.params ?? {}),
      spec.dataCutoffDate,
      spec.dataFreshness,
      spec.asOf,
      spec.foundText,
      spec.emptyConfirmed ? 1 : 0,
      spec.evidenceRef,
      fingerprint,
    );

    const counts = {demand: 0, serp: 0, daily: 0, health: 0};
    if (rows.demand) {
      const insert = db.prepare(
        `INSERT INTO demand_observations (
          row_key, site_id, call_id, keyword_id, metric, match_type, subject, region_id,
          region_scope, device_scope, date_from, date_to, stat_date, as_of, value_num,
          value_text, unit, evidence_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows.demand) {
        insert.run(
          row.row_key,
          spec.siteId,
          spec.callId,
          keywordId,
          row.metric,
          row.match_type,
          row.subject,
          row.region_id,
          canonicalJson(row.region_scope),
          canonicalJson(row.device_scope),
          row.date_from,
          row.date_to,
          row.stat_date,
          row.as_of,
          row.value_num,
          row.value_text,
          row.unit,
          row.evidence_ref,
        );
        counts.demand++;
      }
    }
    if (rows.serp) {
      const insert = db.prepare(
        `INSERT INTO serp_results (
          row_key, site_id, call_id, keyword_id, position, page, url, domain, title,
          confirmed_empty, evidence_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows.serp) {
        insert.run(
          row.row_key,
          spec.siteId,
          spec.callId,
          keywordId,
          row.position,
          row.page,
          row.url,
          row.domain,
          row.title,
          row.confirmed_empty,
          spec.evidenceRef,
        );
        counts.serp++;
      }
    }
    if (rows.daily) {
      const insert = db.prepare(
        `INSERT INTO webmaster_daily (
          row_key, site_id, call_id, indicator, text_value, stat_date, metric_field,
          device_scope, region_scope, placement, offset_value, limit_value, value_num, evidence_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows.daily) {
        insert.run(
          row.row_key,
          spec.siteId,
          spec.callId,
          row.indicator,
          row.text_value,
          row.stat_date,
          row.metric_field,
          canonicalJson(row.device_scope),
          canonicalJson(row.region_scope),
          row.placement,
          row.offset_value,
          row.limit_value,
          row.value_num,
          row.evidence_ref,
        );
        counts.daily++;
      }
    }
    if (rows.health) {
      const insert = db.prepare(
        `INSERT INTO site_health (
          row_key, site_id, call_id, observed_at, scope, metric, status, severity,
          stat_date, value_num, value_text, evidence_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows.health) {
        insert.run(
          row.row_key,
          spec.siteId,
          spec.callId,
          row.observed_at,
          row.scope,
          row.metric,
          row.status,
          row.severity,
          row.stat_date,
          row.value_num,
          row.value_text,
          row.evidence_ref,
        );
        counts.health++;
      }
    }
    return {imported: true, duplicate: false, callId: spec.callId, status: spec.status, counts};
  });
}

const BUILDERS = {
  wordstat_top: buildWordstatTop,
  wordstat_dynamics: buildWordstatDynamics,
  wordstat_regions: buildWordstatRegions,
  search_sync: buildSearchSync,
  search_deferred: buildSearchDeferred,
  search_error: buildSearchError,
  wordstat_error: buildWordstatError,
  webmaster_analytics: buildWebmasterAnalytics,
  webmaster_diagnostics: buildWebmasterDiagnostics,
  webmaster_indexing: input => buildWebmasterHistory(input, "indexing"),
  webmaster_in_search: input => buildWebmasterHistory(input, "in_search"),
  webmaster_error: buildWebmasterError,
};

export const IMPORT_KINDS = Object.freeze(Object.keys(BUILDERS));

export function importByKind(db, kind, input, {clock = Date.now} = {}) {
  if (!Object.hasOwn(BUILDERS, kind)) {
    throw new ValidationError(`kind: expected one of ${IMPORT_KINDS.join(", ")}.`);
  }
  return saveCall(db, BUILDERS[kind](input), clock);
}

// ---------------------------------------------------------------------------
// Reading and comparison
// ---------------------------------------------------------------------------

function mapCall(row) {
  if (!row) return null;
  return {
    call_id: row.call_id,
    site_id: row.site_id,
    run_id: row.run_id,
    keyword_id: row.keyword_id,
    source: row.source,
    method: row.method,
    collected_at: row.collected_at,
    status: row.status,
    error_code: row.error_code,
    count: row.count,
    returned_count: row.returned_count,
    offset: row.offset,
    limit_value: row.limit_value,
    next_offset: row.next_offset,
    completeness: row.completeness,
    comparison_scope: row.comparison_scope,
    params: JSON.parse(row.params_json),
    data_cutoff_date: row.data_cutoff_date,
    data_freshness: row.data_freshness,
    as_of: row.as_of,
    found_text: row.found_text,
    empty_confirmed: row.empty_confirmed === 1,
    evidence_ref: row.evidence_ref,
  };
}

export function getCall(db, {siteId, callId}) {
  const site = assertSiteId(siteId);
  const id = assertCallId(callId);
  return mapCall(
    db.prepare("SELECT * FROM source_calls WHERE site_id = ? AND call_id = ?").get(site, id),
  );
}

export function listCalls(db, {siteId, limit = 50} = {}) {
  const site = assertSiteId(siteId);
  const safeLimit = integerValue(limit, "limit", {required: true}).num;
  if (safeLimit < 1 || safeLimit > 500) throw new ValidationError("limit: expected 1..500.");
  return db
    .prepare("SELECT * FROM source_calls WHERE site_id = ? ORDER BY collected_at DESC LIMIT ?")
    .all(site, safeLimit)
    .map(mapCall);
}

export function latestDemand(db, {siteId, keyword, limit = 20000} = {}) {
  const site = assertSiteId(siteId);
  const {phrase, normalizedKey} = normalizeKeyword(keyword);
  const safeLimit = integerValue(limit, "limit", {required: true}).num;
  if (safeLimit === null || safeLimit < 1 || safeLimit > 50000) {
    throw new ValidationError("limit: expected 1..50000.");
  }
  const keywordRowValue = db
    .prepare("SELECT * FROM keywords WHERE site_id = ? AND normalized_key = ?")
    .get(site, normalizedKey);
  if (!keywordRowValue) {
    return {
      site_id: site,
      keyword: {phrase, keyword_id: null},
      observations: 0,
      latest_count: 0,
      truncated_output: false,
      latest: [],
    };
  }
  // No SQL LIMIT before deduplication: every measurement scope must be seen.
  const rows = db
    .prepare(
      `SELECT o.*, c.method AS call_method, c.collected_at AS call_collected_at,
              c.status AS call_status, c.comparison_scope AS call_scope
       FROM demand_observations o
       JOIN source_calls c ON c.site_id = o.site_id AND c.call_id = o.call_id
       WHERE o.site_id = ? AND o.keyword_id = ?
       ORDER BY c.collected_at DESC, o.observation_id DESC`,
    )
    .all(site, keywordRowValue.keyword_id);

  const full = [];
  const seen = new Set();
  for (const row of rows) {
    const regionScope = JSON.parse(row.region_scope);
    const deviceScope = JSON.parse(row.device_scope);
    const key = canonicalJson({
      method: row.call_method,
      scope: row.call_scope,
      metric: row.metric,
      match_type: row.match_type,
      subject: row.subject,
      region_id: row.region_id,
      region_scope: regionScope,
      device_scope: deviceScope,
      date_from: row.date_from,
      date_to: row.date_to,
      stat_date: row.stat_date,
      unit: row.unit,
    });
    if (seen.has(key)) continue;
    seen.add(key);
    full.push({
      measurement_key: key,
      metric: row.metric,
      match_type: row.match_type,
      subject: row.subject,
      region_id: row.region_id,
      region_scope: regionScope,
      device_scope: deviceScope,
      date_from: row.date_from,
      date_to: row.date_to,
      stat_date: row.stat_date,
      as_of: row.as_of,
      value_num: row.value_num,
      value_text: row.value_text,
      unit: row.unit,
      call_id: row.call_id,
      call_method: row.call_method,
      call_status: row.call_status,
      collected_at: row.call_collected_at,
      evidence_ref: row.evidence_ref,
    });
  }
  return {
    site_id: site,
    keyword: {phrase: keywordRowValue.phrase, keyword_id: keywordRowValue.keyword_id},
    observations: rows.length,
    latest_count: full.length,
    truncated_output: full.length > safeLimit,
    latest: full.slice(0, safeLimit),
  };
}

function callRows(db, siteId, callId) {
  return {
    demand: db
      .prepare("SELECT * FROM demand_observations WHERE site_id = ? AND call_id = ? ORDER BY observation_id")
      .all(siteId, callId),
    serp: db.prepare("SELECT * FROM serp_results WHERE site_id = ? AND call_id = ? ORDER BY position").all(siteId, callId),
    daily: db.prepare("SELECT * FROM webmaster_daily WHERE site_id = ? AND call_id = ? ORDER BY row_key").all(siteId, callId),
    health: db.prepare("SELECT * FROM site_health WHERE site_id = ? AND call_id = ? ORDER BY row_key").all(siteId, callId),
  };
}

function numeric(value, text) {
  if (value !== null) return {value, text: null};
  if (text !== null) return {value: text, text};
  return {value: null, text: null};
}

function sameValue(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

function compareUnits(call, rows) {
  const units = new Map();
  if (call.method === "top_requests" || call.method === "dynamics" || call.method === "regions_distribution") {
    for (const row of rows.demand) {
      const key = `${row.metric}|${row.match_type}|${row.subject ?? ""}|${row.region_id ?? ""}|${row.stat_date ?? ""}|${row.unit ?? ""}`;
      units.set(key, {
        key,
        metric: row.metric,
        subject: row.subject,
        region_id: row.region_id,
        stat_date: row.stat_date,
        ...numeric(row.value_num, row.value_text),
        unit: row.unit,
      });
    }
  } else if (call.method === "search_sync") {
    for (const row of rows.serp) {
      units.set(`URL|${row.url}`, {
        key: `URL|${row.url}`,
        metric: "SERP_POSITION",
        subject: row.url,
        value: row.position,
        text: null,
        unit: "position_in_response",
      });
    }
  } else if (call.method === "webmaster_analytics") {
    for (const row of rows.daily) {
      const key = `${row.indicator}|${row.text_value}|${row.stat_date}|${row.metric_field}|${row.offset_value}`;
      units.set(key, {
        key,
        metric: `${row.indicator}:${row.metric_field}`,
        subject: row.text_value,
        stat_date: row.stat_date,
        value: row.value_num,
        text: null,
        unit: row.metric_field,
      });
    }
  } else if (call.method === "webmaster_diagnostics" || call.method.startsWith("webmaster_")) {
    for (const row of rows.health) {
      units.set(`CHECK|${row.metric}|${row.stat_date ?? ""}`, {
        key: `CHECK|${row.metric}|${row.stat_date ?? ""}`,
        metric: row.metric,
        subject: row.metric,
        stat_date: row.stat_date,
        value: row.value_num !== null ? row.value_num : row.status ?? row.value_text,
        text: null,
        unit: "state",
      });
    }
  }
  return units;
}

function completenessFlags(call) {
  try {
    const value = JSON.parse(call.completeness ?? "{}");
    return {
      truncation: value?.results?.truncated === true || value?.associations?.truncated === true || value?.regions?.truncated === true || value?.dynamics?.truncated === true,
      incomplete: value?.incomplete === true,
      snapshotIncomplete: value?.snapshot_complete === false || value?.page_valid === false,
      zeroUnconfirmed: value?.zero_results_unconfirmed === true,
    };
  } catch {
    return {truncation: false, incomplete: false, snapshotIncomplete: false, zeroUnconfirmed: false};
  }
}

export function compareCalls(db, {siteId, baselineCallId, currentCallId}) {
  const site = assertSiteId(siteId);
  const baseline = getCall(db, {siteId: site, callId: baselineCallId});
  const current = getCall(db, {siteId: site, callId: currentCallId});
  if (!baseline || !current) throw new ValidationError("both calls must exist for this site.");

  const reasons = [];
  if (baseline.source !== current.source || baseline.method !== current.method) reasons.push("DIFFERENT_METHOD");
  if (baseline.comparison_scope !== current.comparison_scope) reasons.push("DIFFERENT_SCOPE");
  if ((baseline.keyword_id ?? null) !== (current.keyword_id ?? null)) reasons.push("DIFFERENT_KEYWORD");

  let status = "COMPARABLE";
  if (reasons.length) status = "NOT_COMPARABLE";
  if (UNAVAILABLE_CALL_STATUSES.has(baseline.status)) {
    status = baseline.error_code === "HOST_NOT_LOADED" ? "BASELINE_PENDING" : "BASELINE_UNAVAILABLE";
    reasons.push(baseline.error_code ?? baseline.status);
  }
  if (UNAVAILABLE_CALL_STATUSES.has(current.status)) {
    status = "CURRENT_UNAVAILABLE";
    reasons.push(current.error_code ?? current.status);
  }
  if (baseline.source === "search" || current.source === "search") {
    if (baseline.status === "SUBMITTED" || current.status === "SUBMITTED") {
      status = "CURRENT_UNAVAILABLE";
      reasons.push("DEFERRED_NOT_COLLECTED");
    }
  }

  const canCompare = status === "COMPARABLE";
  const baselineRows = callRows(db, site, baseline.call_id);
  const currentRows = callRows(db, site, current.call_id);
  const baselineUnits = canCompare ? compareUnits(baseline, baselineRows) : new Map();
  const currentUnits = canCompare ? compareUnits(current, currentRows) : new Map();

  const units = canCompare
    ? [...new Set([...baselineUnits.keys(), ...currentUnits.keys()])].sort().map(key => {
        const a = baselineUnits.get(key) ?? null;
        const b = currentUnits.get(key) ?? null;
        const both = a && b;
        const delta =
          both && typeof a.value === "number" && typeof b.value === "number" ? b.value - a.value : null;
        return {
          key,
          metric: b?.metric ?? a?.metric,
          subject: b?.subject ?? a?.subject,
          stat_date: b?.stat_date ?? a?.stat_date,
          baseline: a,
          current: b,
          delta,
          changed: both ? !sameValue(a.value, b.value) : null,
          missing_in_baseline: !a,
          missing_in_current: !b,
        };
      })
    : [];

  const flagsA = completenessFlags(baseline);
  const flagsB = completenessFlags(current);
  const partial = canCompare
    ? baseline.status === "PARTIAL" ||
      current.status === "PARTIAL" ||
      flagsA.truncation ||
      flagsB.truncation ||
      flagsA.incomplete ||
      flagsB.incomplete ||
      flagsA.snapshotIncomplete ||
      flagsB.snapshotIncomplete ||
      flagsA.zeroUnconfirmed ||
      flagsB.zeroUnconfirmed
    : false;

  const summary = canCompare
    ? {
        not_computed: false,
        baseline_units: baselineUnits.size,
        current_units: currentUnits.size,
        compared: units.filter(unit => unit.baseline && unit.current).length,
        changed: units.filter(unit => unit.changed === true).length,
        missing_in_baseline: units.filter(unit => unit.missing_in_baseline).length,
        missing_in_current: units.filter(unit => unit.missing_in_current).length,
      }
    : {not_computed: true};

  return {
    site_id: site,
    status,
    comparable: canCompare,
    partial,
    reasons,
    baseline: baselineSummary(baseline),
    current: currentSummary(current),
    freshness: {
      baseline: {status: baseline.data_freshness, cutoff_date: baseline.data_cutoff_date, as_of: baseline.as_of},
      current: {status: current.data_freshness, cutoff_date: current.data_cutoff_date, as_of: current.as_of},
      stale: [baseline.data_freshness, current.data_freshness].some(value =>
        ["LIMITED_AFTER_CUTOFF", "UNKNOWN", "INVALID_CONFIGURATION"].includes(value),
      ),
    },
    empty: canCompare && baseline.status === "EMPTY" && current.status === "EMPTY",
    summary,
    units,
    note: canCompare
      ? "Comparison is descriptive only: it does not prove that a site change caused the difference. " +
        "Missing values stay null and are not replaced with zero."
      : "Comparison was not computed because the calls are not comparable or one side is unavailable. " +
        "Inspect the call summaries instead; no delta or changed count is produced.",
  };
}

function baselineSummary(call) {
  return {
    call_id: call.call_id,
    method: call.method,
    status: call.status,
    error_code: call.error_code,
    collected_at: call.collected_at,
    empty_confirmed: call.empty_confirmed,
  };
}

function currentSummary(call) {
  return baselineSummary(call);
}

export function baselineStatus(db, {siteId} = {}) {
  const site = assertSiteId(siteId);
  const latest = db
    .prepare("SELECT * FROM source_calls WHERE site_id = ? AND source = 'webmaster' ORDER BY collected_at DESC, rowid DESC LIMIT 1")
    .get(site);
  const dailyRows = db.prepare("SELECT COUNT(*) AS count FROM webmaster_daily WHERE site_id = ?").get(site).count;
  const numericRows = db
    .prepare("SELECT COUNT(*) AS count FROM webmaster_daily WHERE site_id = ? AND value_num IS NOT NULL")
    .get(site).count;
  const healthRows = db.prepare("SELECT COUNT(*) AS count FROM site_health WHERE site_id = ?").get(site).count;
  const diagnosticsCalls = db
    .prepare("SELECT COUNT(*) AS count FROM source_calls WHERE site_id = ? AND method = 'webmaster_diagnostics' AND status IN ('SUCCESS', 'PARTIAL', 'EMPTY')")
    .get(site).count;
  const diagnosticsHealthRows = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM site_health h
       JOIN source_calls c ON c.site_id = h.site_id AND c.call_id = h.call_id
       WHERE h.site_id = ? AND c.method = 'webmaster_diagnostics'`,
    )
    .get(site).count;
  const latestAnalytics = db
    .prepare("SELECT * FROM source_calls WHERE site_id = ? AND method = 'webmaster_analytics' ORDER BY collected_at DESC, rowid DESC LIMIT 1")
    .get(site);
  const latestNumeric = db
    .prepare(
      `SELECT d.call_id, c.collected_at
       FROM webmaster_daily d
       JOIN source_calls c ON c.site_id = d.site_id AND c.call_id = d.call_id
       WHERE d.site_id = ? AND d.value_num IS NOT NULL
       ORDER BY c.collected_at DESC, d.row_key DESC
       LIMIT 1`,
    )
    .get(site);

  const diagnostics = {
    available: diagnosticsCalls > 0,
    calls: diagnosticsCalls,
    health_rows: diagnosticsHealthRows,
  };
  const emptySelection = {
    confirmed: latestAnalytics?.status === "EMPTY",
    call_id: latestAnalytics?.call_id ?? null,
  };
  const currentCall = latest
    ? {
        call_id: latest.call_id,
        method: latest.method,
        status: latest.status,
        error_code: latest.error_code,
        collected_at: latest.collected_at,
      }
    : null;
  const numericBaseline = {
    available: numericRows > 0,
    rows: numericRows,
    call_id: latestNumeric?.call_id ?? null,
    collected_at: latestNumeric?.collected_at ?? null,
  };

  const base = {
    site_id: site,
    daily_rows: dailyRows,
    health_rows: healthRows,
    numeric_rows: numericRows,
    numeric_baseline: numericBaseline,
    diagnostics,
    empty_selection: emptySelection,
    current_call: currentCall,
  };

  if (!latest) {
    return {...base, status: "BASELINE_PENDING", reason: "NO_WEBMASTER_CALLS"};
  }

  const currentUnavailable = UNAVAILABLE_CALL_STATUSES.has(latest.status);

  // Diagnostics, a confirmed empty selection or a successful call with no
  // numeric values never prove that a KPI baseline exists. Only numeric daily
  // observations do; earlier metrics stay available when the latest call fails.
  if (numericRows > 0) {
    return {
      ...base,
      status: "BASELINE_READY",
      reason: currentUnavailable ? "NUMERIC_BASELINE_PRESENT_CURRENT_UNAVAILABLE" : "NUMERIC_BASELINE_PRESENT",
      call_id: latest.call_id,
      current_unavailable: currentUnavailable,
      note:
        "Numeric baseline exists from earlier successful observations. Current source availability is reported " +
        "separately and does not remove the stored baseline.",
    };
  }

  let reason = "NO_METRICS";
  if (latest.status === "ERROR" && latest.error_code === "HOST_NOT_LOADED") reason = "HOST_NOT_LOADED";
  else if (currentUnavailable) reason = latest.error_code ?? latest.status;
  else if (latest.status === "EMPTY") reason = "CONFIRMED_EMPTY_SELECTION";
  else if (diagnostics.available) reason = "DIAGNOSTICS_ONLY";
  else if (dailyRows > 0) reason = "NO_NUMERIC_VALUES";

  return {
    ...base,
    status: "BASELINE_PENDING",
    reason,
    call_id: latest.call_id,
    current_unavailable: currentUnavailable,
    note:
      "Diagnostics availability, a confirmed empty selection and source errors are not a numeric KPI baseline. " +
      "No zero metrics are invented.",
  };
}

// ---------------------------------------------------------------------------
// Decisions and changes
// ---------------------------------------------------------------------------

function parseStatusHistory(value) {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function journalConflict(label, id) {
  return new StorageError(
    `${label} ${id} already exists with different content; use a status transition or a new linked revision.`,
    {code: "JOURNAL_CONFLICT", id},
  );
}

export function recordDecision(db, {siteId, decisionId, runId = null, subject, evidenceRefs = [], action, reason = null, status = "PROPOSED", clock = Date.now} = {}) {
  const site = assertSiteId(siteId);
  assertSite(db, site);
  const id = assertIdentifier(decisionId, "decision_id", CALL_ID_PATTERN, {max: 128});
  if (!DECISION_STATUSES.has(status)) throw new ValidationError("status: unsupported decision status.");
  const cleanSubject = assertNoSecrets(assertText(subject, "subject", {max: 400}), "subject");
  const cleanAction = assertNoSecrets(assertText(action, "action", {max: 1000}), "action");
  const cleanReason = assertNoSecrets(assertOptionalText(reason, "reason", {max: 1000}), "reason");
  assertArray(evidenceRefs, "evidence_refs");
  const refs = evidenceRefs.map(ref => sanitizeEvidenceRef(ref)).filter(Boolean);
  const refsJson = canonicalJson(refs);
  if (runId !== null) validateRun(db, site, runId);

  const existing = db.prepare("SELECT * FROM decisions WHERE decision_id = ?").get(id);
  if (existing) {
    if (existing.site_id !== site) throw new IsolationError("decision_id belongs to another site.");
    if (
      String(existing.run_id ?? "") !== String(runId ?? "") ||
      existing.subject !== cleanSubject ||
      existing.action !== cleanAction ||
      existing.evidence_refs_json !== refsJson
    ) {
      throw journalConflict("decision", id);
    }
    if (existing.status === status) {
      if ((existing.reason ?? null) !== cleanReason) throw journalConflict("decision", id);
      return {
        created: false,
        updated: false,
        decision_id: id,
        status,
        status_history: parseStatusHistory(existing.status_history),
      };
    }
    const allowed = DECISION_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(status)) {
      throw new ValidationError(`status transition ${existing.status} -> ${status} is not allowed.`);
    }
    const history = parseStatusHistory(existing.status_history);
    if (history.length === 0) history.push({status: existing.status, at: existing.created_at});
    const at = nowIso(clock);
    history.push({status, at, reason: cleanReason});
    db.prepare("UPDATE decisions SET status = ?, reason = ?, status_history = ? WHERE site_id = ? AND decision_id = ?").run(
      status,
      cleanReason ?? existing.reason,
      canonicalJson(history),
      site,
      id,
    );
    return {created: false, updated: true, transition: true, decision_id: id, status, status_history: history};
  }

  const at = nowIso(clock);
  const history = [{status, at, reason: cleanReason}];
  db.prepare(
    `INSERT INTO decisions
     (decision_id, site_id, run_id, subject, evidence_refs_json, action, reason, status, created_at, status_history)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, site, runId, cleanSubject, refsJson, cleanAction, cleanReason, status, at, canonicalJson(history));
  return {created: true, updated: false, decision_id: id, status, status_history: history};
}

export function recordChange(db, {siteId, changeId, status = "PLANNED", urls = [], summary, commitRef = null, prRef = null, releaseRef = null, hypothesis = null, targetKpi = null, plannedAt = null, publishedAt = null, revertedAt = null, clock = Date.now} = {}) {
  const site = assertSiteId(siteId);
  assertSite(db, site);
  const id = assertIdentifier(changeId, "change_id", CALL_ID_PATTERN, {max: 128});
  if (!CHANGE_STATUSES.has(status)) throw new ValidationError("status: unsupported change status.");
  const cleanSummary = assertNoSecrets(assertText(summary, "summary", {max: 1000}), "summary");
  assertArray(urls, "urls");
  const cleanUrls = urls.map(url => sanitizeUrl(url, "urls[]"));
  const cleanCommit = assertNoSecrets(assertOptionalText(commitRef, "commit_ref", {max: 200}), "commit_ref");
  const cleanPr = assertNoSecrets(assertOptionalText(prRef, "pr_ref", {max: 200}), "pr_ref");
  const cleanRelease = assertNoSecrets(assertOptionalText(releaseRef, "release_ref", {max: 200}), "release_ref");
  const cleanHypothesis = assertNoSecrets(assertOptionalText(hypothesis, "hypothesis", {max: 1000}), "hypothesis");
  const cleanKpi = assertNoSecrets(assertOptionalText(targetKpi, "target_kpi", {max: 400}), "target_kpi");
  const cleanPlanned = plannedAt === null ? null : normalizeInstant(plannedAt, "planned_at");
  const cleanPublished = publishedAt === null ? null : normalizeInstant(publishedAt, "published_at");
  const cleanReverted = revertedAt === null ? null : normalizeInstant(revertedAt, "reverted_at");

  const existing = db.prepare("SELECT * FROM changes WHERE change_id = ?").get(id);
  if (existing) {
    if (existing.site_id !== site) throw new IsolationError("change_id belongs to another site.");
    const existingUrls = JSON.parse(existing.urls_json);
    const nextUrls = cleanUrls.length ? cleanUrls : existingUrls;
    const nextHypothesis = cleanHypothesis ?? existing.hypothesis;
    const nextKpi = cleanKpi ?? existing.target_kpi;
    const nextPlanned = cleanPlanned ?? existing.planned_at;
    const identity = canonicalJson({
      urls: nextUrls,
      summary: cleanSummary,
      hypothesis: nextHypothesis,
      target_kpi: nextKpi,
      planned_at: nextPlanned,
    });
    const existingIdentity = canonicalJson({
      urls: existingUrls,
      summary: existing.summary,
      hypothesis: existing.hypothesis,
      target_kpi: existing.target_kpi,
      planned_at: existing.planned_at,
    });
    if (identity !== existingIdentity) throw journalConflict("change", id);

    const at = nowIso(clock);
    const nextPublished = cleanPublished ?? existing.published_at ?? (status === "PUBLISHED" ? at : null);
    const nextReverted = cleanReverted ?? existing.reverted_at ?? (status === "REVERTED" ? at : null);
    const nextCommit = cleanCommit ?? existing.commit_ref;
    const nextPr = cleanPr ?? existing.pr_ref;
    const nextRelease = cleanRelease ?? existing.release_ref;
    const sameContent =
      existing.status === status &&
      existing.commit_ref === nextCommit &&
      existing.pr_ref === nextPr &&
      existing.release_ref === nextRelease &&
      existing.published_at === nextPublished &&
      existing.reverted_at === nextReverted;

    if (sameContent) {
      return {
        created: false,
        updated: false,
        change_id: id,
        status,
        status_history: parseStatusHistory(existing.status_history),
      };
    }
    if (existing.status !== status) {
      const allowed = CHANGE_TRANSITIONS[existing.status] ?? [];
      if (!allowed.includes(status)) {
        throw new ValidationError(`status transition ${existing.status} -> ${status} is not allowed.`);
      }
    } else if (
      existing.commit_ref !== nextCommit ||
      existing.pr_ref !== nextPr ||
      existing.release_ref !== nextRelease ||
      existing.published_at !== nextPublished ||
      existing.reverted_at !== nextReverted
    ) {
      throw journalConflict("change", id);
    }

    const history = parseStatusHistory(existing.status_history);
    if (history.length === 0) history.push({status: existing.status, at: existing.created_at});
    if (existing.status !== status) {
      history.push({
        status,
        at,
        published_at: nextPublished,
        reverted_at: nextReverted,
        commit_ref: nextCommit,
        pr_ref: nextPr,
        release_ref: nextRelease,
      });
    }
    db.prepare(
      `UPDATE changes
       SET status = ?, urls_json = ?, summary = ?, commit_ref = ?, pr_ref = ?, release_ref = ?,
           hypothesis = ?, target_kpi = ?, planned_at = ?, published_at = ?, reverted_at = ?, status_history = ?
       WHERE site_id = ? AND change_id = ?`,
    ).run(
      status,
      canonicalJson(nextUrls),
      cleanSummary,
      nextCommit,
      nextPr,
      nextRelease,
      nextHypothesis,
      nextKpi,
      nextPlanned,
      nextPublished,
      nextReverted,
      canonicalJson(history),
      site,
      id,
    );
    return {
      created: false,
      updated: true,
      transition: existing.status !== status,
      change_id: id,
      status,
      status_history: history,
    };
  }

  const at = nowIso(clock);
  const initialPublished = cleanPublished ?? (status === "PUBLISHED" ? at : null);
  const initialReverted = cleanReverted ?? (status === "REVERTED" ? at : null);
  const history = [{status, at, published_at: initialPublished, reverted_at: initialReverted}];
  db.prepare(
    `INSERT INTO changes
     (change_id, site_id, status, urls_json, summary, commit_ref, pr_ref, release_ref,
      hypothesis, target_kpi, planned_at, published_at, reverted_at, created_at, status_history)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    site,
    status,
    canonicalJson(cleanUrls),
    cleanSummary,
    cleanCommit,
    cleanPr,
    cleanRelease,
    cleanHypothesis,
    cleanKpi,
    cleanPlanned,
    initialPublished,
    initialReverted,
    at,
    canonicalJson(history),
  );
  return {created: true, updated: false, change_id: id, status, status_history: history};
}

export function listDecisions(db, {siteId} = {}) {
  const site = assertSiteId(siteId);
  return db
    .prepare("SELECT * FROM decisions WHERE site_id = ? ORDER BY created_at, decision_id")
    .all(site)
    .map(row => ({
      ...row,
      evidence_refs: JSON.parse(row.evidence_refs_json),
      status_history: parseStatusHistory(row.status_history),
    }));
}

export function listChanges(db, {siteId} = {}) {
  const site = assertSiteId(siteId);
  return db
    .prepare("SELECT * FROM changes WHERE site_id = ? ORDER BY created_at, change_id")
    .all(site)
    .map(row => ({
      ...row,
      urls: JSON.parse(row.urls_json),
      status_history: parseStatusHistory(row.status_history),
    }));
}

export function storageSummary(db) {
  const count = table => Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
  return {
    sites: count("sites"),
    runs: count("runs"),
    source_calls: count("source_calls"),
    demand_observations: count("demand_observations"),
    serp_results: count("serp_results"),
    webmaster_daily: count("webmaster_daily"),
    site_health: count("site_health"),
    changes: count("changes"),
    decisions: count("decisions"),
  };
}
