// Process-local request budget and source circuit breaker.
//
// The counters protect against runaway retries and accidental paid traffic in a
// single MCP process. They are NOT a provider quota, billing ledger or
// long-term budget: restarting the process resets them, while provider quotas
// and charges do not reset.

import {SourceError} from "./errors.mjs";

const HTTP_LABELS = {
  wordstat: "Wordstat API",
  search: "Search API",
  webmaster: "Webmaster API",
};

const PAID_CONFIG = {
  wordstat: {
    label: "Wordstat API",
    allowEnv: "WORDSTAT_ALLOW_PAID",
    limitEnv: "WORDSTAT_MAX_PAID_REQUESTS",
  },
  search: {
    label: "Search API",
    allowEnv: "SEARCH_API_ALLOW_PAID",
    limitEnv: "SEARCH_API_MAX_PAID_REQUESTS",
  },
};

export function parseFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

export function parseNonNegativeInteger(value, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return fallback;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export function positiveInteger(value, fallback) {
  const parsed = parseNonNegativeInteger(value, 0);
  return parsed > 0 ? parsed : fallback;
}

export function createBudget({env = process.env} = {}) {
  const limits = {
    wordstat: positiveInteger(env.WORDSTAT_MAX_HTTP_ATTEMPTS, 120),
    search: positiveInteger(env.SEARCH_MAX_HTTP_ATTEMPTS, 120),
    webmaster: positiveInteger(env.WEBMASTER_MAX_HTTP_ATTEMPTS, 60),
  };
  const used = {wordstat: 0, search: 0, webmaster: 0};
  const blocked = {wordstat: null, search: null, webmaster: null};
  const paid = {};

  for (const [source, config] of Object.entries(PAID_CONFIG)) {
    paid[source] = {
      allowed: parseFlag(env[config.allowEnv]),
      limit: parseNonNegativeInteger(env[config.limitEnv], 0),
      used: 0,
    };
  }

  const httpLabel = source => HTTP_LABELS[source] ?? source;

  function assertOpen(source) {
    const reason = blocked[source];
    if (reason) {
      throw new SourceError(
        `${httpLabel(source)}: source paused after ${reason}; no automatic retries in this run.`,
        {source, code: "SOURCE_PAUSED", scope: "source", reason, skipped: true},
      );
    }
  }

  function consume(source) {
    assertOpen(source);
    if (used[source] >= limits[source]) {
      throw new SourceError(
        `${httpLabel(source)}: local HTTP attempt limit exhausted (${used[source]}/${limits[source]}). ` +
          "Counters are in memory and reset only when the MCP process restarts; raise the limit deliberately if needed.",
        {source, code: "BUDGET_EXHAUSTED", scope: "source", reason: "HTTP_ATTEMPT_LIMIT", skipped: true},
      );
    }
    used[source] += 1;
  }

  function paidConfig(source) {
    const config = PAID_CONFIG[source];
    if (!config) {
      throw new SourceError(`Unknown paid source: ${source}.`, {code: "INVALID_CONFIGURATION"});
    }
    return config;
  }

  function assertPaidAllowed(source, count = 1) {
    const config = paidConfig(source);
    const state = paid[source];
    if (!state.allowed) {
      throw new SourceError(
        `${config.label}: paid requests are disabled locally. Set ${config.allowEnv}=true and ` +
          `${config.limitEnv}>0 after a budget is approved; no request was sent.`,
        {source, code: "PAID_DISABLED", scope: "source", reason: "PAID_GATE_CLOSED", skipped: true},
      );
    }
    if (state.limit <= 0) {
      throw new SourceError(
        `${config.label}: local paid request limit is not configured. Set ${config.limitEnv}>0; no request was sent.`,
        {source, code: "PAID_DISABLED", scope: "source", reason: "PAID_GATE_CLOSED", skipped: true},
      );
    }
    if (state.used + count > state.limit) {
      throw new SourceError(
        `${config.label}: local paid request limit would be exceeded (used ${state.used} of ${state.limit}, ` +
          `requested ${count}). The counter is in memory; restarting it does not restore provider quota or billing.`,
        {source, code: "BUDGET_EXHAUSTED", scope: "source", reason: "PAID_ATTEMPT_LIMIT", skipped: true},
      );
    }
  }

  function consumePaid(source, count = 1) {
    assertPaidAllowed(source, count);
    paid[source].used += count;
  }

  function block(source, reason) {
    blocked[source] = String(reason || "an error");
  }

  function isBlocked(source) {
    return Boolean(blocked[source]);
  }

  function snapshot() {
    const sources = {};
    for (const source of ["wordstat", "search", "webmaster"]) {
      sources[source] = {
        http_attempts_used: used[source],
        http_attempts_limit: limits[source],
        http_attempts_remaining: Math.max(0, limits[source] - used[source]),
        blocked: Boolean(blocked[source]),
        blocked_after: blocked[source],
      };
    }
    const paidRequests = {};
    for (const [source, config] of Object.entries(PAID_CONFIG)) {
      paidRequests[source] = {
        allowed: paid[source].allowed,
        used: paid[source].used,
        limit: paid[source].limit,
        remaining: Math.max(0, paid[source].limit - paid[source].used),
        allow_env: config.allowEnv,
        limit_env: config.limitEnv,
        note:
          source === "wordstat"
            ? "GetRegionsTree is free; GetTop/GetDynamics/GetRegionsDistribution are billable."
            : "Search API submissions are billable.",
      };
    }
    return {
      mode: "in-memory",
      resets_on: "MCP process restart",
      paid_requests: paidRequests,
      sources,
    };
  }

  function usage() {
    const paidRequests = {};
    for (const source of Object.keys(PAID_CONFIG)) {
      paidRequests[source] = {
        used: paid[source].used,
        limit: paid[source].limit,
        remaining: Math.max(0, paid[source].limit - paid[source].used),
      };
    }
    return {
      paid_requests: paidRequests,
      http_attempts: {
        wordstat: used.wordstat,
        search: used.search,
        webmaster: used.webmaster,
      },
    };
  }

  return {limits, assertOpen, consume, assertPaidAllowed, consumePaid, block, isBlocked, snapshot, usage};
}
