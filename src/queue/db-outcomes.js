'use strict';

/**
 * Orchestrator path outcomes — one row per execution attempt per quota path,
 * which routing folds into per-path health and track records.
 */

const { nowIso } = require('./db-helpers.js');

const PATH_OUTCOMES = Object.freeze(['ok', 'timeout', 'error', 'verify_failed', 'lost']);

/** Rows older than this are pruned on every insert (cheap DELETE). */
const PATH_OUTCOME_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Default health window: the last hour of attempts for every path. */
const PATH_OUTCOME_WINDOW_MS = 60 * 60 * 1000;

/**
 * Record one execution attempt's outcome for the quota path it ran on.
 * Prunes rows older than 7 days on insert.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ path: string, model?: string|null, taskId?: string|number|null, outcome: string }} detail
 */
function recordPathOutcome(db, { path, model = null, taskId = null, outcome }) {
  if (typeof path !== 'string' || !path) throw new Error('recordPathOutcome requires a path');
  if (!PATH_OUTCOMES.includes(outcome)) throw new Error(`recordPathOutcome: unknown outcome ${outcome}`);
  const cutoff = new Date(Date.now() - PATH_OUTCOME_RETENTION_MS).toISOString();
  db.prepare('DELETE FROM path_outcomes WHERE created_at < ?').run(cutoff);
  db.prepare(
    'INSERT INTO path_outcomes (path, model, task_id, outcome, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(path, model ?? null, taskId == null ? null : String(taskId), outcome, nowIso());
}

/**
 * Read the window's outcome rows for all paths, oldest first, for
 * src/core/path-health.js.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ windowMs?: number, now?: number }} [opts]
 * @returns {Array<{ path: string, outcome: string, created_at: string }>}
 */
function getPathOutcomes(db, { windowMs = PATH_OUTCOME_WINDOW_MS, now = Date.now() } = {}) {
  const cutoff = new Date(now - windowMs).toISOString();
  return db.prepare(
    'SELECT path, outcome, created_at FROM path_outcomes WHERE created_at >= ? ORDER BY created_at ASC, id ASC',
  ).all(cutoff);
}

/**
 * Every `verify_failed` outcome, oldest first, for the track-record fold.
 *
 * Unlike the one-hour health window, a track record is history: the rows are
 * bounded by the 7-day retention prune, not by a read window.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Array<{ model: string|null, task_id: string|null, outcome: string, created_at: string }>}
 */
function getVerifyFailures(db) {
  return db.prepare(
    "SELECT model, task_id, outcome, created_at FROM path_outcomes WHERE outcome = 'verify_failed' ORDER BY created_at ASC, id ASC",
  ).all();
}

module.exports = {
  recordPathOutcome,
  getPathOutcomes,
  getVerifyFailures,
  PATH_OUTCOMES,
  PATH_OUTCOME_RETENTION_MS,
  PATH_OUTCOME_WINDOW_MS,
};
