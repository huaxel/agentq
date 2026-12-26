'use strict';

/**
 * Orchestrator task administration — approvals, expiry recovery, pruning,
 * pending-task edits, bulk actions, exports, and stale-worker cleanup.
 */

const { nowIso, json } = require('./db-helpers.js');
const { validateTaskJob } = require('../core/task-input.js');
const { recordPathOutcome } = require('./db-outcomes.js');
const { releaseLeasesForTask } = require('./db-workers.js');

function approveTask(db, taskId, approvedBy) {
  const ts = nowIso();

  try {
    db.exec('BEGIN IMMEDIATE');

    const task = db.prepare('SELECT * FROM tasks WHERE id = ? AND approval_required = 1 AND (approved_by IS NULL)').get(taskId);
    if (!task) {
      db.exec('ROLLBACK');
      throw new Error(`Task ${taskId} not found or already approved`);
    }

    const pinnedInput = validateTaskJob({
      kind: task.kind, issue_number: task.issue_num, prompt: task.prompt,
    });
    db.prepare(`
      UPDATE tasks SET
        approval_required = 0,
        approved_by = ?,
        approved_at = ?
      WHERE id = ?
    `).run(approvedBy, ts, taskId);

    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'approved', ?, ?)
    `).run(taskId, json({ approved_by: approvedBy, input_sha256: pinnedInput?.sha256 }), ts);

    db.exec('COMMIT');

    return { ...task, approved_by: approvedBy, approved_at: ts, approval_required: 0 };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * Reject a pending task. Marks it as 'rejected' (terminal).
 *
 * A rejection is a decision, never an approval: who rejected it and why live
 * only in the 'rejected' event, while the approval columns are cleared so a
 * rejected row cannot be read back as approved. `approval_required` is
 * resolved to 0 because the approval question was answered (with a refusal)
 * — a rejected row still carrying approval_required = 1 would show up in the
 * dashboard's pending-approval card, and approveTask() would accept it.
 *
 * The rejection also finishes the task, which is what makes it eligible for
 * age-based pruning. requeueTask() re-arms approval_required, so a rejected
 * task needs a fresh human approval before it can run again.
 *
 * @param {object} db - Database connection
 * @param {string} taskId - Task ID to reject
 * @param {string} rejectedBy - Who rejected it
 * @param {string} [reason] - Optional rejection reason
 * @returns {object} Updated task, as persisted
 */
function rejectTask(db, taskId, rejectedBy, reason) {
  const ts = nowIso();

  try {
    db.exec('BEGIN IMMEDIATE');

    const task = db.prepare('SELECT * FROM tasks WHERE id = ? AND status = ?').get(taskId, 'pending');
    if (!task) {
      db.exec('ROLLBACK');
      throw new Error(`Task ${taskId} not found or not in pending state`);
    }

    db.prepare(`
      UPDATE tasks SET
        status = 'rejected',
        approval_required = 0,
        approved_by = NULL,
        approved_at = NULL,
        finished_at = ?
      WHERE id = ?
    `).run(ts, taskId);

    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'rejected', ?, ?)
    `).run(taskId, json({ rejected_by: rejectedBy, reason }), ts);

    // Return the persisted row, not a merge of the pre-update snapshot: the
    // caller must not see the approval it just lost.
    const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    db.exec('COMMIT');

    return updated;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * List tasks awaiting approval (approval_required = 1, approved_by IS NULL).
 */
function listPendingApprovals(db, limit = 50) {
  return db.prepare(`
    SELECT * FROM tasks
    WHERE approval_required = 1 AND approved_by IS NULL AND status = 'pending'
    ORDER BY priority DESC, created_at ASC
    LIMIT ?
  `).all(limit);
}

