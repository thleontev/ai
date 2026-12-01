// Input validation, canonicalization and redaction for the local store.
//
// The agent never sends SQL. Importers read only allowlisted fields, validate
// their types and lengths, canonicalize scopes so comparisons are exact, and
// drop credentials/secret query parameters from URLs and evidence references.

const SENSITIVE_QUERY_KEYS = new Set([
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "code",
  "key",
  "password",
  "secret",
  "session",
  "sessionid",
  "sid",
  "signature",
  "sig",
  "token",
]);

const SECRET_TEXT_PATTERNS = [
  /\b(?:Api-Key|OAuth|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /[?&](?:access_token|api_key|apikey|token|secret|password)=[^&\s]+/i,
  /["']?folder[_-]?id["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{8,}/i,
];

const CREDENTIAL_ENV_NAMES = Object.freeze([
  "WEBMASTER_OAUTH_TOKEN",
  "WORDSTAT_API_KEY",
  "SEARCH_API_KEY",
]);

let configuredKnownSecrets = [];

// Optional explicit configuration for library users. CLI/library default also
// reads credential env names on each check, so temporary test env is honored.
export function setKnownSecrets(values = []) {
  configuredKnownSecrets = (Array.isArray(values) ? values : [])
    .filter(value => typeof value === "string" && value.trim().length >= 8)
    .map(value => value.trim());
}

function knownSecretValues(env = process.env) {
  const values = [
    ...configuredKnownSecrets,
    ...CREDENTIAL_ENV_NAMES.map(name => (typeof env?.[name] === "string" ? env[name] : null)),
  ];
  return [...new Set(values.filter(value => typeof value === "string" && value.trim().length >= 8))];
}

function decodedVariants(value) {
  const variants = [value];
  try {
    const decoded = decodeURIComponent(value);
    if (decoded !== value) variants.push(decoded);
  } catch {
    // malformed escape sequences are still checked as-is
  }
  return variants;
}

function containsKnownSecret(value) {
  const variants = decodedVariants(value);
  return knownSecretValues().some(secret => variants.some(text => text.includes(secret)));
}

export class ValidationError extends Error {
  constructor(message, details = {}) {
    super(String(message));
    this.name = "ValidationError";
    this.code = "INVALID_INPUT";
    Object.assign(this, details);
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertObject(value, label) {
  if (!isPlainObject(value)) throw new ValidationError(`${label}: expected a JSON object.`);
  return value;
}

export function assertArray(value, label) {
  if (!Array.isArray(value)) throw new ValidationError(`${label}: expected an array.`);
  return value;
}

export function assertText(value, label, {min = 1, max = 400, required = true} = {}) {
  if (value === undefined || value === null) {
    if (required) throw new ValidationError(`${label}: required.`);
    return null;
  }
  if (typeof value !== "string") throw new ValidationError(`${label}: expected a string.`);
  const text = value.trim();
  if (text.length < min || text.length > max) {
    throw new ValidationError(`${label}: expected ${min}-${max} characters.`);
  }
  return text;
}

export function assertOptionalText(value, label, {max = 400} = {}) {
  return assertText(value, label, {min: 0, max, required: false});
}

export function assertIdentifier(value, label, pattern, {max = 128} = {}) {
  const text = assertText(value, label, {min: 1, max});
  if (!pattern.test(text)) throw new ValidationError(`${label}: unsupported characters or format.`);
  return text;
}

export const SITE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

export function assertSiteId(value) {
  return assertIdentifier(value, "site_id", SITE_ID_PATTERN, {max: 64});
}

export function assertCallId(value) {
  return assertIdentifier(value, "call_id", CALL_ID_PATTERN, {max: 128});
}

export function assertCalendarDate(value, label) {
  const text = assertText(value, label, {min: 10, max: 10});
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new ValidationError(`${label}: expected YYYY-MM-DD.`);
  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new ValidationError(`${label}: invalid calendar date.`);
  }
  return text;
}

export function assertOptionalCalendarDate(value, label) {
  if (value === undefined || value === null || value === "") return null;
  return assertCalendarDate(value, label);
}

export function normalizeInstant(value, label) {
  const text = assertText(value, label, {min: 20, max: 40});
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) throw new ValidationError(`${label}: expected an ISO date-time.`);
  return parsed.toISOString();
}

export function nowIso(clock = Date.now) {
  return new Date(clock()).toISOString();
}

export function normalizeOrigin(value) {
  const text = assertText(value, "canonical_origin", {max: 300});
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError("canonical_origin: expected an absolute http(s) URL.");
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new ValidationError("canonical_origin: only http and https are supported.");
  }
  if (url.username || url.password) {
    throw new ValidationError("canonical_origin: credentials are not allowed.");
  }
  return url.origin;
}

// Yandex Webmaster host IDs look like "https:example.org:443". Canonicalize the
// scheme/hostname/port (including IDN and default ports) so origin binding and
// duplicate-host checks are exact.
export function normalizeWebmasterHostId(value) {
  const text = assertText(value, "webmaster_host_id", {max: 200});
  const match = /^(https?):([^/?#]+)$/i.exec(text);
  if (!match) {
    throw new ValidationError("webmaster_host_id: expected https:host[:port].");
  }
  let url;
  try {
    url = new URL(`${match[1].toLowerCase()}://${match[2]}`);
  } catch {
    throw new ValidationError("webmaster_host_id: invalid host or port.");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new ValidationError("webmaster_host_id: only scheme, host and port are allowed.");
  }
  const scheme = url.protocol.slice(0, -1);
  const hostname = url.hostname;
  const defaultPort = scheme === "https" ? "443" : "80";
  const port = url.port || defaultPort;
  const origin = `${scheme}://${hostname}${port === defaultPort ? "" : `:${port}`}`;
  return {hostId: `${scheme}:${hostname}:${port}`, origin};
}

export function normalizeKeyword(value) {
  const phrase = assertNoSecrets(assertText(value, "keyword", {max: 400}), "keyword");
  return {phrase, normalizedKey: phrase.toLowerCase().replace(/\s+/g, " ").trim()};
}

export function normalizeRegionScope(regions) {
  if (regions === undefined || regions === null) return ["ALL"];
  assertArray(regions, "request.regions");
  const values = [];
  for (const item of regions) {
    if (typeof item !== "string" && typeof item !== "number") {
      throw new ValidationError("request.regions: expected string or numeric region IDs.");
    }
    const text = String(item).trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(text)) {
      throw new ValidationError("request.regions: unsupported region ID format.");
    }
    values.push(text);
  }
  const unique = [...new Set(values)].sort();
  return unique.length ? unique : ["ALL"];
}

export function normalizeDeviceScope(devices) {
  if (devices === undefined || devices === null) return ["ALL"];
  assertArray(devices, "request.devices");
  const values = [];
  for (const item of devices) {
    const text = assertText(item, "request.devices[]", {max: 40});
    if (!/^(?:DEVICE_[A-Z]+|ALL|DESKTOP|MOBILE_AND_TABLET|MOBILE|TABLET)$/.test(text)) {
      throw new ValidationError("request.devices: unsupported device value.");
    }
    values.push(text);
  }
  const unique = [...new Set(values)].sort();
  if (unique.length > 1 && unique.includes("ALL")) {
    throw new ValidationError("request.devices: ALL cannot be combined with specific devices.");
  }
  return unique.length ? unique : ["ALL"];
}

// Stable JSON for hashes and compatibility scopes.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  if (value === undefined) return "null";
  return JSON.stringify(value);
}

export function sanitizeUrl(value, label = "url") {
  const text = assertText(value, label, {max: 2048});
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError(`${label}: expected an absolute URL.`);
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new ValidationError(`${label}: only http and https URLs are stored.`);
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  const normalized = url.toString();
  assertNoSecrets(normalized, label);
  return normalized;
}

export function sanitizeDomain(value) {
  const text = assertText(value, "domain", {max: 255});
  if (!/^[a-z0-9.-]+$/i.test(text) || !text.includes(".")) {
    throw new ValidationError("domain: unsupported format.");
  }
  return text.toLowerCase();
}

export function sanitizeEvidenceRef(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = assertText(value, "evidence_ref", {max: 300});
  if (/^https?:\/\//i.test(text)) {
    return sanitizeUrl(text, "evidence_ref");
  }
  const cleaned = text.split(/[?#]/)[0];
  if (!cleaned || /[\u0000-\u001F]/.test(cleaned)) {
    throw new ValidationError("evidence_ref: invalid local reference.");
  }
  return assertNoSecrets(cleaned, "evidence_ref");
}

// Defense in depth for free-text fields that reach the DB.
export function assertNoSecrets(value, label) {
  if (typeof value !== "string") return value;
  if (SECRET_TEXT_PATTERNS.some(pattern => pattern.test(value)) || containsKnownSecret(value)) {
    throw new ValidationError(`${label}: configured local credential or credential-like value is not stored.`);
  }
  return value;
}

// Parses a non-negative integer while preserving large integers as decimal text.
export function integerValue(value, label, {required = false} = {}) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    if (required) throw new ValidationError(`${label}: required.`);
    return {num: null, text: null};
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ValidationError(`${label}: expected a non-negative safe integer.`);
    }
    return {num: value, text: null};
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^\d+$/.test(text)) throw new ValidationError(`${label}: expected a non-negative integer.`);
    const parsed = Number(text);
    if (Number.isSafeInteger(parsed)) return {num: parsed, text: null};
    return {num: null, text};
  }
  throw new ValidationError(`${label}: unsupported numeric value.`);
}

export function decimalValue(value, label) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ValidationError(`${label}: expected a finite number.`);
    return value;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      throw new ValidationError(`${label}: expected a number.`);
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) throw new ValidationError(`${label}: number is not representable.`);
    return parsed;
  }
  throw new ValidationError(`${label}: unsupported numeric value.`);
}

export function datePart(value, label) {
  const instant = normalizeInstant(value, label);
  return instant.slice(0, 10);
}

export function safeErrorText(error) {
  let text = error instanceof Error ? error.message : String(error ?? "Unknown error");
  for (const pattern of SECRET_TEXT_PATTERNS) text = text.replace(pattern, "[redacted]");
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}
