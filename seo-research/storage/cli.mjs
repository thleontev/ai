#!/usr/bin/env node
// Bounded command-line interface for the local SEO Research store.
//
// Examples are documented in storage/README.md. The CLI accepts only fixed
// commands and normalized JSON objects; it never executes SQL supplied by the
// caller and never calls Yandex APIs.

import {readFileSync} from "node:fs";
import {DEFAULT_DB_PATH, databaseInfo, openDatabase} from "./db.mjs";
import {
  IMPORT_KINDS,
  StorageError,
  baselineStatus,
  compareCalls,
  getCall,
  getSite,
  importByKind,
  latestDemand,
  listCalls,
  listChanges,
  listDecisions,
  listSites,
  recordChange,
  recordDecision,
  registerSite,
  startRun,
  finishRun,
  storageSummary,
} from "./store.mjs";
import {ValidationError, isPlainObject, safeErrorText} from "./validate.mjs";

const USAGE = `Usage: node storage/cli.mjs <command> [options]

Commands:
  init                 Create or migrate the local database.
  schema               Show schema version, FK and journal mode.
  site-add             --site-id <id> --origin <https://example.com> [--label <text>] [--host-id <id>]
  sites                List registered sites.
  site                 --site-id <id> Show one site.
  run-start            --site-id <id> --run-id <id> [--goal <text>] [--region-scope <json>]
  run-finish           --site-id <id> --run-id <id> --status COMPLETED|FAILED|ABORTED
  import               --site-id <id> --run-id <id> --call-id <id> --kind <kind> --file <result.json>
                       [--request <request.json>] [--evidence-ref <ref>] [--collected-at <iso>]
                       [--keyword <phrase>] [--http-status <n>] [--error-code <code>] [--method <name>]
                       [--host-id <webmaster-host-id>]
  calls                --site-id <id> [--limit <n>]
  call                 --site-id <id> --call-id <id>
  latest               --site-id <id> --keyword <phrase> [--limit <n>]
  baseline             --site-id <id>
  compare              --site-id <id> --baseline-call <id> --current-call <id>
  decision-add         --site-id <id> --decision-id <id> --subject <text> --action <text>
                       [--status PROPOSED|APPROVED|REJECTED|IMPLEMENTED] [--run-id <id>]
                       [--evidence-refs <json-array>] [--reason <text>]
  change-add           --site-id <id> --change-id <id> --summary <text>
                       [--status PLANNED|PUBLISHED|REVERTED|CANCELLED] [--urls <json-array>]
                       [--commit-ref <ref>] [--pr-ref <ref>] [--release-ref <ref>]
                       [--hypothesis <text>] [--target-kpi <text>]
                       [--planned-at <iso>] [--published-at <iso>] [--reverted-at <iso>]
  decisions            --site-id <id>
  changes              --site-id <id>
  summary              Row counts for the local database.

Every command accepts --db <path>; the default is data/seo-research.sqlite.
Import kinds: ${IMPORT_KINDS.join(", ")}.
`;

const ALLOWED = {
  init: ["db"],
  schema: ["db"],
  "site-add": ["db", "site-id", "origin", "label", "host-id"],
  sites: ["db"],
  site: ["db", "site-id"],
  "run-start": ["db", "site-id", "run-id", "goal", "skill", "skill-version", "region-scope", "agreed-limits"],
  "run-finish": ["db", "site-id", "run-id", "status"],
  import: ["db", "site-id", "run-id", "call-id", "kind", "file", "request", "collected-at", "evidence-ref", "keyword", "http-status", "error-code", "method", "host-id"],
  calls: ["db", "site-id", "limit"],
  call: ["db", "site-id", "call-id"],
  latest: ["db", "site-id", "keyword", "limit"],
  baseline: ["db", "site-id"],
  compare: ["db", "site-id", "baseline-call", "current-call"],
  "decision-add": ["db", "site-id", "decision-id", "run-id", "subject", "action", "reason", "status", "evidence-refs"],
  "change-add": ["db", "site-id", "change-id", "status", "summary", "urls", "commit-ref", "pr-ref", "release-ref", "hypothesis", "target-kpi", "planned-at", "published-at", "reverted-at"],
  decisions: ["db", "site-id"],
  changes: ["db", "site-id"],
  summary: ["db"],
};

