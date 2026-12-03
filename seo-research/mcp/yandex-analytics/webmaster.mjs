// Adapted for SEO Research from market-research. See NOTICE.
// Fixed origin, read-only endpoints; query analytics POST does not mutate the site.
// One client instance is bound to one locally configured verified host.

import {SourceError, redactSecrets} from "./errors.mjs";

const BASE = "https://api.webmaster.yandex.net/v4";
const API_ANALYTICS_LIMIT = 500;
const LOCAL_ANALYTICS_LIMIT = 50;
const STAT_FIELDS = new Set(["CLICKS", "POSITION", "IMPRESSIONS", "CTR", "DEMAND"]);
const INDICATORS = new Set(["QUERY", "URL"]);
const DEVICE_TYPES = new Set(["ALL", "DESKTOP", "MOBILE_AND_TABLET", "MOBILE", "TABLET"]);
const INDEXING_STATUSES = new Set(["HTTP_2XX", "HTTP_3XX", "HTTP_4XX", "HTTP_5XX", "OTHER"]);

const clean = value =>
  typeof value === "string" && value.trim() && !/^(?:null$|undefined$|\{env:)/.test(value.trim())
    ? value.trim()
    : null;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) {
    throw new SourceError(`Webmaster: invalid API response (${label} must be an object).`, {
      source: "webmaster",
      code: "INVALID_RESPONSE",
    });
  }
  return value;
}

function requireArray(value, label) {
  if (!Array.isArray(value)) {
    throw new SourceError(`Webmaster: invalid API response (${label} must be an array).`, {
      source: "webmaster",
      code: "INVALID_RESPONSE",
    });
  }
  return value;
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isHistoryDate(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:[+-]\d{4}|Z)?$/.test(value)
  );
}

function strictInteger(value, label) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new SourceError(`Webmaster: invalid API response (${label} must be a non-negative integer).`, {
    source: "webmaster",
    code: "INVALID_RESPONSE",
  });
}

function strictNumber(value, label) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new SourceError(`Webmaster: invalid API response (${label} must be a finite number).`, {
    source: "webmaster",
    code: "INVALID_RESPONSE",
  });
}

function guidanceFor(errorCode) {
  switch (errorCode) {
    case "ACCESS_FORBIDDEN":
      return "Check OAuth scopes (COMMON/webmaster:verify) and access to this host.";
    case "HOST_NOT_LOADED":
      return "Host data is not loaded yet: treat this as baseline pending, not as zero statistics.";
    case "HOST_NOT_VERIFIED":
      return "Verify the host in Yandex Webmaster.";
    case "HOST_NOT_INDEXED":
      return "The host is not indexed yet; baseline is pending.";
    case "TOO_MANY_REQUESTS_ERROR":
      return "Provider request limit reached; do not bypass it by restarting.";
    default:
      return "Check permissions, verification, data availability or quota.";
  }
}

function validateDateRange(dateFrom, dateTo) {
  if (dateFrom !== undefined && dateFrom !== null && dateFrom !== "" && !isIsoDate(dateFrom)) {
    throw new SourceError("Webmaster: invalid date_from; expected YYYY-MM-DD.", {
      source: "webmaster",
      code: "INVALID_ARGUMENT",
    });
  }
  if (dateTo !== undefined && dateTo !== null && dateTo !== "" && !isIsoDate(dateTo)) {
    throw new SourceError("Webmaster: invalid date_to; expected YYYY-MM-DD.", {
      source: "webmaster",
      code: "INVALID_ARGUMENT",
    });
  }
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new SourceError("Webmaster: date_from must not be after date_to.", {
      source: "webmaster",
      code: "INVALID_ARGUMENT",
    });
  }
}

