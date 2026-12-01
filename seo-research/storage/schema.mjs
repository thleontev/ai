// SQLite schema for the SEO Research local history.
//
// Scope rules:
// - every child row carries site_id and is linked with composite FKs, so rows
//   from two sites cannot be joined accidentally;
// - observations are append-only: a new call_id is a new revision, the same
//   call_id with the same normalized payload is a no-op, and the same call_id
//   with different content is rejected by the importer;
// - all timestamps are UTC ISO strings, all source calendar dates stay native
//   YYYY-MM-DD strings;
// - NULL means "unknown / not provided". A real zero stays 0. Empty selections
//   are represented by source_calls.status = 'EMPTY', never by fake zero rows.

export const MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: "initial",
    sql: `
      CREATE TABLE sites (
        site_id TEXT PRIMARY KEY,
        canonical_origin TEXT NOT NULL UNIQUE,
        label TEXT,
        webmaster_host_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED', 'ABORTED')),
        goal TEXT,
        skill TEXT,
        skill_version TEXT,
        region_scope TEXT,
        agreed_limits TEXT,
        UNIQUE (site_id, run_id),
        FOREIGN KEY (site_id) REFERENCES sites(site_id) ON DELETE RESTRICT
      );

      CREATE TABLE keywords (
        keyword_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        phrase TEXT NOT NULL,
        normalized_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (site_id, keyword_id),
        UNIQUE (site_id, normalized_key),
        FOREIGN KEY (site_id) REFERENCES sites(site_id) ON DELETE RESTRICT
      );

      -- One row per concrete source call. Metrics live in child tables only.
      CREATE TABLE source_calls (
        call_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        keyword_id TEXT,
        source TEXT NOT NULL CHECK (source IN ('wordstat', 'search', 'webmaster', 'public_web')),
        method TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('SUCCESS', 'EMPTY', 'PARTIAL', 'ERROR', 'BLOCKED', 'SUBMITTED', 'UNKNOWN')
        ),
        error_code TEXT,
        count INTEGER,
        returned_count INTEGER,
        offset INTEGER,
        limit_value INTEGER,
        next_offset INTEGER,
        completeness TEXT,
        comparison_scope TEXT NOT NULL,
        params_json TEXT NOT NULL,
        data_cutoff_date TEXT,
        data_freshness TEXT,
        as_of TEXT,
        found_text TEXT,
        empty_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (empty_confirmed IN (0, 1)),
        evidence_ref TEXT,
        payload_hash TEXT NOT NULL,
        UNIQUE (site_id, call_id),
        FOREIGN KEY (site_id, run_id) REFERENCES runs(site_id, run_id) ON DELETE RESTRICT,
        FOREIGN KEY (site_id, keyword_id) REFERENCES keywords(site_id, keyword_id) ON DELETE RESTRICT
      );

      CREATE INDEX idx_source_calls_site_method
        ON source_calls(site_id, source, method, collected_at);

      CREATE TABLE demand_observations (
        observation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        row_key TEXT NOT NULL,
        site_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        keyword_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        match_type TEXT NOT NULL CHECK (
          match_type IN ('BROAD', 'RETURNED', 'ASSOCIATION', 'DYNAMICS', 'DISTRIBUTION')
        ),
        subject TEXT,
        region_id TEXT,
        region_scope TEXT NOT NULL,
        device_scope TEXT NOT NULL,
        date_from TEXT,
        date_to TEXT,
        stat_date TEXT,
        as_of TEXT,
        value_num REAL,
        value_text TEXT,
        unit TEXT,
        evidence_ref TEXT,
        UNIQUE (call_id, row_key),
        FOREIGN KEY (site_id, call_id) REFERENCES source_calls(site_id, call_id) ON DELETE RESTRICT,
        FOREIGN KEY (site_id, keyword_id) REFERENCES keywords(site_id, keyword_id) ON DELETE RESTRICT
      );

      CREATE INDEX idx_demand_lookup
        ON demand_observations(site_id, keyword_id, metric, match_type, stat_date);

      CREATE TABLE serp_results (
        row_key TEXT NOT NULL,
        site_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        keyword_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        page INTEGER NOT NULL,
        url TEXT NOT NULL,
        domain TEXT,
        title TEXT,
        confirmed_empty INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_empty IN (0, 1)),
        evidence_ref TEXT,
        PRIMARY KEY (call_id, row_key),
        FOREIGN KEY (site_id, call_id) REFERENCES source_calls(site_id, call_id) ON DELETE RESTRICT,
        FOREIGN KEY (site_id, keyword_id) REFERENCES keywords(site_id, keyword_id) ON DELETE RESTRICT
      );

      CREATE INDEX idx_serp_lookup ON serp_results(site_id, keyword_id, page);

      -- One row per (indicator text, native stat date, metric field). QUERY and
      -- URL stay separate; rows are never combined into a query x URL table.
      CREATE TABLE webmaster_daily (
        row_key TEXT NOT NULL,
        site_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        indicator TEXT NOT NULL CHECK (indicator IN ('QUERY', 'URL')),
        text_value TEXT NOT NULL,
        stat_date TEXT NOT NULL,
        metric_field TEXT NOT NULL CHECK (
          metric_field IN ('CLICKS', 'POSITION', 'IMPRESSIONS', 'CTR', 'DEMAND')
        ),
        device_scope TEXT NOT NULL,
        region_scope TEXT NOT NULL,
        placement TEXT NOT NULL,
        offset_value INTEGER,
        limit_value INTEGER,
        value_num REAL,
        evidence_ref TEXT,
        PRIMARY KEY (call_id, row_key),
        FOREIGN KEY (site_id, call_id) REFERENCES source_calls(site_id, call_id) ON DELETE RESTRICT
      );

      CREATE INDEX idx_webmaster_daily_lookup
        ON webmaster_daily(site_id, indicator, metric_field, stat_date);

      -- Webmaster diagnostics/history states. ABSENT and NOT_APPLICABLE are
      -- distinct values and neither proves that a site is healthy.
      CREATE TABLE site_health (
        row_key TEXT NOT NULL,
        site_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('SITE', 'URL')),
        metric TEXT NOT NULL,
        status TEXT,
        severity TEXT,
        stat_date TEXT,
        value_num REAL,
        value_text TEXT,
        evidence_ref TEXT,
        PRIMARY KEY (call_id, row_key),
        FOREIGN KEY (site_id, call_id) REFERENCES source_calls(site_id, call_id) ON DELETE RESTRICT
      );

      CREATE INDEX idx_site_health_lookup ON site_health(site_id, metric, observed_at);

      CREATE TABLE changes (
        change_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PLANNED', 'PUBLISHED', 'REVERTED', 'CANCELLED')),
        urls_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        commit_ref TEXT,
        pr_ref TEXT,
        release_ref TEXT,
        hypothesis TEXT,
        target_kpi TEXT,
        planned_at TEXT,
        published_at TEXT,
        reverted_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (site_id, change_id),
        FOREIGN KEY (site_id) REFERENCES sites(site_id) ON DELETE RESTRICT
      );

      CREATE TABLE decisions (
        decision_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        run_id TEXT,
        subject TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        action TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED', 'IMPLEMENTED')),
        created_at TEXT NOT NULL,
        UNIQUE (site_id, decision_id),
        FOREIGN KEY (site_id) REFERENCES sites(site_id) ON DELETE RESTRICT,
        FOREIGN KEY (site_id, run_id) REFERENCES runs(site_id, run_id) ON DELETE RESTRICT
      );
    `,
  },
  {
    version: 2,
    name: "journal_status_history",
    sql: `
      ALTER TABLE decisions ADD COLUMN status_history TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE changes ADD COLUMN status_history TEXT NOT NULL DEFAULT '[]';
    `,
  },
]);

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
