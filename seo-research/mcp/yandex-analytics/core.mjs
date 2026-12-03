// Core Yandex API logic shared by the MCP entry point and fixture tests.
//
// Design rules:
// - every fetch goes through one request layer with a process-local attempt budget;
// - 401/403/429 pause the source for the rest of the process run;
// - temporary 5xx/network failures retry only for non-paid calls;
// - paid Wordstat/Search API calls never retry blindly and require an explicit local budget;
// - responses are validated by shape and type, and missing values stay null.

import {createBudget, positiveInteger} from "./budget.mjs";
import {SourceError, errorDetails, redactSecrets, safeErrorMessage} from "./errors.mjs";

export const MAX_ITEMS_IN_RESPONSE = 300;
export const SEARCH_MAX_QUERIES_PER_SUBMIT = 50;
export const SEARCH_MAX_RESULTS_PER_QUERY = 250;
export const SEARCH_DEFERRED_MIN_WAIT_MS = 5 * 60 * 1000;
export const SEARCH_DEFERRED_RETENTION_MS = 12 * 60 * 60 * 1000;
export const MIN_REQUEST_INTERVAL_MS = 100;
export const REGIONS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ATTEMPTS_PER_CALL = 6;
export const WORDSTAT_RAW_ALLOWED_PATHS = Object.freeze(["topRequests", "dynamics", "regions", "getRegionsTree"]);
export const WORDSTAT_BILLABLE_PATHS = Object.freeze(["topRequests", "dynamics", "regions"]);
const DAY_MS = 86_400_000;
const DAILY_WINDOW_DAYS = 60;
const PERIOD_UNAVAILABLE = "WORDSTAT_PERIOD_UNAVAILABLE";
const DAILY_WINDOW_ERROR = /^(?:rpc error: code = InvalidArgument desc = )?The from field value is older than 60 days\.?$/i;
// Official Wordstat data limitation known on 2026-11-30. Override with
// WORDSTAT_DATA_CUTOFF_DATE=YYYY-MM-DD, or set it to "off" to mark freshness unknown.
export const DEFAULT_WORDSTAT_DATA_CUTOFF_DATE = "2026-10-07";