function validateAnalyticsRow(row, requestedIndicator) {
  const record = requireRecord(row, "analytics row");
  const indicator = requireRecord(record.text_indicator, "text_indicator");
  if (typeof indicator.type !== "string" || !INDICATORS.has(indicator.type)) {
    throw new SourceError("Webmaster: invalid API response (text_indicator.type).", {
      source: "webmaster",
      code: "INVALID_RESPONSE",
    });
  }
  if (indicator.type !== requestedIndicator) {
    throw new SourceError(
      `Webmaster: analytics response mixed ${indicator.type} rows with a ${requestedIndicator} request.`,
      {source: "webmaster", code: "INVALID_RESPONSE"},
    );
  }
  if (typeof indicator.value !== "string" || indicator.value.trim() === "") {
    throw new SourceError("Webmaster: invalid API response (text_indicator.value).", {
      source: "webmaster",
      code: "INVALID_RESPONSE",
    });
  }
  const statistics = requireArray(record.statistics, "statistics").map(item => {
    const stat = requireRecord(item, "statistics item");
    if (!isIsoDate(stat.date)) {
      throw new SourceError("Webmaster: invalid API response (statistics.date must be YYYY-MM-DD).", {
        source: "webmaster",
        code: "INVALID_RESPONSE",
      });
    }
    if (typeof stat.field !== "string" || !STAT_FIELDS.has(stat.field)) {
      throw new SourceError("Webmaster: invalid API response (unknown statistics.field).", {
        source: "webmaster",
        code: "INVALID_RESPONSE",
      });
    }
    // A missing value stays null; it is never replaced with 0. A real 0 stays 0.
    const value =
      stat.value === undefined || stat.value === null ? null : strictNumber(stat.value, "statistics.value");
    return {date: stat.date, field: stat.field, value};
  });

  const normalized = {text_indicator: {type: indicator.type, value: indicator.value}, statistics};
  if (record.popular_complementary_indicator !== undefined) {
    const complementary = requireRecord(record.popular_complementary_indicator, "popular_complementary_indicator");
    if (
      typeof complementary.type !== "string" ||
      !INDICATORS.has(complementary.type) ||
      typeof complementary.value !== "string"
    ) {
      throw new SourceError("Webmaster: invalid API response (popular_complementary_indicator).", {
        source: "webmaster",
        code: "INVALID_RESPONSE",
      });
    }
    normalized.popular_complementary_indicator = {type: complementary.type, value: complementary.value};
  }
  return normalized;
}

function validateHistoryPoint(item, label) {
  const point = requireRecord(item, `${label} item`);
  if (!isHistoryDate(point.date)) {
    throw new SourceError(`Webmaster: invalid API response (${label}.date).`, {
      source: "webmaster",
      code: "INVALID_RESPONSE",
    });
  }
  return {date: point.date, value: strictInteger(point.value, `${label}.value`)};
}

function validateIndexingHistory(data) {
  const record = requireRecord(data, "indexing history");
  const indicators = requireRecord(record.indicators, "indicators");
  const normalized = {};
  for (const [key, series] of Object.entries(indicators)) {
    if (!INDEXING_STATUSES.has(key)) {
      throw new SourceError("Webmaster: invalid API response (unknown indexing indicator).", {
        source: "webmaster",
        code: "INVALID_RESPONSE",
      });
    }
    normalized[key] = requireArray(series, `indicators.${key}`).map(item => validateHistoryPoint(item, key));
  }
  return {indicators: normalized};
}

function validateInSearchHistory(data) {
  const record = requireRecord(data, "in-search history");
  return {history: requireArray(record.history, "history").map(item => validateHistoryPoint(item, "history"))};
}