/**
 * The one definition of "this running row is stale", shared by
 * recoverExpiredTasks (which re-pends such rows) and hasExpiredTasks (which
 * only asks whether any exist), so the two can never drift apart.
 *
 * The issued lease is authoritative. A claim is made with a lease long enough
 * to cover the whole job (agentq workers claim ~12.5 h) and heartbeats renew
 * it, so while `lease_expires_at` is still in the future the run is live no
 * matter how old `last_heartbeat_at` is: a worker inside a long synchronous
 * step (setup runs through spawnSync) or between beats must not have its task
 * re-pended and duplicated. A worker that dies is recovered when its last
 * renewed lease expires — not after a missing heartbeat.
 *
 * Rows without a lease (claimed before leases existed) fall back to the
 * liveness timestamps they do have: COALESCE(last_heartbeat_at, started_at)
 * against the max-age cutoff. A row with neither (no lease, no heartbeat, no
 * start) compares NULL and is therefore never stale, exactly as before.
 *
 * Binds two parameters, in order: now (ISO), cutoff (ISO).
 */
const STALE_RUNNING_CLAUSE = `(
        (lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
        OR (lease_expires_at IS NULL AND COALESCE(last_heartbeat_at, started_at) < ?)
      )`;

function recoverExpiredTasks(db, maxAgeMinutes = 60) {
  const now = nowIso();
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();

  try {
    db.exec('BEGIN IMMEDIATE');

    // Running tasks whose lease has expired, or — for legacy rows without a
    // lease — whose heartbeat/start is older than the cutoff.
    const stale = db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'running'
        AND ${STALE_RUNNING_CLAUSE}
    `).all(now, cutoff);

    if (!stale.length) {
      db.exec('COMMIT');
      return { recovered: 0, skipped: 0 };
    }

    let recovered = 0;
    for (const task of stale) {
      const res = db.prepare(`
        UPDATE tasks SET
          status = 'pending',
          claimed_by = NULL,
          claim_token = NULL,
          lease_expires_at = NULL,
          last_heartbeat_at = NULL,
          started_at = NULL
        WHERE id = ? AND status = 'running'
      `).run(task.id);

      if (res.changes > 0) {
        db.prepare(`
          INSERT INTO task_events (task_id, event, payload, created_at)
          VALUES (?, 'recovered', ?, ?)
        `).run(task.id, json({ reason: 'expired_lease' }), now);

        // The attempt produced no completion report: the worker hung or died.
        // Count it against the path (src/core/path-health.js folds `lost` in
        // with timeout/error), inside this same transaction so the row is
        // never missing while the task is already back to pending.
        if (task.provider) {
          recordPathOutcome(db, {
            path: task.provider,
            model: task.model ?? null,
            taskId: task.id,
            outcome: 'lost',
          });
        }

        // Release rate-limit leases for the recovered task
        releaseLeasesForTask(db, task.id);
        recovered++;
      }
    }

    db.exec('COMMIT');
    return { recovered };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function hasExpiredTasks(db, maxAgeMinutes = 60) {
  const now = nowIso();
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();
  const row = db.prepare(`
    SELECT COUNT(*) as count FROM tasks
    WHERE status = 'running'
      AND ${STALE_RUNNING_CLAUSE}
  `).get(now, cutoff);
  return row.count > 0;
}

// --- Task pruning ---

const TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'unverified', 'rejected'];

function hasUnfinishedDependents(db, taskId) {
  return !!db.prepare(`
    SELECT 1 FROM task_dependencies td JOIN tasks t ON t.id = td.task_id
    WHERE td.depends_on_task_id = ?
      AND t.status NOT IN (${TERMINAL_TASK_STATUSES.map(() => '?').join(',')})
    LIMIT 1
  `).get(taskId, ...TERMINAL_TASK_STATUSES);
}

function deleteTaskRecords(db, taskId) {
  releaseLeasesForTask(db, taskId);
  db.prepare('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_task_id = ?').run(taskId, taskId);
  db.prepare('DELETE FROM usage_records WHERE task_id = ?').run(taskId);
  db.prepare('DELETE FROM task_events WHERE task_id = ?').run(taskId);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
}

function pruneCompletedTasks(db, maxAgeDays = 30) {
  const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    const candidates = db.prepare(
      `SELECT id FROM tasks WHERE status IN (${TERMINAL_TASK_STATUSES.map(() => '?').join(',')}) AND finished_at < ?`,
    ).all(...TERMINAL_TASK_STATUSES, cutoff);
    const ids = [];
    for (const { id } of candidates) {
      // Keep the prerequisite and its outcome while any dependent can run.
      if (hasUnfinishedDependents(db, id)) continue;
      deleteTaskRecords(db, id);
      ids.push(id);
    }
    db.exec('COMMIT');
    return { pruned: ids.length, ids };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function pruneTask(db, taskId) {
  try {
    // Serialize the dependency check with deletion so a concurrent enqueue
    // cannot add a dependent between the check and removal.
    db.exec('BEGIN IMMEDIATE');
    const task = db.prepare('SELECT id, status FROM tasks WHERE id = ?').get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    if (!TERMINAL_TASK_STATUSES.includes(task.status)) {
      throw new Error(`Cannot delete task in '${task.status}' status`);
    }
    if (hasUnfinishedDependents(db, taskId)) {
      throw new Error(`Cannot delete task ${taskId} with unfinished dependents`);
    }
    deleteTaskRecords(db, taskId);
    db.exec('COMMIT');
    return { pruned: 1, ids: [taskId] };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

// --- Task updates ---

/**
 * @param {string} message
 * @param {number} statusCode
 * @returns {Error}
 */
function patchError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// The fields a pending task accepts a patch for. Column names come from this
// table, never from caller input, and every value is bound as a parameter.
const PATCHABLE_TASK_FIELDS = Object.freeze({
  priority: {
    column: 'priority',
    taskInput: false,
    validate(value) {
      // Finite numbers only. Coercing with Number() turned '9', true and '' into
      // a scheduling priority, so a malformed request could reorder the queue.
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw patchError('priority must be a finite number', 400);
      }
      return value;
    },
  },
  prompt: {
    column: 'prompt',
    taskInput: true,
    validate(value) {
      if (typeof value !== 'string') throw patchError('prompt must be a string', 400);
      return value;
    },
  },
});

// The write refused. Read the row only to say why: the refusal already
// happened, so this read cannot open a check-then-write window.
function patchRefusal(db, taskId, supplied) {
  const names = supplied.map(({ name }) => name).join(', ');
  const task = db.prepare('SELECT id, status, kind, issue_num FROM tasks WHERE id = ?').get(taskId);
  if (!task) return patchError(`Task ${taskId} not found`, 404);
  const touchesInput = supplied.some(({ name }) => PATCHABLE_TASK_FIELDS[name].taskInput);
  if (touchesInput && (task.kind === 'github_issue' || task.kind === 'spec' || task.issue_num != null)) {
    return patchError('Pinned task input is immutable; enqueue a new task for changed requirements.', 409);
  }
  return patchError(`Cannot change ${names} of task in '${task.status}' status`, 409);
}

/**
 * Apply the supplied fields to one pending task in a single conditional write.
 *
 * Every value is validated before SQL is composed, so an invalid field leaves
 * the valid ones unwritten too. The pending-only and pinned-input rules live in
 * the UPDATE's own WHERE clause: a task claimed or pinned between validation and
 * the write is refused rather than overwritten. Returns the updated row.
 *
 * @param {Record<string, any>} db
 * @param {string} taskId
 * @param {{ priority?: unknown, prompt?: unknown }} fields
 * @returns {Record<string, any>}
 */
function updatePendingTask(db, taskId, fields) {
  const supplied = [];
  for (const name of Object.keys(PATCHABLE_TASK_FIELDS)) {
    const value = fields[name];
    // null/undefined mean "not supplied" — the meaning an explicit null had
    // before (the old route tested `!= null`) — and anything else must validate.
    if (value == null) continue;
    supplied.push({ name, value: PATCHABLE_TASK_FIELDS[name].validate(value) });
  }
  if (!supplied.length) throw patchError('No valid fields to update (priority, prompt)', 400);

  const assignments = supplied.map(({ name }) => `${PATCHABLE_TASK_FIELDS[name].column} = ?`).join(', ');
  const conditions = ['id = ?'];
  const values = [...supplied.map(({ value }) => value), taskId];
  if (supplied.some(({ name }) => PATCHABLE_TASK_FIELDS[name].taskInput)) {
    // Pinned input is the executor's contract; only the priority may move.
    conditions.push("kind NOT IN ('github_issue', 'spec')", 'issue_num IS NULL');
  }
  conditions.push("status = 'pending'");

  const updated = db.prepare(
    `UPDATE tasks SET ${assignments} WHERE ${conditions.join(' AND ')} RETURNING *`,
  ).get(...values);
  if (updated) return updated;
  throw patchRefusal(db, taskId, supplied);
}

function updateTaskPriority(db, taskId, priority) {
  return updatePendingTask(db, taskId, { priority });
}

function updateTaskPrompt(db, taskId, prompt) {
  return updatePendingTask(db, taskId, { prompt });
}

// --- Bulk operations ---

function bulkApproveTasks(db, taskIds, approvedBy) {
  const results = [];
  for (const id of taskIds) {
    try {
      approveTask(db, id, approvedBy);
      results.push({ id, status: 'approved' });
    } catch (e) {
      results.push({ id, status: 'error', error: e.message });
    }
  }
  return results;
}

function bulkRejectTasks(db, taskIds, rejectedBy, reason) {
  const results = [];
  for (const id of taskIds) {
    try {
      rejectTask(db, id, rejectedBy, reason);
      results.push({ id, status: 'rejected' });
    } catch (e) {
      results.push({ id, status: 'error', error: e.message });
    }
  }
  return results;
}

function bulkDeleteTasks(db, taskIds) {
  const results = [];
  for (const id of taskIds) {
    try {
      pruneTask(db, id);
      results.push({ id, status: 'deleted' });
    } catch (e) {
      results.push({ id, status: 'error', error: e.message });
    }
  }
  return results;
}

// --- Export ---

/**
 * One task row as an export writes it.
 *
 * The claim proof is issued once, in the successful claim response, and an
 * export is a file a caller keeps — so it is dropped here rather than left to
 * every caller of an export to remember.
 */
function exportableTask(task) {
  const row = { ...task };
  delete row.claim_token;
  return row;
}

function exportTasksAsJsonl(db, { status, limit = 1000 } = {}) {
  const conditions = [];
  const params = [];
  if (status) { conditions.push('status = ?'); params.push(status); }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const tasks = db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, limit);
  return tasks.map(t => JSON.stringify(exportableTask(t))).join('\n');
}

function exportTasksAsCsv(db, { status, limit = 1000 } = {}) {
  const conditions = [];
  const params = [];
  if (status) { conditions.push('status = ?'); params.push(status); }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const tasks = db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit).map(exportableTask);
  if (!tasks.length) return '';
  const headers = Object.keys(tasks[0]);
  const rows = tasks.map(t => headers.map(h => {
    let v = t[h];
    if (typeof v === 'string') {
      // Formula injection: spreadsheets evaluate cells starting with = + - @
      // (or tab/CR). Task prompts are issue text, so neutralize with a
      // leading apostrophe (it renders as a literal quote in the cell).
      if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
      // A raw CR inside an unquoted cell is a record separator in CR-aware
      // readers — the continuation could start a formula — so quote on \r
      // too, not just \n.
      if (v.includes(',') || v.includes('"') || v.includes('\n') || v.includes('\r')) {
        v = `"${v.replace(/"/g, '""')}"`;
      }
    }
    return v ?? '';
  }).join(','));
  return [headers.join(','), ...rows].join('\n');
}

// --- Worker cleanup ---

function cleanupStaleWorkers(db, maxAgeMinutes = 60) {
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();
  const stale = db.prepare('SELECT id FROM workers WHERE last_seen < ?').all(cutoff);
  if (!stale.length) return { removed: 0, ids: [] };
  for (const w of stale) {
    db.prepare('DELETE FROM workers WHERE id = ?').run(w.id);
  }
  return { removed: stale.length, ids: stale.map(w => w.id) };
}

module.exports = {
  approveTask,
  rejectTask,
  listPendingApprovals,
  recoverExpiredTasks,
  hasExpiredTasks,
  pruneCompletedTasks,
  pruneTask,
  updatePendingTask,
  updateTaskPriority,
  updateTaskPrompt,
  bulkApproveTasks,
  bulkRejectTasks,
  bulkDeleteTasks,
  exportTasksAsJsonl,
  exportTasksAsCsv,
  cleanupStaleWorkers,
};
