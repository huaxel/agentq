'use strict';

/**
 * Orchestrator database schema, connection setup, and additive migrations.
 * Requires node:sqlite (Node >= 22.5.0).
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL DEFAULT 'prompt',
  status          TEXT NOT NULL DEFAULT 'pending',
  priority        INTEGER NOT NULL DEFAULT 0,
  source          TEXT,
  repo            TEXT,
  issue_num       INTEGER,
  base_branch     TEXT,
  prompt          TEXT,
  depends_on      TEXT,
  model           TEXT,
  provider        TEXT,
  executor        TEXT,
  routing_policy  TEXT,
  callback_url    TEXT,
  trust_level     TEXT NOT NULL DEFAULT 'agent',
  approval_required INTEGER NOT NULL DEFAULT 0,
  approved_by     TEXT,
  approved_at     TEXT,
  claimed_by      TEXT,
  claim_token     TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  lease_expires_at TEXT,
  last_heartbeat_at TEXT,
  result          TEXT,
  created_at      TEXT NOT NULL,
  started_at      TEXT,
  finished_at     TEXT
);

CREATE TABLE IF NOT EXISTS task_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL,
  event       TEXT NOT NULL,
  payload     TEXT,
  created_at  TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id          TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  FOREIGN KEY (task_id) REFERENCES tasks(id),
  FOREIGN KEY (depends_on_task_id) REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS workers (
  id           TEXT PRIMARY KEY,
  name         TEXT,
  executor     TEXT,
  provider     TEXT,
  model        TEXT,
  capabilities TEXT,
  last_seen    TEXT
);

CREATE TABLE IF NOT EXISTS rate_limits (
  provider  TEXT NOT NULL,
  metric    TEXT NOT NULL,
  model     TEXT DEFAULT '',
  limit_val INTEGER NOT NULL,
  PRIMARY KEY (provider, metric, model)
);

CREATE TABLE IF NOT EXISTS rate_leases (
  id       TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model    TEXT,
  metric   TEXT NOT NULL,
  amount   REAL NOT NULL,
  task_id  TEXT,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_records (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         TEXT,
  provider        TEXT,
  model           TEXT,
  input_tokens    INTEGER DEFAULT 0,
  output_tokens   INTEGER DEFAULT 0,
  cache_tokens    INTEGER DEFAULT 0,
  cost            REAL DEFAULT 0,
  created_at      TEXT NOT NULL
);

-- One row per execution attempt per quota path: the runner records the
-- outcome right after the exit status is known. Routing folds a recent
-- window of these rows into per-path health (src/core/path-health.js) so a
-- path that keeps failing for infrastructure reasons sorts last.
-- ok means exit 0 (verification or not); timeout is exit 124 or a
-- runner timeout; error is any other non-zero exit; verify_failed is
-- exit 0 with failed verification: a task failure, not an infra failure,
-- so it never counts against the path.
CREATE TABLE IF NOT EXISTS path_outcomes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  path            TEXT NOT NULL,
  model           TEXT,
  task_id         TEXT,
  outcome         TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
-- outcome kinds: ok (exit 0), timeout (exit 124 or runner timeout), error
-- (any other non-zero exit), verify_failed (exit 0, failed verification — a
-- task failure, not infra, so it never counts against the path), and lost
-- (the attempt's lease expired with no completion report; recovery writes it).

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_claimed_by ON tasks(claimed_by);
CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_kind ON tasks(kind);
CREATE INDEX IF NOT EXISTS idx_tasks_approval ON tasks(approval_required, approved_by);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id);
CREATE INDEX IF NOT EXISTS idx_rate_leases_expires ON rate_leases(expires_at);
CREATE INDEX IF NOT EXISTS idx_path_outcomes_path_created ON path_outcomes(path, created_at);
-- The health window read and the retention prune both filter on created_at
-- alone, so the (path, created_at) index does not serve them.
CREATE INDEX IF NOT EXISTS idx_path_outcomes_created ON path_outcomes(created_at);

-- One row per outcome review: what a caller (a main assistant or a person)
-- thought of what a model produced. model is the runnable id the work ran
-- on; task_id is nullable because the work may not have gone through the
-- queue. tier is small|medium|big, verdict is accepted|accepted-with-fixes|
-- rejected. source is 'review' for a considered verdict; a failed
-- verification is folded in from path_outcomes (source 'verify'), never
-- written here. Routing folds these into per-(model key, tier) track records
-- (src/core/track-record.js).
CREATE TABLE IF NOT EXISTS reviews (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT,
  model       TEXT NOT NULL,
  tier        TEXT NOT NULL,
  verdict     TEXT NOT NULL,
  note        TEXT,
  reviewer    TEXT,
  source      TEXT NOT NULL DEFAULT 'review',
  created_at  TEXT NOT NULL,
  amended_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_reviews_model_tier ON reviews(model, tier);

CREATE TABLE IF NOT EXISTS jules_sessions (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  session_name    TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'UNKNOWN',
  phase           TEXT,
  pr_url          TEXT,
  claimed_by      TEXT,
  claim_token     TEXT,
  activity_count  INTEGER NOT NULL DEFAULT 0,
  last_activity   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_jules_sessions_task ON jules_sessions(task_id);
CREATE INDEX IF NOT EXISTS idx_jules_sessions_state ON jules_sessions(state);
`;

function openDb(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  // How long a claim waits for another process's write transaction before
  // reporting SQLITE_BUSY. AGENTQ_BUSY_TIMEOUT_MS bounds that wait (tests use
  // it to exercise contention without stalling for seconds).
  const busyTimeout = Number(process.env.AGENTQ_BUSY_TIMEOUT_MS);
  db.exec(`PRAGMA busy_timeout=${Number.isFinite(busyTimeout) && busyTimeout >= 0 ? busyTimeout : 5000}`);
  return db;
}

function initSchema(db) {
  db.exec(SCHEMA);
  // CREATE TABLE IF NOT EXISTS does not evolve existing databases — add new
  // columns idempotently for DBs created before they existed.
  const julesCols = db.prepare('PRAGMA table_info(jules_sessions)').all().map((c) => c.name);
  if (!julesCols.includes('claimed_by')) {
    db.exec('ALTER TABLE jules_sessions ADD COLUMN claimed_by TEXT');
  }
  if (!julesCols.includes('claim_token')) {
    db.exec('ALTER TABLE jules_sessions ADD COLUMN claim_token TEXT');
  }
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  if (!taskCols.includes('claim_token')) {
    db.exec('ALTER TABLE tasks ADD COLUMN claim_token TEXT');
  }
  if (!taskCols.includes('callback_url')) {
    db.exec('ALTER TABLE tasks ADD COLUMN callback_url TEXT');
  }
  if (!taskCols.includes('execution_policy')) {
    db.exec('ALTER TABLE tasks ADD COLUMN execution_policy TEXT');
  }
  const reviewCols = db.prepare('PRAGMA table_info(reviews)').all().map((c) => c.name);
  if (!reviewCols.includes('amended_at')) {
    db.exec('ALTER TABLE reviews ADD COLUMN amended_at TEXT');
  }
}

module.exports = {
  SCHEMA,
  openDb,
  initSchema,
};