export function createWebmasterClient({
  token,
  hostId,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  now = () => Date.now(),
  budget = null,
} = {}) {
  token = clean(token);
  hostId = clean(hostId);
  let pausedReason = null;
  let pausedScope = "source";
  let identity;

  const secrets = [token, hostId].filter(Boolean);
  const fail = (message, extra = {}) =>
    new SourceError(redactSecrets(message, secrets), {source: "webmaster", ...extra});

  function pause(reason, scope) {
    pausedReason = reason;
    pausedScope = scope;
    budget?.block("webmaster", reason);
  }

  function assertActive() {
    const reason = pausedReason ?? (budget?.isBlocked("webmaster") ? "a previous HTTP 401/403/429" : null);
    if (reason) {
      throw fail(`Webmaster: paused after ${reason}; no automatic retries in this run.`, {
        code: "SOURCE_PAUSED", scope: pausedScope, reason, skipped: true,
      });
    }
  }

  async function request(path, {body, searchParams} = {}) {
    if (!token || !hostId) {
      throw fail("Webmaster: configure WEBMASTER_OAUTH_TOKEN and WEBMASTER_HOST_ID locally.", {
        code: "NOT_CONFIGURED", scope: "source", skipped: true,
      });
    }
    assertActive();
    budget?.consume("webmaster");
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(searchParams ?? {})) {
      if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    let response;
    try {
      response = await fetchImpl(BASE + path + suffix, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: "OAuth " + token,
          Accept: "application/json",
          ...(body === undefined ? {} : {"Content-Type": "application/json; charset=UTF-8"}),
        },
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw fail("Webmaster: network, redirect or timeout error.", {code: "NETWORK", httpAttempts: 1});
    }

    if (!response.ok) {
      let errorCode = null;
      let errorMessage = null;
      const blocking = [401, 403, 429].includes(response.status);
      const errorScope = response.status === 403 && path.includes("/hosts/") ? "host" : "source";
      const reason = blocking ? "HTTP " + response.status : null;
      if (blocking) pause(reason, errorScope);
      try {
        const text = await response.text();
        const parsed = text ? JSON.parse(text) : null;
        if (isRecord(parsed)) {
          if (typeof parsed.error_code === "string" && /^[A-Z0-9_]+$/.test(parsed.error_code)) {
            errorCode = parsed.error_code;
          }
          if (typeof parsed.error_message === "string") {
            errorMessage = redactSecrets(parsed.error_message, secrets)
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 240);
          }
        }
      } catch {
        errorCode = null;
        errorMessage = null;
      }
      const detail = errorMessage ? ` ${errorMessage.replace(/[.\s]+$/, "")}.` : "";
      throw fail(
        `Webmaster: HTTP ${response.status}${errorCode ? ` (${errorCode})` : ""}.${detail} ` +
          guidanceFor(errorCode) +
          ([401, 403, 429].includes(response.status) ? " Source paused for this run." : ""),
        {
          status: response.status, code: "HTTP_ERROR", scope: blocking ? errorScope : "request",
          reason, providerCode: errorCode, httpAttempts: 1,
        },
      );
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw fail("Webmaster: invalid JSON response.", {code: "INVALID_JSON", status: response.status, httpAttempts: 1});
    }
    if (!isRecord(data)) {
      throw fail("Webmaster: invalid API response.", {
        code: "INVALID_RESPONSE", status: response.status, httpAttempts: 1,
      });
    }
    if (data.error_code) {
      const detail =
        typeof data.error_message === "string"
          ? ` ${redactSecrets(data.error_message, secrets).replace(/\s+/g, " ").trim().slice(0, 240)}`
          : "";
      throw fail(
        `Webmaster: API returned an error payload for a successful HTTP status (${data.error_code}).${detail}`,
        {code: "INVALID_RESPONSE", status: response.status, httpAttempts: 1},
      );
    }
    return {data, status: response.status};
  }

  async function discover() {
    const {data: user, status: userHttpStatus} = await request("/user");
    const uid = String(user.user_id ?? "");
    if (!/^\d+$/.test(uid) || (typeof user.user_id === "number" && !Number.isSafeInteger(user.user_id))) {
      throw fail("Webmaster: invalid user ID.", {code: "INVALID_RESPONSE", status: userHttpStatus, httpAttempts: 1});
    }
    const {data: {hosts}, status: hostsHttpStatus} = await request(`/user/${uid}/hosts`);
    if (!Array.isArray(hosts)) {
      throw fail("Webmaster: invalid hosts response.", {code: "INVALID_RESPONSE", status: hostsHttpStatus, httpAttempts: 1});
    }
    const host = hosts.find(item => item?.host_id === hostId && item?.verified === true);
    if (!host) {
      throw fail("Webmaster: configured host is not verified for this account.", {
        code: "HOST_NOT_VERIFIED", scope: "host", status: hostsHttpStatus, httpAttempts: 1,
      });
    }
    return {
      path: `/user/${uid}/hosts/${encodeURIComponent(hostId)}`,
      host_id: hostId,
      site_url: typeof host.ascii_host_url === "string" ? host.ascii_host_url : null,
    };
  }

  async function scope() {
    assertActive();
    if (!identity) {
      identity = discover().catch(error => {
        identity = undefined;
        throw error;
      });
    }
    return identity;
  }

  async function read(suffix, {searchParams = null, body, validate = null} = {}) {
    const host = await scope();
    const {data, status} = await request(host.path + suffix, {searchParams, body});
    let result;
    try {
      result = validate ? validate(data) : data;
    } catch (error) {
      if (error instanceof SourceError) {
        error.status = status;
        error.httpAttempts = 1;
      }
      throw error;
    }
    return {
      host_id: host.host_id,
      fetched_at: new Date(now()).toISOString(),
      parameters: body ?? searchParams ?? {},
      data: result,
    };
  }

  function historyInput(input = {}) {
    const dateFrom = input?.date_from;
    const dateTo = input?.date_to;
    validateDateRange(dateFrom, dateTo);
    return {
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
    };
  }

  async function analytics({
    text_indicator = "QUERY",
    region_ids = [],
    device_type_indicator = "ALL",
    offset = 0,
    limit = 20,
  } = {}) {
    if (
      !INDICATORS.has(text_indicator) ||
      !DEVICE_TYPES.has(device_type_indicator) ||
      !Array.isArray(region_ids) ||
      region_ids.length > 20 ||
      !region_ids.every(value => Number.isSafeInteger(value) && value > 0) ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 2147483647 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > LOCAL_ANALYTICS_LIMIT
    ) {
      throw fail("Webmaster: invalid analytics parameters.", {code: "INVALID_ARGUMENT"});
    }

    const body = {
      text_indicator,
      device_type_indicator,
      search_location: "WEB_LOCATION",
      offset,
      limit,
      ...(region_ids.length ? {region_ids} : {}),
    };
    const {data, ...metadata} = await read("/query-analytics/list", {
      body,
      validate: payload => {
        const rows = requireArray(payload.text_indicator_to_statistics, "text_indicator_to_statistics");
        const count = strictInteger(payload.count, "count");
        if (rows.length > limit) {
          throw fail("Webmaster: analytics response returned more rows than the requested local limit.", {
            code: "INVALID_RESPONSE",
          });
        }
        return {count, rows: rows.map(row => validateAnalyticsRow(row, text_indicator))};
      },
    });
    const {count, rows: normalizedRows} = data;
    const nextOffset =
      normalizedRows.length > 0 && offset + normalizedRows.length < count
        ? offset + normalizedRows.length
        : null;
    return {
      ...metadata,
      count,
      returned_count: normalizedRows.length,
      offset,
      limit,
      next_offset: nextOffset,
      incomplete: normalizedRows.length === 0 && offset < count,
      completeness: {
        api_count: count,
        returned_count: normalizedRows.length,
        next_offset: nextOffset,
        incomplete: normalizedRows.length === 0 && offset < count,
        api_limit: API_ANALYTICS_LIMIT,
        local_safety_limit: LOCAL_ANALYTICS_LIMIT,
      },
      rows: normalizedRows,
    };
  }

  return {
    secrets,
    status: async () => {
      const host = await scope();
      return {host_id: host.host_id, site_url: host.site_url, verified: true};
    },
    summary: () => read("/summary"),
    diagnostics: () => read("/diagnostics"),
    indexingHistory: async input => {
      const params = historyInput(input);
      return read("/indexing/history", {searchParams: params, validate: validateIndexingHistory});
    },
    inSearchHistory: async input => {
      const params = historyInput(input);
      return read("/search-urls/in-search/history", {searchParams: params, validate: validateInSearchHistory});
    },
    analytics,
  };
}
