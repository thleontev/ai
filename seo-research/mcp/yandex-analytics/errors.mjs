// Error helpers shared by the Yandex API and Webmaster clients.
// No raw response payloads, tokens, folder IDs or auth headers may reach MCP output.

export class SourceError extends Error {
  constructor(message, {source = null, status = null, code = null, indeterminate = false, retryable = false} = {}) {
    super(String(message));
    this.name = "SourceError";
    this.source = source;
    this.status = status;
    this.code = code;
    this.indeterminate = indeterminate;
    this.retryable = retryable;
  }
}

const SECRET_PATTERNS = [
  [/\b(Api-Key|OAuth|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]"],
  [/(["']?folder[_-]?id["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]+/gi, "$1[redacted]"],
  [/(["']?authorization["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, "$1[redacted]"],
];

// Redacts explicitly configured secrets and common credential shapes.
export function redactSecrets(value, secrets = []) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.trim().length < 4) continue;
    text = text.split(secret).join("[redacted]");
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ");
  return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

export function safeErrorMessage(error) {
  return error instanceof Error ? error.message : String(error ?? "Unexpected error");
}
