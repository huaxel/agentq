'use strict';

/**
 * Orchestrator task read queries, id resolution, dependencies, and event log.
 */

const { nowIso, json } = require('./db-helpers.js');
const { DISPATCH_WORKER_MARKER } = require('./db-policy.js');

/**
 * Running tasks claimed by a dispatch worker.
 *
 * A dispatch worker that dies leaves its task `running` until recovery, which
 * is exactly the conservative answer for a concurrency cap: the slot is still
 * occupied from the queue's point of view.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Array<{ id: string, claimed_by: string }>}
 */
function listDispatchClaims(db, hostname) {
  if (typeof hostname !== 'string' || hostname === '') {
    throw new Error('listDispatchClaims requires the hostname whose dispatch claims to count');
  }
  // Anchored to THIS host: `local-<host>-dispatch-<digits>`. The LIKE prefix
  // narrows the scan (hostname metacharacters escaped), and the suffix check
  // rejects anything that only looks similar — including another host's
  // workers and free-form --worker-id values.
  const prefix = `local-${hostname}${DISPATCH_WORKER_MARKER}`;
  const pattern = `${prefix.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  return db.prepare(
    "SELECT id, claimed_by FROM tasks WHERE status = 'running' AND claimed_by LIKE ? ESCAPE '\\'",
  ).all(pattern).filter((row) => {
    // LIKE is ASCII case-insensitive; the prefix must match exactly.
    const claimedBy = String(row.claimed_by);
    return claimedBy.startsWith(prefix) && /^\d+$/.test(claimedBy.slice(prefix.length));
  });
}

/** Minimum characters accepted for a task-id prefix. */
const MIN_ID_PREFIX = 6;

/**
 * Resolve a full task id or a unique prefix of at least MIN_ID_PREFIX chars.
 *
 * Task ids are UUIDs, so nobody types them in full. Ambiguity is an error
 * that lists the matches rather than picking one.
 *
 * @returns {string} the full task id
 */
function resolveTaskId(db, input) {
  const value = String(input ?? '').trim();
  if (!value) throw new Error('Missing task id');
  const exact = db.prepare('SELECT id FROM tasks WHERE id = ?').get(value);
  if (exact) return exact.id;
  if (value.length < MIN_ID_PREFIX) {
    throw new Error(`No task found with id ${value} (a prefix must be at least ${MIN_ID_PREFIX} characters)`);
  }
  // Escape LIKE metacharacters: a prefix is literal text, not a pattern.
  const pattern = `${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const matches = db.prepare(
    "SELECT id FROM tasks WHERE id LIKE ? ESCAPE '\\' ORDER BY created_at ASC, id ASC",
  ).all(pattern);
  if (!matches.length) throw new Error(`No task found with id ${value}`);
  if (matches.length > 1) {
    const listed = matches.slice(0, 10).map((row) => row.id).join(', ');
    const more = matches.length > 10 ? `, ... (${matches.length} total)` : '';
    throw new Error(`Ambiguous id prefix ${value} matches ${matches.length} tasks: ${listed}${more}`);
  }
  return matches[0].id;
}

function getTask(db, taskId) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
}

function listTasks(db, { status, kind, limit = 50, offset = 0 } = {}) {
  const conditions = [];
  const params = [];
  if (status) { conditions.push('status = ?'); params.push(status); }
  if (kind) { conditions.push('kind = ?'); params.push(kind); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const tasks = db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  if (!tasks.length) return tasks;
  // Attach dependencies to each task. The whole page reads them in one
  // statement: a lookup per row made the page cost one query per task, and the
  // CLI status view asks for 10_000 rows. The ids travel as one JSON array in
  // a single bound parameter, so the statement binds one parameter however
  // large the page is (SQLite caps bound variables, not array elements).
  const rows = db.prepare(`
    SELECT td.task_id, td.depends_on_task_id
    FROM task_dependencies td
    WHERE td.task_id IN (SELECT value FROM json_each(?))
    ORDER BY td.task_id, td.depends_on_task_id
  `).all(JSON.stringify(tasks.map(task => task.id)));
  const depsByTask = new Map();
  for (const row of rows) {
    const deps = depsByTask.get(row.task_id);
    if (deps) deps.push(row.depends_on_task_id);
    else depsByTask.set(row.task_id, [row.depends_on_task_id]);
  }
  for (const task of tasks) {
    const deps = depsByTask.get(task.id);
    task.depends_on = deps && deps.length ? deps : null;
  }
  return tasks;
}

function listRunningTasks(db, workerId) {
  return db.prepare(
    "SELECT * FROM tasks WHERE status = 'running' AND (claimed_by = ? OR claimed_by IS NULL)",
  ).all(workerId);
}

function countByStatus(db) {
  const rows = db.prepare(
    'SELECT status, COUNT(*) as count FROM tasks GROUP BY status',
  ).all();
  const result = {};
  for (const row of rows) result[row.status] = row.count;
  return result;
}

function listTaskEvents(db, taskId) {
  return db.prepare(
    'SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC',
  ).all(taskId);
}

function listAllTaskEvents(db, { offset = 0, limit = 1000 } = {}) {
  return db.prepare(
    'SELECT * FROM task_events ORDER BY id ASC LIMIT ? OFFSET ?',
  ).all(limit, offset);
}

function createTaskEvent(db, taskId, event, payload) {
  db.prepare(
    `INSERT INTO task_events (task_id, event, payload, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(taskId, event, json(payload), nowIso());
}

function listDependencies(db, taskId) {
  return db.prepare(
    'SELECT td.depends_on_task_id FROM task_dependencies td WHERE td.task_id = ?',
  ).all(taskId);
}

module.exports = {
  MIN_ID_PREFIX,
  resolveTaskId,
  getTask,
  listTasks,
  listRunningTasks,
  countByStatus,
  listTaskEvents,
  listAllTaskEvents,
  createTaskEvent,
  listDependencies,
  listDispatchClaims,
};
