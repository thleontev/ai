// Database bootstrap and transactional migrations for the SEO Research store.
//
// Uses the built-in node:sqlite DatabaseSync (Node >= 22.13). No npm driver,
// no server, no extension. WAL is enabled only for a real local file.

import {DatabaseSync} from "node:sqlite";
import {mkdirSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {MIGRATIONS, SCHEMA_VERSION} from "./schema.mjs";

export const DEFAULT_DB_PATH = fileURLToPath(new URL("../data/seo-research.sqlite", import.meta.url));

export class SchemaError extends Error {
  constructor(message, details = {}) {
    super(String(message));
    this.name = "SchemaError";
    this.code = "SCHEMA_ERROR";
    Object.assign(this, details);
  }
}

export function schemaVersion(db) {
  const row = db.prepare("PRAGMA user_version").get();
  return Number(row?.user_version ?? 0);
}

function applyMigrations(db) {
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new SchemaError(
      `Database schema version ${current} is newer than this code supports (${SCHEMA_VERSION}); refusing to open it.`,
      {current, supported: SCHEMA_VERSION},
    );
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      // version is an integer constant from our own code, not user input
      db.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure and surface the original error
      }
      throw new SchemaError(`Migration ${migration.version} (${migration.name}) failed: ${error.message}`, {
        cause: error,
        migration: migration.version,
      });
    }
  }
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // original error matters more
    }
    throw error;
  }
}

export function openDatabase({path = DEFAULT_DB_PATH, busyTimeoutMs = 5000} = {}) {
  if (typeof path !== "string" || path.trim() === "") {
    throw new SchemaError("Database path must be a non-empty string.");
  }
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 100 || busyTimeoutMs > 60000) {
    throw new SchemaError("busyTimeoutMs must be an integer in 100..60000.");
  }
  const location = path === ":memory:" ? path : resolve(path);
  if (location !== ":memory:") mkdirSync(dirname(location), {recursive: true});

  const db = new DatabaseSync(location);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (location !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    applyMigrations(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function databaseInfo(db) {
  const foreignKeys = Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys ?? 0);
  const journalMode = String(db.prepare("PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase();
  return {
    schemaVersion: schemaVersion(db),
    supportedSchemaVersion: SCHEMA_VERSION,
    foreignKeys: foreignKeys === 1,
    journalMode,
    sqliteVersion: String(db.prepare("SELECT sqlite_version() AS version").get()?.version ?? ""),
  };
}