export const DEVICE_VALUES = ["DEVICE_ALL", "DEVICE_DESKTOP", "DEVICE_PHONE", "DEVICE_TABLET"];
export const PERIOD_VALUES = ["PERIOD_DAILY", "PERIOD_WEEKLY", "PERIOD_MONTHLY"];
export const REGION_TYPE_VALUES = ["REGION_ALL", "REGION_CITIES", "REGION_REGIONS"];
export const SEARCH_TYPE_VALUES = [
  "SEARCH_TYPE_RU",
  "SEARCH_TYPE_COM",
  "SEARCH_TYPE_TR",
  "SEARCH_TYPE_BE",
  "SEARCH_TYPE_KK",
  "SEARCH_TYPE_UZ",
];
export const SORT_BY_VALUES = ["relevance", "time"];
export const FAMILY_MODE_VALUES = ["FAMILY_MODE_NONE", "FAMILY_MODE_MODERATE", "FAMILY_MODE_STRICT"];
export const L10N_VALUES = [
  "LOCALIZATION_RU",
  "LOCALIZATION_EN",
  "LOCALIZATION_TR",
  "LOCALIZATION_UK",
  "LOCALIZATION_BE",
  "LOCALIZATION_KK",
];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value, label, source = null) {
  if (!isRecord(value)) {
    throw new SourceError(`${label}: unexpected response shape (expected a JSON object).`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  return value;
}

function arrayField(value, field, {source = null, required = false} = {}) {
  if (value === undefined) {
    if (required) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} is missing.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return [];
  }
  if (!Array.isArray(value)) {
    throw new SourceError(`${source ?? "API"}: invalid response: ${field} must be an array.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  return value;
}

// Parses API int64 values. Missing/empty values become null (never 0).
// Values above Number.MAX_SAFE_INTEGER stay exact decimal strings.
export function parseIntegerLike(value, field, {source = null, required = false} = {}) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    if (required) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} is missing.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} must be a non-negative integer.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    if (!Number.isSafeInteger(value)) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} is not representable as a safe integer.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return value;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^\d+$/.test(text)) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} must be a non-negative integer.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : text;
  }
  throw new SourceError(`${source ?? "API"}: invalid response: ${field} has an unsupported type.`, {
    source,
    code: "INVALID_RESPONSE",
  });
}

// Parses API double values. Missing/empty values become null (never 0).
export function parseDecimalLike(value, field, {source = null} = {}) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} must be a finite number.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return value;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} must be a number.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} is not representable.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return parsed;
  }
  throw new SourceError(`${source ?? "API"}: invalid response: ${field} has an unsupported type.`, {
    source,
    code: "INVALID_RESPONSE",
  });
}

function parseDateLike(value, field, {source = null, required = false} = {}) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    if (required) {
      throw new SourceError(`${source ?? "API"}: invalid response: ${field} is missing.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return null;
  }
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new SourceError(`${source ?? "API"}: invalid response: ${field} must be a date string.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  return value;
}

// Only known top-level Wordstat fields and common API error fields may be named.
const RESPONSE_SHAPE_KEYS = new Set(["totalCount", "results", "associations", "error", "message", "code"]);

export function responseShapeSummary(value, {maxKeys = 8} = {}) {
  if (!isRecord(value)) {
    const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    return {kind, key_count: null, unknown_key_count: null, keys: []};
  }
  const allKeys = Object.keys(value);
  const safeKeys = allKeys.filter(key => RESPONSE_SHAPE_KEYS.has(key)).sort();
  return {
    kind: "object",
    key_count: allKeys.length,
    unknown_key_count: allKeys.length - safeKeys.length,
    keys: safeKeys.slice(0, maxKeys),
  };
}

function describeShape(shape) {
  if (shape.kind !== "object") return `top-level value: ${shape.kind}`;
  return `top-level keys: ${shape.keys.length ? shape.keys.join(", ") : "none"}; ` +
    `unknown_key_count: ${shape.unknown_key_count}`;
}

function truncateItems(items, maxItems) {
  const limited = items.slice(0, maxItems);
  return {
    items: limited,
    info: {
      returned_count: limited.length,
      total_count: items.length,
      truncated: limited.length < items.length,
    },
  };
}

function normalizePhraseRow(item, source) {
  const row = requireRecord(item, `${source} result item`, source);
  if (row.phrase !== undefined && typeof row.phrase !== "string") {
    throw new SourceError(`${source}: invalid response: phrase must be a string.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  return {...row, count: parseIntegerLike(row.count, "count", {source})};
}

export function normalizeTopRequests(data, {maxItems = MAX_ITEMS_IN_RESPONSE, source = "Wordstat API"} = {}) {
  const root = requireRecord(data, source, source);
  if (!Object.hasOwn(root, "totalCount") && !Object.hasOwn(root, "results")) {
    // Logs from two live runs confirm only the absence of both fields in 17 cases.
    // The response bodies were not saved, and the absence does not establish zero demand.
    const shape = responseShapeSummary(root);
    throw new SourceError(
      `${source}: response has neither totalCount nor results (${describeShape(shape)}). ` +
        "The semantics of this shape are unconfirmed: it may be an unpopulated response or a contract " +
        "violation, so it is not treated as zero demand. Do not retry blindly; record it as a source error " +
        "and confirm the contract before changing this classification.",
      {source, code: "INVALID_RESPONSE"},
    );
  }
  const totalCount = parseIntegerLike(root.totalCount, "totalCount", {source});
  const results = arrayField(root.results, "results", {source}).map(item => normalizePhraseRow(item, source));
  const associations = arrayField(root.associations, "associations", {source}).map(item =>
    normalizePhraseRow(item, source),
  );
  const resultPage = truncateItems(results, maxItems);
  const associationPage = truncateItems(associations, maxItems);
  return {
    totalCount,
    results: resultPage.items,
    associations: associationPage.items,
    truncation: {results: resultPage.info, associations: associationPage.info},
  };
}

export function normalizeDynamics(data, {maxItems = MAX_ITEMS_IN_RESPONSE, source = "Wordstat API"} = {}) {
  const root = requireRecord(data, source, source);
  if (!Object.hasOwn(root, "results")) {
    throw new SourceError(`${source}: response has no results array; treating it as a source error.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  const rows = arrayField(root.results, "results", {source, required: true}).map(item => {
    const row = requireRecord(item, `${source} dynamics item`, source);
    return {
      ...row,
      date: parseDateLike(row.date, "date", {source, required: true}),
      count: parseIntegerLike(row.count, "count", {source}),
      share: parseDecimalLike(row.share, "share", {source}),
    };
  });
  const page = truncateItems(rows, maxItems);
  return {dynamics: page.items, truncation: {dynamics: page.info}};
}

export function normalizeRegions(data, {maxItems = MAX_ITEMS_IN_RESPONSE, source = "Wordstat API"} = {}) {
  const root = requireRecord(data, source, source);
  if (!Object.hasOwn(root, "results")) {
    throw new SourceError(`${source}: response has no results array; treating it as a source error.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  const rows = arrayField(root.results, "results", {source, required: true}).map(item => {
    const row = requireRecord(item, `${source} region item`, source);
    if (row.region !== undefined && typeof row.region !== "string") {
      throw new SourceError(`${source}: invalid response: region must be a string.`, {
        source,
        code: "INVALID_RESPONSE",
      });
    }
    return {
      ...row,
      count: parseIntegerLike(row.count, "count", {source}),
      share: parseDecimalLike(row.share, "share", {source}),
      affinityIndex: parseDecimalLike(row.affinityIndex, "affinityIndex", {source}),
    };
  });
  const page = truncateItems(rows, maxItems);
  return {regions: page.items, truncation: {regions: page.info}};
}

function normalizeRegionNode(node, source) {
  const region = requireRecord(node, `${source} region node`, source);
  if (typeof region.id !== "string" || region.id.trim() === "") {
    throw new SourceError(`${source}: invalid response: region id must be a non-empty string.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  if (region.label !== undefined && typeof region.label !== "string") {
    throw new SourceError(`${source}: invalid response: region label must be a string.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  const children = arrayField(region.children, "children", {source}).map(child => normalizeRegionNode(child, source));
  return {...region, children};
}

export function normalizeRegionTree(data, {source = "Wordstat API"} = {}) {
  const root = requireRecord(data, source, source);
  if (!Object.hasOwn(root, "regions")) {
    throw new SourceError(`${source}: response has no regions array; treating it as a source error.`, {
      source,
      code: "INVALID_RESPONSE",
    });
  }
  const regions = arrayField(root.regions, "regions", {source, required: true}).map(node =>
    normalizeRegionNode(node, source),
  );
  return {regions};
}

function xmlCodepoint(value, radix) {
  const parsed = Number.parseInt(value, radix);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff ? String.fromCodePoint(parsed) : "";
}

function decodeXmlEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => xmlCodepoint(hex, 16))
    .replace(/&#(\d+);/g, (_, dec) => xmlCodepoint(dec, 10))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

export function cleanXmlText(value) {
  return decodeXmlEntities(
    String(value ?? "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]*>/g, ""),
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function parseSearchXml(xml) {
  if (typeof xml !== "string" || xml.trim() === "") {
    throw new SourceError("Search API: empty XML payload.", {source: "search", code: "INVALID_XML"});
  }
  const text = xml.trim();
  if (!/<yandexsearch\b/i.test(text)) {
    throw new SourceError("Search API: payload is not a Yandex Search XML response.", {
      source: "search",
      code: "INVALID_XML",
    });
  }
  if (!/<\/yandexsearch>\s*$/i.test(text)) {
    throw new SourceError("Search API: corrupt or truncated XML response.", {source: "search", code: "INVALID_XML"});
  }

  const closedError = /<error\b([^>]*)>([\s\S]*?)<\/error>/i.exec(text);
  const selfClosingError = closedError ? null : /<error\b([^>]*)\/>/i.exec(text);
  const errorMatch = closedError ?? selfClosingError;
  if (errorMatch) {
    const attributes = errorMatch[1] ?? "";
    const code = /\bcode\s*=\s*["'](\d{1,10})["']/i.exec(attributes)?.[1] ?? null;
    const message = closedError ? cleanXmlText(closedError[2]) : "";
    if (code === "15") {
      return {
        found: "0",
        foundDocs: null,
        results: [],
        confirmedEmpty: true,
        note: "Search API confirmed that no documents match (error code 15).",
      };
    }
    throw new SourceError(
      `Search API error${code ? ` (code ${code})` : ""}: ${message || "no message"}.`,
      {source: "search", code: code ? `API_ERROR_${code}` : "API_ERROR", providerCode: code},
    );
  }

  if (/<response\b/i.test(text) && !/<\/response>/i.test(text)) {
    throw new SourceError("Search API: corrupt or truncated XML response (unclosed response).", {
      source: "search",
      code: "INVALID_XML",
    });
  }
  if (/<doc\b/i.test(text) && !/<\/doc>/i.test(text)) {
    throw new SourceError("Search API: corrupt or truncated XML response (unclosed doc).", {
      source: "search",
      code: "INVALID_XML",
    });
  }

  const foundMatch = /<found-docs-human[^>]*>([\s\S]*?)<\/found-docs-human>/i.exec(text);
  const found = foundMatch ? cleanXmlText(foundMatch[1]) : null;
  const results = [];
  const docRe = /<doc\b[^>]*>([\s\S]*?)<\/doc>/gi;
  let docMatch;
  while ((docMatch = docRe.exec(text)) !== null) {
    const block = docMatch[1];
    const tagText = tag => {
      const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i");
      const match = re.exec(block);
      return match ? cleanXmlText(match[1]) : null;
    };
    const url = tagText("url");
    if (!url) continue;
    let snippet = tagText("headline");
    if (!snippet) {
      const passageRe = /<passage\b[^>]*>([\s\S]*?)<\/passage>/i.exec(block);
      snippet = passageRe ? cleanXmlText(passageRe[1]) : null;
    }
    results.push({
      url,
      title: tagText("title"),
      snippet,
      domain: tagText("domain"),
      language: tagText("language"),
    });
  }
  return {found, foundDocs: null, results, confirmedEmpty: false};
}

export function decodeRawData(data) {
  const root = requireRecord(data, "Search API", "search");
  const nested = isRecord(root.response) ? root.response : null;
  const raw = root.rawData ?? nested?.rawData;
  if (raw === undefined) {
    throw new SourceError("Search API: response has no rawData; this is a source error, not an empty result.", {
      source: "search",
      code: "MISSING_RAW_DATA",
    });
  }
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new SourceError("Search API: rawData is empty or not a string; this is a source error.", {
      source: "search",
      code: "INVALID_RAW_DATA",
    });
  }
  const compact = raw.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new SourceError("Search API: rawData is not valid base64.", {source: "search", code: "INVALID_RAW_DATA"});
  }
  const xml = Buffer.from(compact, "base64").toString("utf8");
  if (xml.trim() === "") {
    throw new SourceError("Search API: rawData decoded to an empty payload.", {
      source: "search",
      code: "INVALID_RAW_DATA",
    });
  }
  return xml;
}

export function normalizeSearchResults(data) {
  return parseSearchXml(decodeRawData(data));
}

function envValue(env, name, fallback = null) {
  const value = typeof env?.[name] === "string" ? env[name].trim() : "";
  if (!value || value === "null" || value === "undefined" || /^\{env:/.test(value)) return fallback;
  return value;
}

function toIsoDate(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00Z`;
  return value;
}

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseDataCutoff(value) {
  if (value === undefined || value === null) return {date: DEFAULT_WORDSTAT_DATA_CUTOFF_DATE};
  const text = String(value).trim();
  if (text === "" || /^\{env:/.test(text)) return {date: DEFAULT_WORDSTAT_DATA_CUTOFF_DATE};
  if (/^(off|none|disabled|null|undefined)$/i.test(text)) return {date: null};
  if (!isCalendarDate(text)) {
    return {
      date: null,
      error:
        "Wordstat API: invalid WORDSTAT_DATA_CUTOFF_DATE. Use YYYY-MM-DD, or 'off' to mark freshness unknown.",
    };
  }
  return {date: text};
}

function assertPhrase(phrase) {
  if (typeof phrase !== "string" || phrase.trim() === "" || phrase.length > 400) {
    throw new SourceError("Wordstat API: invalid phrase (1-400 characters required).", {
      source: "wordstat",
      code: "INVALID_ARGUMENT",
    });
  }
}

function assertIntRange(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new SourceError(`API: invalid ${label}; expected an integer in ${min}..${max}.`, {code: "INVALID_ARGUMENT"});
  }
}

function publicParameters(body) {
  const {folderId, ...rest} = body;
  return rest;
}

function validateDynamicsPeriod(group, now) {
  const {period, from_date: from, to_date: to} = group;
  const fromDay = new Date(toIsoDate(from));
  const toDay = new Date(toIsoDate(to));
  let detail = null;
  if (from > to) {
    detail = "from_date must not be after to_date.";
  } else if (period === "PERIOD_WEEKLY" && (fromDay.getUTCDay() !== 1 || toDay.getUTCDay() !== 0)) {
    detail = "Weekly dates must start on Monday and end on Sunday.";
  } else if (period === "PERIOD_MONTHLY" &&
      (fromDay.getUTCDate() !== 1 || new Date(toDay.getTime() + DAY_MS).getUTCDate() !== 1)) {
    detail = "Monthly dates must start and end on month boundaries.";
  } else if (period === "PERIOD_DAILY" &&
      fromDay.getTime() < (Math.floor(now / DAY_MS) - DAILY_WINDOW_DAYS) * DAY_MS) {
    detail = "Daily from_date is older than 60 days.";
  }
  if (detail) {
    throw new SourceError("Wordstat API: " + detail, {
      source: "wordstat", code: "INVALID_ARGUMENT", scope: "group", reason: "INVALID_DYNAMICS_PERIOD", group,
    });
  }
}

function dynamicsGroup(body) {
  const {period} = body;
  if (!PERIOD_VALUES.includes(period)) return null;
  // The normalized method sends UTC midnight. Recognize equivalent raw timestamps too.
  const dates = [body.fromDate ?? body.from_date, body.toDate ?? body.to_date].map(value => {
    if (isCalendarDate(value)) return value;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !isCalendarDate(value.slice(0, 10))) {
      return null;
    }
    const time = Date.parse(value);
    return Number.isFinite(time) && time % DAY_MS === 0 ? new Date(time).toISOString().slice(0, 10) : null;
  });
  const [from_date, to_date] = dates;
  if (!from_date || !to_date) return null;
  return {method: "dynamics", period, from_date, to_date};
}

function normalizeResponse(normalize, response, source) {
  try {
    return normalize(response.data);
  } catch (error) {
    if (error instanceof SourceError) {
      error.source = source;
      error.status = response.status;
      error.httpAttempts = response.httpAttempts;
    }
    throw error;
  }
}

export function createYandexApi({
  env = process.env,
  fetchImpl = globalThis.fetch,
  budget = createBudget({env}),
  now = () => Date.now(),
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  const API_BASE = envValue(env, "WORDSTAT_API_BASE", "https://searchapi.api.cloud.yandex.net/v2/wordstat");
  const API_KEY = envValue(env, "WORDSTAT_API_KEY");
  const FOLDER_ID = envValue(env, "WORDSTAT_FOLDER_ID");
  const TIMEOUT_MS = positiveInteger(env.WORDSTAT_TIMEOUT_MS, 60000);
  const MAX_RETRIES = Math.min(positiveInteger(env.WORDSTAT_MAX_RETRIES, 3), MAX_ATTEMPTS_PER_CALL - 1);
  const RAW_ALLOWED = /^(1|true|yes|on)$/i.test(String(env.WORDSTAT_ALLOW_RAW_REQUEST ?? "").trim());
  const CUTOFF_CONFIG = parseDataCutoff(env.WORDSTAT_DATA_CUTOFF_DATE);

  const SEARCH_API_BASE = envValue(env, "SEARCH_API_BASE", "https://searchapi.api.cloud.yandex.net/v2/web");
  const OPERATIONS_API_BASE = envValue(env, "SEARCH_OPERATIONS_API_BASE", "https://operation.api.cloud.yandex.net");
  const SEARCH_API_KEY = envValue(env, "SEARCH_API_KEY");
  const SEARCH_FOLDER_ID = envValue(env, "SEARCH_FOLDER_ID");

  const secrets = [API_KEY, FOLDER_ID, SEARCH_API_KEY, SEARCH_FOLDER_ID].filter(Boolean);
  const deferredRegistry = new Map();
  const dynamicsRequests = new Map();
  const blockedPeriods = new Map();
  let lastRequestAt = 0;
  let regionsCache = null;
  let regionsCacheAt = 0;

  async function rateLimit() {
    const current = now();
    const wait = lastRequestAt + MIN_REQUEST_INTERVAL_MS - current;
    if (wait > 0) await sleepImpl(wait);
    lastRequestAt = now();
  }

  async function backoff(attempt) {
    await sleepImpl(500 * 2 ** attempt + Math.floor(random() * 250));
  }

  function ensureWordstatConfigured() {
    if (!API_KEY || !FOLDER_ID) {
      throw new SourceError(
        "Wordstat API is not configured: set WORDSTAT_API_KEY and WORDSTAT_FOLDER_ID locally. See README.md.",
        {source: "wordstat", code: "NOT_CONFIGURED", scope: "source", skipped: true},
      );
    }
  }

  function wordstatFreshnessStatus({requestedToDate = null, window = null} = {}) {
    const cutoff = CUTOFF_CONFIG.date;
    let status = "UNKNOWN";
    if (CUTOFF_CONFIG.error) {
      status = "INVALID_CONFIGURATION";
    } else if (cutoff) {
      const today = new Date(now()).toISOString().slice(0, 10);
      status = today > cutoff ? "LIMITED_AFTER_CUTOFF" : "CUTOFF_NOT_REACHED";
    }
    return {
      source: "wordstat",
      status,
      cutoff_date: cutoff,
      as_of: null,
      window,
      requested_to_date: requestedToDate,
      requested_period_after_cutoff: cutoff && requestedToDate ? requestedToDate > cutoff : null,
      note: cutoff
        ? `Official Wordstat documentation reports no statistics after ${cutoff}. A 200 response, including a ` +
          "monthly bucket dated after the cutoff, does not prove freshness or daily coverage; do not present " +
          "post-cutoff or rolling-window data as current."
        : "No Wordstat data cutoff is configured; the API response does not prove the data period. Treat freshness as unknown.",
    };
  }

  function assertFreshnessConfig() {
    if (CUTOFF_CONFIG.error) {
      throw new SourceError(CUTOFF_CONFIG.error, {
        source: "wordstat", code: "INVALID_CONFIGURATION", scope: "source", skipped: true,
      });
    }
  }

  function searchApiKeyValue() {
    return SEARCH_API_KEY ?? API_KEY;
  }

  function searchFolderIdValue() {
    return SEARCH_FOLDER_ID ?? FOLDER_ID;
  }

  function ensureSearchConfigured() {
    if (!searchApiKeyValue() || !searchFolderIdValue()) {
      throw new SourceError(
        "Search API is not configured: set SEARCH_API_KEY / SEARCH_FOLDER_ID " +
          "(or WORDSTAT_API_KEY / WORDSTAT_FOLDER_ID) and activate Search API for the folder.",
        {source: "search", code: "NOT_CONFIGURED", scope: "source", skipped: true},
      );
    }
  }

  function extractApiMessage(parsed) {
    if (!isRecord(parsed)) return null;
    const error = isRecord(parsed.error) ? parsed.error : null;
    const message =
      typeof error?.message === "string"
        ? error.message
        : typeof parsed.message === "string"
          ? parsed.message
          : null;
    if (!message) return null;
    const cleaned = redactSecrets(message, secrets).replace(/\s+/g, " ").trim();
    return cleaned ? cleaned.slice(0, 200) : null;
  }

  function extractProviderCode(parsed) {
    const value = parsed?.error?.code ?? parsed?.code;
    if (Number.isSafeInteger(value)) return value;
    return typeof value === "string" && /^[A-Z0-9_]{1,40}$/i.test(value) ? redactSecrets(value, secrets) : null;
  }

  async function readErrorBody(response) {
    try {
      return JSON.parse(await readText(response));
    } catch {
      return null;
    }
  }

  async function readText(response) {
    try {
      return await response.text();
    } catch {
      return "";
    }
  }

  async function request(
    method,
    url,
    {source, label = "API", headers = {}, body, retries = MAX_RETRIES, retryTransient = true, paid = false, group} = {},
  ) {
    const paidSource = paid === true ? "search" : paid || null;
    const isPaid = Boolean(paidSource);
    const maxAttempts = Math.max(1, Math.min(retries, MAX_ATTEMPTS_PER_CALL - 1) + 1);
    let payload;
    try {
      payload = body === undefined ? undefined : JSON.stringify(body);
    } catch {
      throw new SourceError(label + ": request body must be serializable as JSON.", {source, code: "INVALID_ARGUMENT"});
    }
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        budget.assertOpen(source);
        await rateLimit();
        if (isPaid) budget.assertPaidAllowed(paidSource, 1);
        budget.consume(source);
        if (isPaid) budget.consumePaid(paidSource, 1);
      } catch (error) {
        if (error instanceof SourceError && attempt > 0) {
          error.httpAttempts = attempt;
          error.skipped = false;
        }
        throw error;
      }
      const httpAttempts = attempt + 1;

      let response;
      try {
        response = await fetchImpl(url, {
          method,
          headers: {"Content-Type": "application/json", ...headers},
          body: payload,
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        lastError = new SourceError(
          `${label}: network, timeout or redirect error.` +
            (isPaid ? " Paid request outcome is unknown; do not retry blindly." : ""),
          {
            source,
            code: "NETWORK",
            indeterminate: isPaid,
            retryable: true,
            httpAttempts,
          },
        );
        if (isPaid || !retryTransient || attempt === maxAttempts - 1) throw lastError;
        await backoff(attempt);
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        const reason = "HTTP " + response.status;
        // All methods for each cloud client share its configured credentials/folder.
        budget.block(source, reason);
        const providerCode = extractProviderCode(await readErrorBody(response));
        throw new SourceError(
          `${label}: HTTP ${response.status}. Check local credentials and permissions; source paused for this run.`,
          {source, status: response.status, code: "AUTH", scope: "source", reason, providerCode, httpAttempts},
        );
      }
      if (response.status === 429) {
        budget.block(source, "HTTP 429");
        const providerCode = extractProviderCode(await readErrorBody(response));
        const retryAfterRaw = typeof response.headers?.get === "function" ? response.headers.get("retry-after") : null;
        const retryAfter = typeof retryAfterRaw === "string" && /^[0-9]{1,6}$/.test(retryAfterRaw.trim())
          ? retryAfterRaw.trim()
          : null;
        throw new SourceError(
          `${label}: HTTP 429${retryAfter ? ` (Retry-After: ${retryAfter}s)` : ""}. Source paused for this run; ` +
            "respect the provider quota and do not restart to bypass it. Provider billing for this attempt is not " +
            "confirmed by the API; count it conservatively in the local run journal.",
          {source, status: 429, code: "RATE_LIMIT", scope: "source", reason: "HTTP 429", providerCode, httpAttempts},
        );
      }

      if (!response.ok) {
        const bodyJson = await readErrorBody(response);
        const apiMessage = extractApiMessage(bodyJson);
        const periodUnavailable = response.status === 400 && group?.period === "PERIOD_DAILY" &&
          DAILY_WINDOW_ERROR.test(apiMessage ?? "");
        const retryable = response.status >= 500;
        const message =
          `${label}: HTTP ${response.status}${apiMessage ? ` (${apiMessage})` : ""}.` +
          (isPaid && retryable ? " Paid request outcome may be unknown; do not retry blindly." : "");
        const error = new SourceError(redactSecrets(message, secrets), {
          source,
          status: response.status,
          code: "HTTP_ERROR",
          indeterminate: isPaid && retryable,
          retryable,
          providerCode: extractProviderCode(bodyJson),
          httpAttempts,
          ...(periodUnavailable ? {scope: "group", reason: PERIOD_UNAVAILABLE, group} : {}),
        });
        if (retryable && retryTransient && !isPaid && attempt < maxAttempts - 1) {
          lastError = error;
          await backoff(attempt);
          continue;
        }
        throw error;
      }

      const text = await readText(response);
      const paidNote = isPaid
        ? " Paid request may have been accepted and billed; do not retry blindly."
        : "";
      if (text.trim() === "") {
        throw new SourceError(`${label}: HTTP ${response.status} with an empty body.${paidNote}`, {
          source,
          status: response.status,
          code: "EMPTY_BODY",
          indeterminate: isPaid,
          httpAttempts,
        });
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new SourceError(`${label}: HTTP ${response.status} with invalid JSON.${paidNote}`, {
          source,
          status: response.status,
          code: "INVALID_JSON",
          indeterminate: isPaid,
          httpAttempts,
        });
      }
      if (!isRecord(parsed)) {
        throw new SourceError(`${label}: HTTP ${response.status} with unexpected JSON shape.${paidNote}`, {
          source,
          status: response.status,
          code: "INVALID_JSON",
          indeterminate: isPaid,
          httpAttempts,
        });
      }
      return {status: response.status, data: parsed, httpAttempts};
    }

    throw lastError ?? new SourceError(`${label}: unexpected request failure.`, {source, code: "UNKNOWN"});
  }

  async function wordstatCall(path, body = {}, normalize = data => data) {
    ensureWordstatConfigured();
    const paid = WORDSTAT_BILLABLE_PATHS.includes(path);
    if (paid) assertFreshnessConfig();
    const group = path === "dynamics" ? dynamicsGroup(body) : null;
    const send = async () => {
      if (paid) budget.assertPaidAllowed("wordstat");
      const response = await request("POST", `${API_BASE}/${path}`, {
        source: "wordstat",
        label: "Wordstat API",
        headers: {Authorization: `Api-Key ${API_KEY}`},
        body: {...body, folderId: FOLDER_ID},
        paid: paid ? "wordstat" : false,
        retries: paid ? 0 : MAX_RETRIES,
        retryTransient: !paid,
        group,
      });
      return normalizeResponse(normalize, response, "wordstat");
    };
    if (!group) return send();

    validateDynamicsPeriod(group, now());
    const key = JSON.stringify(group);
    const previous = dynamicsRequests.get(key);
    const current = Promise.resolve(previous).catch(() => {}).then(async () => {
      const blocked = blockedPeriods.get(key);
      if (blocked) {
        throw new SourceError("Wordstat API: period already rejected; no request was sent for this phrase.", {
          source: "wordstat", code: "GROUP_BLOCKED", scope: "group", reason: blocked.reason, group,
          providerCode: blocked.provider_code, skipped: true,
        });
      }
      try {
        return await send();
      } catch (error) {
        if (error instanceof SourceError && error.reason === PERIOD_UNAVAILABLE) {
          blockedPeriods.set(key, errorDetails(error, secrets));
        }
        throw error;
      }
    });
    dynamicsRequests.set(key, current);
    try {
      return await current;
    } finally {
      if (dynamicsRequests.get(key) === current) dynamicsRequests.delete(key);
    }
  }

  async function topRequests(input) {
    assertPhrase(input?.phrase);
    assertIntRange(input.num_phrases ?? 20, 1, 2000, "num_phrases");
    const data = await wordstatCall("topRequests", {
      phrase: input.phrase,
      numPhrases: input.num_phrases,
      regions: Array.isArray(input.regions) ? input.regions : [],
      devices: Array.isArray(input.devices) ? input.devices : [],
    }, normalizeTopRequests);
    return {
      phrase: input.phrase,
      parameters: {
        regions: Array.isArray(input.regions) ? input.regions : [],
        devices: Array.isArray(input.devices) ? input.devices : [],
        num_phrases: input.num_phrases,
      },
      ...data,
      data_freshness: wordstatFreshnessStatus({window: "last_30_days"}),
    };
  }

  async function dynamics(input) {
    assertPhrase(input?.phrase);
    if (!PERIOD_VALUES.includes(input.period)) {
      throw new SourceError("Wordstat API: invalid period.", {
        source: "wordstat", code: "INVALID_ARGUMENT", scope: "group", reason: "INVALID_DYNAMICS_PERIOD",
      });
    }
    for (const field of ["from_date", "to_date"]) {
      if (!isCalendarDate(input[field])) {
        throw new SourceError(`Wordstat API: invalid ${field}; expected a calendar date in YYYY-MM-DD.`, {
          source: "wordstat",
          code: "INVALID_ARGUMENT",
          scope: "group",
          reason: "INVALID_DYNAMICS_PERIOD",
        });
      }
    }
    const data = await wordstatCall("dynamics", {
      phrase: input.phrase,
      period: input.period,
      fromDate: toIsoDate(input.from_date),
      toDate: toIsoDate(input.to_date),
      regions: Array.isArray(input.regions) ? input.regions : [],
      devices: Array.isArray(input.devices) ? input.devices : [],
    }, normalizeDynamics);
    return {
      phrase: input.phrase,
      parameters: {
        period: input.period,
        from_date: input.from_date,
        to_date: input.to_date,
        regions: Array.isArray(input.regions) ? input.regions : [],
        devices: Array.isArray(input.devices) ? input.devices : [],
      },
      ...data,
      data_freshness: wordstatFreshnessStatus({
        requestedToDate: input.to_date,
        window: "requested_period",
      }),
    };
  }

  async function regionsDistribution(input) {
    assertPhrase(input?.phrase);
    if (!REGION_TYPE_VALUES.includes(input.region_type)) {
      throw new SourceError("Wordstat API: invalid region_type.", {source: "wordstat", code: "INVALID_ARGUMENT"});
    }
    const data = await wordstatCall("regions", {
      phrase: input.phrase,
      region: input.region_type,
      devices: Array.isArray(input.devices) ? input.devices : [],
    }, normalizeRegions);
    return {
      phrase: input.phrase,
      parameters: {
        region_type: input.region_type,
        devices: Array.isArray(input.devices) ? input.devices : [],
      },
      ...data,
      data_freshness: wordstatFreshnessStatus({window: "last_30_days"}),
    };
  }

  async function regionsTree() {
    const current = now();
    if (regionsCache && current - regionsCacheAt < REGIONS_CACHE_TTL_MS) return regionsCache;
    const normalized = await wordstatCall("getRegionsTree", {}, normalizeRegionTree);
    regionsCache = normalized;
    regionsCacheAt = current;
    return normalized;
  }

  async function rawRequest(input) {
    if (!RAW_ALLOWED) {
      throw new SourceError(
        "Wordstat API: raw_request is disabled by default. Set WORDSTAT_ALLOW_RAW_REQUEST=true locally after review; " +
          "only read-only Wordstat endpoints are allowed.",
        {source: "wordstat", code: "RAW_DISABLED"},
      );
    }
    const path = typeof input?.path === "string" ? input.path.trim() : "";
    if (!WORDSTAT_RAW_ALLOWED_PATHS.includes(path)) {
      throw new SourceError(
        `Wordstat API: raw_request path is not allowlisted. Allowed: ${WORDSTAT_RAW_ALLOWED_PATHS.join(", ")}.`,
        {source: "wordstat", code: "RAW_PATH_DENIED"},
      );
    }
    if (input.body !== undefined && !isRecord(input.body)) {
      throw new SourceError("Wordstat API: raw_request body must be a JSON object.", {
        source: "wordstat",
        code: "INVALID_ARGUMENT",
      });
    }
    const response = await wordstatCall(path, input.body ?? {});
    const result = {path, response};
    if (WORDSTAT_BILLABLE_PATHS.includes(path)) {
      result.data_freshness = wordstatFreshnessStatus({
        window: path === "dynamics" ? "requested_period" : "last_30_days",
      });
    }
    return result;
  }

  function searchHeaders() {
    return {Authorization: `Api-Key ${searchApiKeyValue()}`};
  }

  async function searchPost(path, body, normalize = data => data) {
    ensureSearchConfigured();
    const response = await request("POST", `${SEARCH_API_BASE}${path}`, {
      source: "search",
      label: "Search API",
      headers: searchHeaders(),
      body,
      paid: "search",
      retryTransient: false,
      retries: 0,
    });
    return normalizeResponse(normalize, response, "search");
  }

  async function operationGet(operationId) {
    ensureSearchConfigured();
    if (typeof operationId !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(operationId)) {
      throw new SourceError("Search API: invalid request_id format.", {
        source: "search",
        code: "INVALID_ID",
      });
    }
    return request(
      "GET",
      `${OPERATIONS_API_BASE}/operations/${encodeURIComponent(operationId)}`,
      {
        source: "search",
        label: "Search API operations",
        headers: searchHeaders(),
        retries: MAX_RETRIES,
        retryTransient: true,
      },
    );
  }

  function buildSearchBody(input) {
    ensureSearchConfigured();
    // Public MCP contract: sort_by is "relevance" (default) or "time". Provider enums such as
    // SORT_MODE_BY_RELEVANCE / SORT_BY_RELEVANCE are intentionally rejected here as well as in the
    // Zod schema, so a direct library call cannot silently map an invalid value to relevance.
    if (input.sort_by !== undefined && input.sort_by !== null && !SORT_BY_VALUES.includes(input.sort_by)) {
      throw new SourceError(
        'invalid sort_by; accepted values are "relevance" and "time".',
        {source: "search", code: "INVALID_ARGUMENT"},
      );
    }
    const query = {
      searchType: input.search_type ?? "SEARCH_TYPE_RU",
      queryText: input.site ? `${input.query} site:${input.site}` : input.query,
      familyMode: input.family_mode ?? "FAMILY_MODE_NONE",
      fixTypoMode: input.fix_typo === false ? "FIX_TYPO_MODE_OFF" : "FIX_TYPO_MODE_ON",
    };
    if (input.page !== undefined && input.page !== null) query.page = input.page;

    const body = {
      query,
      groupSpec: {
        groupMode: "GROUP_MODE_FLAT",
        groupsOnPage: Math.min(input.limit ?? 10, SEARCH_MAX_RESULTS_PER_QUERY),
        docsInGroup: 1,
      },
      l10n: input.l10n ?? "LOCALIZATION_RU",
      folderId: searchFolderIdValue(),
      responseFormat: "FORMAT_XML",
    };
    if (input.sort_by) {
      body.sortSpec = {
        sortMode: input.sort_by === "time" ? "SORT_MODE_BY_TIME" : "SORT_MODE_BY_RELEVANCE",
        sortOrder: "SORT_ORDER_DESC",
      };
    }
    if (input.region && query.searchType === "SEARCH_TYPE_RU") {
      body.region = String(input.region);
    }
    return body;
  }

  function validSearchInput(input) {
    if (typeof input?.query !== "string" || input.query.trim() === "" || input.query.length > 400) {
      throw new SourceError("Search API: invalid query (1-400 characters required).", {
        source: "search",
        code: "INVALID_ARGUMENT",
      });
    }
  }

  async function searchSync(input) {
    validSearchInput(input);
    // Validate the full body (including sort_by) before the paid gate is checked or any counter moves.
    const body = buildSearchBody(input);
    budget.assertPaidAllowed("search", 1);
    const result = await searchPost("/search", body, normalizeSearchResults);
    return {
      query: input.query,
      parameters: publicParameters(body),
      ...result,
      usage: budget.usage(),
    };
  }

  function registryEntry(id) {
    const meta = deferredRegistry.get(id);
    if (!meta) return {};
    return {
      query: meta.query,
      parameters: meta.parameters,
      study_id: meta.studyId,
      submitted_at: new Date(meta.submittedAt).toISOString(),
      ready_after: meta.readyAfter,
    };
  }

  function pruneRegistry() {
    const current = now();
    for (const [id, meta] of deferredRegistry) {
      if (current - meta.submittedAt > SEARCH_DEFERRED_RETENTION_MS + 60 * 60 * 1000) deferredRegistry.delete(id);
    }
  }

  async function searchDeferredSubmit(input) {
    ensureSearchConfigured();
    const queries = Array.isArray(input?.queries) ? input.queries : null;
    if (!queries || queries.length < 1 || queries.length > SEARCH_MAX_QUERIES_PER_SUBMIT) {
      throw new SourceError(`Search API: queries must contain 1-${SEARCH_MAX_QUERIES_PER_SUBMIT} items.`, {
        source: "search",
        code: "INVALID_ARGUMENT",
      });
    }
    const plan = queries.map(item => {
      try {
        validSearchInput(item);
        return {query: item.query, body: buildSearchBody(item)};
      } catch (error) {
        return {query: item?.query ?? null, error};
      }
    });
    const billable = plan.filter(item => item.body).length;
    if (billable > 0) budget.assertPaidAllowed("search", billable);
    const studyId = typeof input.study_id === "string" ? input.study_id.slice(0, 100) : null;
    const results = [];
    let stopReason = null;

    for (const {query, body, error: validationError} of plan) {
      if (validationError) {
        results.push({
          query,
          status: "ERROR",
          error: redactSecrets(safeErrorMessage(validationError), secrets),
          failure: errorDetails(validationError, secrets),
        });
        continue;
      }
      const parameters = publicParameters(body);
      if (stopReason) {
        results.push({query, status: "NOT_SUBMITTED", parameters, reason: stopReason, http_attempts: 0});
        continue;
      }
      try {
        const id = await searchPost("/searchAsync", body, data => {
          if (typeof data.id !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(data.id)) {
            throw new SourceError(
              "Search API: no valid operation id was returned; the request may have been accepted and billed.",
              {source: "search", code: "INVALID_ID", indeterminate: true},
            );
          }
          return data.id;
        });
        const submittedAt = now();
        const entry = {
          query,
          parameters,
          submittedAt,
          readyAfter: new Date(submittedAt + SEARCH_DEFERRED_MIN_WAIT_MS).toISOString(),
          studyId,
        };
        deferredRegistry.set(id, entry);
        results.push({
          query,
          status: "SUBMITTED",
          request_id: id,
          parameters,
          study_id: studyId,
          submitted_at: new Date(submittedAt).toISOString(),
          ready_after: entry.readyAfter,
          http_attempts: 1,
          note: "Result is ready no earlier than after 5 minutes and is retained for 12 hours.",
        });
      } catch (error) {
        const failure = errorDetails(error, secrets);
        const indeterminate = failure?.indeterminate === true;
        results.push({
          query,
          status: indeterminate ? "UNKNOWN" : failure?.skipped ? "NOT_SUBMITTED" : "ERROR",
          parameters,
          error: redactSecrets(safeErrorMessage(error), secrets),
          ...(failure?.skipped ? {reason: failure.reason, http_attempts: 0} : {}),
          failure,
          may_have_been_submitted: indeterminate,
        });
        if (indeterminate) {
          stopReason = "A previous paid submission had an unknown outcome; remaining queries were not sent.";
        } else if (
          error instanceof SourceError &&
          (["SOURCE_PAUSED", "BUDGET_EXHAUSTED", "PAID_DISABLED", "AUTH", "RATE_LIMIT"].includes(error.code) ||
            budget.isBlocked("search"))
        ) {
          stopReason = `Batch stopped: ${error.code ?? "source paused"}.`;
        }
      }
    }

    const counts = {
      requested: queries.length,
      submitted: results.filter(item => item.status === "SUBMITTED").length,
      failed: results.filter(item => item.status === "ERROR").length,
      unknown: results.filter(item => item.status === "UNKNOWN").length,
      not_submitted: results.filter(item => item.status === "NOT_SUBMITTED").length,
    };
    return {
      results,
      counts,
      usage: budget.usage(),
      note:
        "Registry is process-local. Save request_id values in the local run manifest; after a restart the IDs can " +
        "still be collected if the operation is retained, but submitted_at/query metadata is lost.",
    };
  }

  async function searchDeferredGet(input) {
    const requestIds = Array.isArray(input?.request_ids) ? input.request_ids : null;
    if (!requestIds || requestIds.length < 1 || requestIds.length > SEARCH_MAX_QUERIES_PER_SUBMIT) {
      throw new SourceError(`Search API: request_ids must contain 1-${SEARCH_MAX_QUERIES_PER_SUBMIT} items.`, {
        source: "search",
        code: "INVALID_ARGUMENT",
      });
    }
    const results = [];
    let stopReason = null;

    for (const id of requestIds) {
      const base = registryEntry(id);
      if (input.study_id && base.study_id && base.study_id !== input.study_id) {
        results.push({
          request_id: id,
          status: "ERROR",
          ...base,
          error: "request_id belongs to another study; it was not collected.",
        });
        continue;
      }
      if (stopReason) {
        results.push({request_id: id, status: "NOT_CHECKED", ...base, reason: stopReason, http_attempts: 0});
        continue;
      }
      let response;
      try {
        response = await operationGet(id);
        const {data: op, httpAttempts} = response;
        if (op.done !== undefined && typeof op.done !== "boolean") {
          throw new SourceError("Search API operations: done must be a boolean.", {
            source: "search",
            code: "INVALID_RESPONSE",
          });
        }
        if (op.error !== undefined && op.error !== null && !isRecord(op.error)) {
          throw new SourceError("Search API operations: error must be an object.", {
            source: "search",
            code: "INVALID_RESPONSE",
          });
        }
        if (op.done === true && isRecord(op.error) && op.error.code !== undefined) {
          const message = redactSecrets(
            `Search API operation error ${op.error.code}: ${op.error.message ?? "no message"}`,
            secrets,
          );
          results.push({
            request_id: id,
            status: "ERROR",
            ...base,
            error: message,
            http_attempts: httpAttempts,
            http_status: response.status,
            provider_code: extractProviderCode(op),
            checked_at: new Date(now()).toISOString(),
          });
        } else if (op.done === true) {
          results.push({
            request_id: id,
            status: "DONE",
            ...base,
            ...normalizeSearchResults(op),
            http_attempts: httpAttempts,
            checked_at: new Date(now()).toISOString(),
          });
        } else {
          results.push({
            request_id: id,
            status: "PENDING",
            ...base,
            http_attempts: httpAttempts,
            note: "Not ready yet: minimum processing time is 5 minutes, result retention is 12 hours.",
            checked_at: new Date(now()).toISOString(),
          });
        }
      } catch (error) {
        if (response && error instanceof SourceError) {
          error.status = response.status;
          error.httpAttempts = response.httpAttempts;
        }
        results.push({
          request_id: id,
          status: "ERROR",
          ...base,
          error: redactSecrets(safeErrorMessage(error), secrets),
          failure: errorDetails(error, secrets),
          checked_at: new Date(now()).toISOString(),
        });
        if (
          error instanceof SourceError &&
          (["SOURCE_PAUSED", "BUDGET_EXHAUSTED", "AUTH", "RATE_LIMIT"].includes(error.code) ||
            budget.isBlocked("search"))
        ) {
          stopReason = `Collection stopped: ${error.code ?? "source paused"}.`;
        }
      }
    }
    return {
      results,
      counts: {
        requested: requestIds.length,
        done: results.filter(item => item.status === "DONE").length,
        pending: results.filter(item => item.status === "PENDING").length,
        error: results.filter(item => item.status === "ERROR").length,
        not_checked: results.filter(item => item.status === "NOT_CHECKED").length,
      },
      usage: budget.usage(),
    };
  }

  async function searchDeferredList(input = {}) {
    pruneRegistry();
    const pending = [];
    const current = now();
    for (const [id, meta] of deferredRegistry) {
      if (input.study_id && meta.studyId !== input.study_id) continue;
      const age = current - meta.submittedAt;
      const status =
        age > SEARCH_DEFERRED_RETENTION_MS
          ? "EXPIRED"
          : current < meta.submittedAt + SEARCH_DEFERRED_MIN_WAIT_MS
            ? "WAITING"
            : "READY_TO_COLLECT";
      pending.push({
        request_id: id,
        query: meta.query,
        parameters: meta.parameters,
        study_id: meta.studyId,
        submitted_at: new Date(meta.submittedAt).toISOString(),
        ready_after: meta.readyAfter,
        expires_at: new Date(meta.submittedAt + SEARCH_DEFERRED_RETENTION_MS).toISOString(),
        status,
      });
    }
    return {
      pending,
      registry_mode: "in-memory",
      registry_resets_on: "MCP process restart",
      note: "Persist request_id values in the local run manifest or the local SQLite store; this registry itself is " +
        "process-local and is lost on restart.",
    };
  }

  function budgetStatus() {
    return {
      ...budget.snapshot(),
      raw_request_enabled: RAW_ALLOWED,
      wordstat_configured: Boolean(API_KEY && FOLDER_ID),
      search_configured: Boolean(searchApiKeyValue() && searchFolderIdValue()),
      wordstat_data_freshness: wordstatFreshnessStatus(),
      wordstat_blocked_periods: [...blockedPeriods.values()],
    };
  }

  return {
    secrets,
    rawRequestEnabled: RAW_ALLOWED,
    topRequests,
    dynamics,
    regionsDistribution,
    regionsTree,
    rawRequest,
    searchSync,
    searchDeferredSubmit,
    searchDeferredGet,
    searchDeferredList,
    budgetStatus,
  };
}