function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (!item.startsWith("--")) throw new ValidationError(`Unexpected argument: ${item}`);
    const name = item.slice(2);
    if (!name) throw new ValidationError("Empty option name.");
    if (index + 1 < argv.length && !argv[index + 1].startsWith("--")) {
      flags[name] = argv[++index];
    } else {
      flags[name] = true;
    }
  }
  return flags;
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === true || String(value).trim() === "") {
    throw new ValidationError(`--${name} is required.`);
  }
  return String(value);
}

function optionalFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === true || String(value).trim() === "") return null;
  return String(value);
}

function integerFlag(flags, name) {
  const value = requireFlag(flags, name);
  if (!/^\d+$/.test(value)) throw new ValidationError(`--${name} must be a non-negative integer.`);
  return Number(value);
}

function readJson(path, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ValidationError(`${label}: cannot read file.`);
  }
  if (text.length > 2 * 1024 * 1024) throw new ValidationError(`${label}: file is too large.`);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ValidationError(`${label}: invalid JSON.`);
  }
  if (!isPlainObject(value)) throw new ValidationError(`${label}: expected a JSON object.`);
  return value;
}

function parseJsonFlag(flags, name, label) {
  const value = optionalFlag(flags, name);
  if (value === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ValidationError(`--${name}: invalid JSON.`);
  }
  return parsed;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function run(command, flags) {
  if (!Object.hasOwn(ALLOWED, command)) throw new ValidationError(`Unknown command: ${command}`);
  for (const key of Object.keys(flags)) {
    if (!ALLOWED[command].includes(key)) throw new ValidationError(`Unknown option for ${command}: --${key}`);
  }
  const path = optionalFlag(flags, "db") ?? DEFAULT_DB_PATH;
  const db = openDatabase({path});
  try {
    switch (command) {
      case "init":
        return {database: path, ...databaseInfo(db)};
      case "schema":
        return {database: path, ...databaseInfo(db)};
      case "site-add":
        return registerSite(db, {
          siteId: requireFlag(flags, "site-id"),
          origin: requireFlag(flags, "origin"),
          label: optionalFlag(flags, "label"),
          webmasterHostId: optionalFlag(flags, "host-id"),
        });
      case "sites":
        return {sites: listSites(db)};
      case "site": {
        const site = getSite(db, requireFlag(flags, "site-id"));
        if (!site) throw new ValidationError("site_id is not registered.");
        return {site};
      }
      case "run-start":
        return startRun(db, {
          siteId: requireFlag(flags, "site-id"),
          runId: requireFlag(flags, "run-id"),
          goal: optionalFlag(flags, "goal"),
          skill: optionalFlag(flags, "skill") ?? "seo-research",
          skillVersion: optionalFlag(flags, "skill-version"),
          regionScope: parseJsonFlag(flags, "region-scope", "region-scope"),
          agreedLimits: parseJsonFlag(flags, "agreed-limits", "agreed-limits"),
        });
      case "run-finish":
        return finishRun(db, {
          siteId: requireFlag(flags, "site-id"),
          runId: requireFlag(flags, "run-id"),
          status: requireFlag(flags, "status"),
        });
      case "import": {
        const kind = requireFlag(flags, "kind");
        if (!IMPORT_KINDS.includes(kind)) throw new ValidationError(`--kind: unsupported import kind.`);
        const needsResult = !["webmaster_error", "search_error", "wordstat_error"].includes(kind);
        const result = needsResult ? readJson(requireFlag(flags, "file"), "--file") : null;
        const request = optionalFlag(flags, "request") ? readJson(optionalFlag(flags, "request"), "--request") : null;
        const httpStatus = optionalFlag(flags, "http-status") === null ? undefined : integerFlag(flags, "http-status");
        return importByKind(db, kind, {
          siteId: requireFlag(flags, "site-id"),
          runId: requireFlag(flags, "run-id"),
          callId: requireFlag(flags, "call-id"),
          collectedAt: optionalFlag(flags, "collected-at") ?? undefined,
          evidenceRef: optionalFlag(flags, "evidence-ref"),
          keyword: optionalFlag(flags, "keyword") ?? undefined,
          request: request ?? undefined,
          result: result ?? undefined,
          httpStatus,
          errorCode: optionalFlag(flags, "error-code") ?? undefined,
          method: optionalFlag(flags, "method") ?? undefined,
          hostId: optionalFlag(flags, "host-id") ?? undefined,
        });
      }
      case "calls":
        return {calls: listCalls(db, {
          siteId: requireFlag(flags, "site-id"),
          limit: optionalFlag(flags, "limit") === null ? 50 : integerFlag(flags, "limit"),
        })};
      case "call": {
        const call = getCall(db, {
          siteId: requireFlag(flags, "site-id"),
          callId: requireFlag(flags, "call-id"),
        });
        if (!call) throw new ValidationError("call_id is not registered for this site.");
        return {call};
      }
      case "latest":
        return latestDemand(db, {
          siteId: requireFlag(flags, "site-id"),
          keyword: requireFlag(flags, "keyword"),
          limit: optionalFlag(flags, "limit") === null ? 20000 : integerFlag(flags, "limit"),
        });
      case "baseline":
        return baselineStatus(db, {siteId: requireFlag(flags, "site-id")});
      case "compare":
        return compareCalls(db, {
          siteId: requireFlag(flags, "site-id"),
          baselineCallId: requireFlag(flags, "baseline-call"),
          currentCallId: requireFlag(flags, "current-call"),
        });
      case "decision-add":
        return recordDecision(db, {
          siteId: requireFlag(flags, "site-id"),
          decisionId: requireFlag(flags, "decision-id"),
          runId: optionalFlag(flags, "run-id"),
          subject: requireFlag(flags, "subject"),
          action: requireFlag(flags, "action"),
          reason: optionalFlag(flags, "reason"),
          status: optionalFlag(flags, "status") ?? "PROPOSED",
          evidenceRefs: parseJsonFlag(flags, "evidence-refs", "evidence-refs") ?? [],
        });
      case "change-add":
        return recordChange(db, {
          siteId: requireFlag(flags, "site-id"),
          changeId: requireFlag(flags, "change-id"),
          status: optionalFlag(flags, "status") ?? "PLANNED",
          urls: parseJsonFlag(flags, "urls", "urls") ?? [],
          summary: requireFlag(flags, "summary"),
          commitRef: optionalFlag(flags, "commit-ref"),
          prRef: optionalFlag(flags, "pr-ref"),
          releaseRef: optionalFlag(flags, "release-ref"),
          hypothesis: optionalFlag(flags, "hypothesis"),
          targetKpi: optionalFlag(flags, "target-kpi"),
          plannedAt: optionalFlag(flags, "planned-at"),
          publishedAt: optionalFlag(flags, "published-at"),
          revertedAt: optionalFlag(flags, "reverted-at"),
        });
      case "decisions":
        return {decisions: listDecisions(db, {siteId: requireFlag(flags, "site-id")})};
      case "changes":
        return {changes: listChanges(db, {siteId: requireFlag(flags, "site-id")})};
      case "summary":
        return {database: path, ...databaseInfo(db), rows: storageSummary(db)};
      default:
        throw new ValidationError(`Unknown command: ${command}`);
    }
  } finally {
    db.close();
  }
}

const [command, ...rest] = process.argv.slice(2);
if (!command || command === "help" || command === "--help") {
  process.stdout.write(USAGE);
  process.exit(0);
}

try {
  const flags = parseArgs(rest);
  if (flags.help === true) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  print(run(command, flags));
} catch (error) {
  const code = error instanceof StorageError || error instanceof ValidationError ? error.code : "ERROR";
  process.stderr.write(`${code}: ${safeErrorText(error)}\n`);
  if (process.env.SEO_RESEARCH_DEBUG === "1" && error instanceof Error) process.stderr.write(`${error.stack}\n`);
  process.exit(1);
}
