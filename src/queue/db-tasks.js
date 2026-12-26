'use strict';

/**
 * Orchestrator task lifecycle — task creation, claiming, and state transitions
 * (complete, fail, requeue, retry, recover).
 */

const { nowIso, uuidv4, json, parseJson } = require('./db-helpers.js');
const { normalizeUsage } = require('../lib/usage-normalize.js');
const { pinTaskInput, validateTaskJob } = require('../core/task-input.js');
const {
  normalizeExecutionPolicy,
  localSourcesOf,
} = require('./db-policy.js');
const {
  getRateLimits,
  acquireRateLimitLeaseWithinTx,
  releaseLeasesForTask,
} = require('./db-workers.js');

/**
 * Dependencies that keep a task unrunnable: every dependency must have
 * succeeded. This is the single definition of that rule — claimNextTask
 * filters with UNSATISFIED_DEPENDENCY_IDS (as `id NOT IN (...)`), and
 * blockingDependencies() reports the rows that make a NAMED task unrunnable.
 */
const DEPENDENCY_UNSATISFIED = "dep.status != 'succeeded'";
const UNSATISFIED_DEPENDENCY_IDS = `
  SELECT td.task_id FROM task_dependencies td
  JOIN tasks dep ON dep.id = td.depends_on_task_id
  WHERE ${DEPENDENCY_UNSATISFIED}
`;

/**
 * Approval predicate, shared by claimNextTask's SQL filter and the named-task
 * gate. A locally-owned task is the local operator's own enqueue, which is the
 * human act; every other claimer needs a recorded approval.
 *
 * @param {string[]} localSources
 * @returns {string} SQL condition, with one placeholder per local source
 */
function approvalCondition(localSources) {
  if (!localSources.length) return '(approval_required = 0 OR approved_by IS NOT NULL)';
  return `(approval_required = 0 OR approved_by IS NOT NULL OR source IN (${localSources.map(() => '?').join(', ')}))`;
}

/**
 * The dependencies of `taskId` that have not succeeded, oldest first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} taskId
 * @returns {Array<{ id: string, status: string }>}
 */
function blockingDependencies(db, taskId) {
  return db.prepare(`
    SELECT dep.id AS id, dep.status AS status
    FROM task_dependencies td
    JOIN tasks dep ON dep.id = td.depends_on_task_id
    WHERE td.task_id = ? AND ${DEPENDENCY_UNSATISFIED}
    ORDER BY dep.created_at ASC, dep.id ASC
  `).all(taskId);
}

/**
 * The claim gates a NAMED task must pass, shared with claimNextTask's SQL
 * filters: human approval (a locally-owned task is the local operator's own
 * enqueue) and dependency satisfaction. Returns the refusal reason, or null.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} row
 * @param {{ localSources?: string[] }} [options]
 * @returns {string|null}
 */
function claimGateRefusal(db, row, { localSources = [] } = {}) {
  // Same predicate claimNextTask filters with, evaluated for this one row.
  const approved = db.prepare(
    `SELECT 1 AS ok FROM tasks WHERE id = ? AND ${approvalCondition(localSources)}`,
  ).get(row.id, ...localSources);
  if (!approved) {
    return `Task ${row.id} requires human approval before it can run.`;
  }
  const blocking = blockingDependencies(db, row.id);
  if (blocking.length) {
    const detail = blocking.map((dep) => `${dep.id.slice(0, 8)} ${dep.status}`).join(', ');
    return `Task ${row.id} is blocked: dependencies not succeeded (${detail}).`;
  }
  return null;
}

// --- Task queries ---

function createTask(db, task) {
  const id = uuidv4();
  const ts = nowIso();
  // Priority renders unquoted-adjacent in the dashboard; coerce hostile or
  // garbage input to a finite number instead of persisting a raw string.
  const priority = Number.isFinite(Number(task.priority)) ? Number(task.priority) : 0;
  // Status is a closed set that the claim/recovery/prune machinery reasons
  // about; an arbitrary client-supplied status is a permanent queue poison
  // (e.g. 'running' with NULL lease/started fields matches no recovery
  // clause and is not prunable either). Only 'pending' is creatable; all
  // other transitions happen through the lifecycle functions.
  if (task.status != null && task.status !== 'pending') {
    const err = new Error(`Invalid status at creation: ${String(task.status)} (only 'pending' can be created)`);
    err.statusCode = 400;
    throw err;
  }

  // One conversion point on the write path: a legacy issue snapshot and a
  // generic task input both end up stored in the generic shape.
  const pinnedInput = pinTaskInput(task);
  // The execution policy is the orchestrator's choice of how to run the task
  // (like the tier), never part of the pinned input or its digest.
  const executionPolicy = task.execution_policy === undefined || task.execution_policy === null
    ? null
    : normalizeExecutionPolicy(task.execution_policy, task.kind);

  try {
    db.exec('BEGIN IMMEDIATE');

    db.prepare(`
      INSERT INTO tasks (id, kind, status, priority, source, repo, issue_num,
                         base_branch, prompt, depends_on, model, provider, executor,
                         routing_policy, callback_url, execution_policy, trust_level, approval_required,
                         max_attempts, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      task.kind || 'prompt',
      'pending',
      priority,
      task.source || null,
      task.repo || null,
      task.issue_num || null,
      task.base_branch || null,
      pinnedInput ? JSON.stringify(pinnedInput) : task.prompt || null,
      json(task.depends_on),
      task.model || null,
      task.provider || null,
      task.executor || null,
      json(task.routing_policy),
      task.callback_url || null,
      json(executionPolicy),
      task.trust_level || 'agent',
      task.approval_required ? 1 : 0,
      task.max_attempts > 0 ? task.max_attempts : 3,
      ts,
    );

    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'created', ?, ?)
    `).run(id, json({ kind: task.kind, source: task.source, input_sha256: pinnedInput?.sha256 }), ts);

    if (task.depends_on && Array.isArray(task.depends_on)) {
      // Validate each dependency exists as a task
      for (const depId of task.depends_on) {
        const dep = db.prepare('SELECT id FROM tasks WHERE id = ?').get(depId);
        if (!dep) throw new Error(`Dependency task ${depId} not found`);
      }
      // Detect cycles: walk transitive deps of every new dependency.
      // A cycle exists if any path leads back to the new task's id.
      const visited = new Set();
      const stack = [...task.depends_on];
      while (stack.length) {
        const current = stack.pop();
        if (current === id) throw new Error('Circular dependency detected');
        if (visited.has(current)) continue;
        visited.add(current);
        const rows = db.prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?').all(current);
        for (const row of rows) stack.push(row.depends_on_task_id);
      }

      const depStmt = db.prepare(`
        INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id)
        VALUES (?, ?)
      `);
      for (const depId of task.depends_on) {
        depStmt.run(id, depId);
      }
    }

    db.exec('COMMIT');

    return {
      id,
      kind: task.kind || 'prompt',
      status: 'pending',
      priority,
      source: task.source || null,
      repo: task.repo || null,
      issue_num: task.issue_num || null,
      base_branch: task.base_branch || null,
      prompt: pinnedInput ? JSON.stringify(pinnedInput) : task.prompt || null,
      model: task.model || null,
      provider: task.provider || null,
      executor: task.executor || null,
      callback_url: task.callback_url || null,
      trust_level: task.trust_level || 'agent',
      max_attempts: task.max_attempts > 0 ? task.max_attempts : 3,
      created_at: ts,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * Claim a pending task for a worker.
 *
 * Optional eligibility filters run BEFORE the transactional claim, so a caller
 * whose policy is stricter than the queue (for example the MCP server, which
 * has no sandbox and therefore may only run trusted tasks) skips ineligible
 * rows instead of claiming and then failing them.
 *
 * @param {object} db
 * @param {string} workerId
 * @param {object} [options]
 * @param {string} [options.kind] only claim this kind
 * @param {string} [options.model]
 * @param {string} [options.modelOverride]
 * @param {number} [options.maxAttempts]
 * @param {((model: string, candidate: object) => { model: string, provider: string|null })|null} [options.resolveAutoModel]
 *   called per candidate so the resolver can read that task's stored routing policy
 * @param {number} [options.leaseMinutes]
 * @param {string[]} [options.trustLevels] only claim these `trust_level` values
 * @param {string[]} [options.excludeKinds] never claim these kinds
 * @param {((candidate: object) => boolean)|null} [options.acceptCandidate] extra predicate on the raw row
 * @param {string|string[]|null} [options.localTaskSource] tasks created by
 *   these sources are governed by a LOCAL operator: claimable without approval
 *   (enqueueing on this machine is the human act) and exempt from the store's
 *   attempt cap (the local CLI owns retry policy). HTTP claims never pass this,
 *   so approval and `max_attempts` still gate them.
 */
function claimNextTask(db, workerId, {
  kind, model, modelOverride, maxAttempts = 3, resolveAutoModel = null, leaseMinutes = 60,
  trustLevels = null, excludeKinds = null, acceptCandidate = null, localTaskSource = null,
} = {}) {
  const localSources = localSourcesOf(localTaskSource);
  // Check for expired leases and clear them
  db.prepare('DELETE FROM rate_leases WHERE expires_at < ?').run(nowIso());

  // Build WHERE clause
  const conditions = ["status = 'pending'"];
  const params = [];
  if (kind) { conditions.push('kind = ?'); params.push(kind); }
  // An empty list means "no filter", not "match nothing": existing callers
  // pass no options at all and must keep seeing every pending task.
  if (Array.isArray(trustLevels) && trustLevels.length) {
    conditions.push(`trust_level IN (${trustLevels.map(() => '?').join(', ')})`);
    params.push(...trustLevels);
  }
  if (Array.isArray(excludeKinds) && excludeKinds.length) {
    conditions.push(`kind NOT IN (${excludeKinds.map(() => '?').join(', ')})`);
    params.push(...excludeKinds);
  }
  // Feedback model overrides match either that exact model or an unassigned
  // row; they never replace a task's already-selected different model.
  if (modelOverride) {
    conditions.push('(model = ? OR model IS NULL)');
    params.push(modelOverride);
  } else if (model) {
    conditions.push('model = ?');
    params.push(model);
  }

  // Check if task needs approval. A local worker may claim an unapproved task
  // it enqueued itself (localTaskSource); every other claimer, including the
  // HTTP orchestrator, still needs a human approval.
  conditions.push(approvalCondition(localSources));
  params.push(...localSources);

  // Check dependencies are satisfied (same rule as blockingDependencies).
  conditions.push(`id NOT IN (${UNSATISFIED_DEPENDENCY_IDS})`);

  // Exclude attempts-exhausted tasks HERE, not just in the per-row gate
  // below: they stay 'pending' forever, and left in the window they
  // permanently occupy scan slots, starving eligible tasks behind them
  // (the per-row check then never even sees those rows). max_attempts <= 0
  // means "use the API-level default". Locally-owned tasks are exempt: their
  // retry policy lives in the CLI, not in the store.
  const attemptGate = '((max_attempts > 0 AND attempts < max_attempts) OR (max_attempts <= 0 AND attempts < ?))';
  if (localSources.length) {
    conditions.push(`(source IN (${localSources.map(() => '?').join(', ')}) OR ${attemptGate})`);
    params.push(...localSources, maxAttempts);
  } else {
    conditions.push(attemptGate);
    params.push(maxAttempts);
  }

  const where = conditions.join(' AND ');
  // Scan pending tasks in priority order, page by page: quota-aware routing
  // skips candidates whose provider is saturated (or whose auto model has no
  // headroom), so a single bounded window can starve eligible tasks further
  // down the queue. Pages keep the scan bounded — each row carries the full
  // prompt (up to ~1 MB) and a saturated claim retries on every request —
  // while still reaching deeper tasks when the near window is unsatisfiable.
  // Deep-queue deployments can widen the scan via AGENTQ_CLAIM_MAX_PAGES.
  const PAGE = 500;
  const MAX_PAGES = Math.max(1, Number(process.env.AGENTQ_CLAIM_MAX_PAGES) || 4); // 2000 rows by default
  const stmt = db.prepare(
    `SELECT * FROM tasks WHERE ${where} ORDER BY priority DESC, created_at ASC LIMIT ? OFFSET ?`,
  );

  for (let page = 0; page < MAX_PAGES; page++) {
    // Bind order follows the SQL text: WHERE params first, then LIMIT/OFFSET.
    const candidates = stmt.all(...params, PAGE, page * PAGE);
    if (!candidates.length) break;

    for (const candidate of candidates) {
    // Caller-supplied eligibility predicate, evaluated on the raw row before
    // any model resolution or lease acquisition: a refused candidate must be
    // skipped, never claimed and then failed.
    if (typeof acceptCandidate === 'function' && !acceptCandidate(candidate)) continue;

    // Resolve auto models and explicit overrides server-side before acquiring
    // leases. A feedback worker may choose a model for a task whose model is
    // still null; the stored task is updated only inside the successful claim.
    let task = { ...candidate };
    if (task.model == null && modelOverride) {
      try {
        const resolved = resolveAutoModel ? resolveAutoModel(modelOverride, task) : { model: modelOverride, provider: null };
        task = { ...task, model: resolved.model, provider: resolved.provider };
      } catch {
        // no headroom or invalid routing; skip and try next candidate
        continue;
      }
    } else if (task.model === 'auto' && resolveAutoModel) {
      try {
        const resolved = resolveAutoModel(task.model, task);
        task = { ...task, model: resolved.model, provider: resolved.provider };
      } catch {
        // no headroom for this task; skip and try next candidate
        continue;
      }
    }

    // Check max_attempts on the task itself, then the API parameter. The
    // exemption needs an actual source: a null source must never compare equal
    // to an absent localTaskSource.
    const effectiveMax = task.max_attempts > 0 ? task.max_attempts : maxAttempts;
    const locallyOwned = localSources.includes(task.source);
    if (!locallyOwned && task.attempts >= effectiveMax) continue;

    // Transactional claim: capacity check, rate-lease acquisition, and
    // task status update happen atomically so two concurrent workers
    // cannot both see the same remaining capacity and both claim a task.
    try {
      db.exec('BEGIN IMMEDIATE');
      const { claimed } = claimCandidateWithinTx(db, task, workerId, leaseMinutes);
      if (!claimed) {
        db.exec('ROLLBACK');
        continue; // claimed by another worker or capacity full; try next
      }
      db.exec('COMMIT');
      return claimed;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
      throw err;
    }
    }

    if (candidates.length < PAGE) break; // last page; deeper pages are empty
  }

  // No candidate with capacity found.
  return null;
}

/**
 * Claim one specific task row inside an OPEN transaction.
 *
 * Returns the claimed row, or null when the row is no longer pending or the
 * provider has no capacity left. The caller owns BEGIN/COMMIT/ROLLBACK so the
 * status re-check and the update stay atomic.
 */
function claimCandidateWithinTx(db, task, workerId, leaseMinutes, eventExtra = null) {
  const recheck = db.prepare(
    "SELECT * FROM tasks WHERE id = ? AND status = 'pending'",
  ).get(task.id);
  if (!recheck) return { claimed: null, refused: null };

  // Acquire rate-limit leases inside the transaction so they are rolled back
  // if the claim fails — no orphan leases.
  let leaseResults = null;
  if (task.provider) {
    const limits = getRateLimits(db, task.provider);
    if (limits.length) {
      leaseResults = acquireRateLimitLeaseWithinTx(db, task.provider, task.model, task.id);
      if (!leaseResults) {
        return {
          claimed: null,
          refused: `Provider ${task.provider} is at its rate limit; no lease available for ${task.model ?? 'this task'}.`,
        };
      }
    }
  }

  const leaseExpires = new Date(Date.now() + leaseMinutes * 60 * 1000).toISOString();
  // A fresh token per claim: claimed_by alone can't distinguish successive
  // claims by the SAME worker (a stale session from claim N would otherwise
  // complete claim N+1 of the same task).
  const claimToken = uuidv4();

  db.prepare(`
    UPDATE tasks SET
      status = 'running',
      model = ?,
      provider = ?,
      claimed_by = ?,
      claim_token = ?,
      attempts = attempts + 1,
      lease_expires_at = ?,
      started_at = COALESCE(started_at, ?)
    WHERE id = ?
  `).run(task.model, task.provider, workerId, claimToken, leaseExpires, nowIso(), task.id);

  // `eventExtra` records what an explicit override replaced (previous_model /
  // previous_provider) so the audit trail can explain a model the task was not
  // queued with.
  db.prepare(`
    INSERT INTO task_events (task_id, event, payload, created_at)
    VALUES (?, 'claimed', ?, ?)
  `).run(task.id, json({ worker: workerId, model: task.model, ...(eventExtra || {}) }), nowIso());

  return {
    claimed: {
      ...task,
      status: 'running',
      claimed_by: workerId,
      claim_token: claimToken,
      lease_expires_at: leaseExpires,
      _lease: leaseResults?.[0] || null,
    },
    refused: null,
  };
}

/**
 * Claim one specific pending task by id.
 *
 * Used by local retries and by `agentq run --id`: the caller re-claims (or
 * names) the SAME task instead of racing other workers for "the next" one.
 * Eligibility is the same as claimNextTask — pending, attempts remaining, and
 * the approval/dependency gates, which run inside the same write transaction
 * so a concurrent approval or completion is never missed.
 *
 * @returns {object|null|{ refused: string }} the claimed task; null when it is
 *   not claimable at all (already claimed, or the row is gone); or
 *   `{ refused }` when the task cannot run RIGHT NOW but stays pending: an
 *   approval/dependency gate, a spent attempt budget, or a full provider rate
 *   limit. A refusal leaves the task untouched.
 */
function claimTaskById(db, taskId, workerId, {
  model = null, provider = null, leaseMinutes = 60, maxAttempts = 3, localTaskSource = null,
} = {}) {
  const localSources = localSourcesOf(localTaskSource);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare("SELECT * FROM tasks WHERE id = ? AND status = 'pending'").get(taskId);
    if (!row) {
      db.exec('ROLLBACK');
      return null;
    }
    const effectiveMax = row.max_attempts > 0 ? row.max_attempts : maxAttempts;
    const locallyOwned = localSources.includes(row.source);
    if (!locallyOwned && row.attempts >= effectiveMax) {
      // A spent budget is a refusal, not "not claimable": the task stays
      // pending and the caller must say why (requeue resets the budget).
      db.exec('ROLLBACK');
      return { refused: `Task ${row.id} has no attempts left (${row.attempts}/${effectiveMax}).` };
    }
    // Policy gates are refusals, not "not claimable": the task stays pending
    // and the caller reports why (the CLI exits 2) instead of claiming it.
    const refusal = claimGateRefusal(db, row, { localSources });
    if (refusal) {
      db.exec('ROLLBACK');
      return { refused: refusal };
    }
    const task = { ...row };
    let eventExtra = null;
    if (model) {
      task.model = model;
      task.provider = provider;
      // Only an override that actually replaces a CONCRETE model is worth
      // recording. Filling in a routed model for 'auto' (or for an unset
      // model) is the normal claim path, not an override.
      if (row.model != null && row.model !== 'auto' && row.model !== model) {
        eventExtra = { previous_model: row.model, previous_provider: row.provider ?? null };
      }
    }
    const { claimed, refused } = claimCandidateWithinTx(db, task, workerId, leaseMinutes, eventExtra);
    if (!claimed) {
      db.exec('ROLLBACK');
      return refused ? { refused } : null;
    }
    db.exec('COMMIT');
    return claimed;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

function completeTask(db, taskId, result, { claimedBy, claimToken } = {}) {
  const ts = nowIso();
  // Fail closed: only the three statuses the executors actually report
  // (succeeded/failed/unverified) are honored — anything else (a worker bug
  // reporting 'cancelled'/'partial', or a hostile report) must not be
  // recorded as a success, and 'unverified' stays distinct from 'succeeded'
  // so the verification gate keeps surfacing untested diffs.
  const knownStatuses = ['succeeded', 'failed', 'unverified'];
  const finalStatus = knownStatuses.includes(result.status) ? result.status : 'failed';

  // Transactional completion: verify task exists, update, record event, store usage
  try {
    db.exec('BEGIN IMMEDIATE');

    // Only a task that is actually running can be completed, and (when the
    // reporter identifies itself) only by the worker currently holding its
    // claim — otherwise a stale worker whose lease was reclaimed by
    // recoverExpiredTasks could overwrite a fresher run's result, or a
    // never-claimed pending task could be marked succeeded without running.
    const conditions = ['id = ?', "status = 'running'"];
    const params = [taskId];
    if (claimedBy) { conditions.push('claimed_by = ?'); params.push(claimedBy); }
    // claimToken identifies the CLAIM, not just the claimant — a stale
    // session from an earlier claim of the same task by the same worker
    // must not complete a later re-claim. Only checked when provided
    // (legacy sessions without a token fall back to claimed_by alone).
    if (claimToken) { conditions.push('claim_token = ?'); params.push(claimToken); }
    const existing = db.prepare(`SELECT * FROM tasks WHERE ${conditions.join(' AND ')}`).get(...params);
    if (!existing) {
      db.exec('ROLLBACK');
      // Record the orphaned report even though it's rejected: without this,
      // a worker's real result (a genuine success, with real cost/usage
      // data) vanishes with zero trace the moment the task's state no
      // longer matches — e.g. recoverExpiredTasks re-pent it while this
      // worker was still genuinely running — and whoever claims the
      // re-pended task next duplicates work that had already finished.
      const stale = db.prepare('SELECT id, status, claimed_by FROM tasks WHERE id = ?').get(taskId);
      if (stale) {
        try {
          db.prepare(`
            INSERT INTO task_events (task_id, event, payload, created_at)
            VALUES (?, 'orphaned_completion', ?, ?)
          `).run(taskId, json({
            reportedBy: claimedBy || null,
            currentStatus: stale.status,
            currentClaimedBy: stale.claimed_by,
            result,
          }), ts);
        } catch { /* best-effort audit only — must not mask the rejection below */ }
      }
      throw new Error(`Task not running or not claimed by this worker: ${taskId}`);
    }

    const pinnedInput = validateTaskJob({
      kind: existing.kind, issue_number: existing.issue_num, prompt: existing.prompt,
    });
    if (pinnedInput) {
      if (result.input_sha256 != null && result.input_sha256 !== pinnedInput.sha256) {
        const error = new Error('Completion input digest does not match the immutable task snapshot.');
        error.statusCode = 400;
        throw error;
      }
      result = { ...result, input_sha256: pinnedInput.sha256 };
    }

    // A failure with attempts remaining is re-pended (server-side retry via
    // max_attempts) instead of terminal — without this, attempts/max_attempts
    // only ever bounded lease-expiry recovery, and a failed task simply
    // stayed 'failed' forever regardless of how many retries it had left.
    const effectiveMax = existing.max_attempts > 0 ? existing.max_attempts : 3;
    const willRetry = finalStatus === 'failed' && result.retryable !== false && existing.attempts < effectiveMax;

    if (willRetry) {
      db.prepare(`
        UPDATE tasks SET
          status = 'pending',
          claimed_by = NULL,
          claim_token = NULL,
          lease_expires_at = NULL,
          last_heartbeat_at = NULL,
          started_at = NULL,
          result = ?
        WHERE id = ?
      `).run(json(result), taskId);

      db.prepare(`
        INSERT INTO task_events (task_id, event, payload, created_at)
        VALUES (?, 'requeued', ?, ?)
      `).run(taskId, json({ auto: true, attempts: existing.attempts, max_attempts: effectiveMax, status: result.status, input_sha256: result.input_sha256 }), ts);
    } else {
      db.prepare(`
        UPDATE tasks SET
          status = ?,
          result = ?,
          finished_at = ?
        WHERE id = ?
      `).run(finalStatus, json(result), ts, taskId);

      // `setup` sits before the long input digest so `show` (one truncated
      // line per event) still names the command that prepared the worktree.
      db.prepare(`
        INSERT INTO task_events (task_id, event, payload, created_at)
        VALUES (?, 'completed', ?, ?)
      `).run(taskId, json({ status: result.status, setup: result.setup ?? null, input_sha256: result.input_sha256 }), ts);
    }

    if (result.usage) {
      const u = normalizeUsage(result.usage);
      if (u) {
        db.prepare(`
          INSERT INTO usage_records (task_id, provider, model, input_tokens,
                                      output_tokens, cache_tokens, cost, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          taskId,
          result.usage.provider || null,
          result.usage.model || null,
          u.inputTokens,
          u.outputTokens,
          u.cacheTokens,
          u.totalCost,
          ts,
        );
      }
    }

    db.exec('COMMIT');

    // Release all rate-limit leases for this task outside the transaction
    releaseLeasesForTask(db, taskId);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * Mark a task failed.
 *
 * Only a task that has not finished can fail: a terminal status is never
 * overwritten by a late failure report. When `claimToken` is supplied the
 * update is also fenced to that claim, so a stale reporter cannot fail a
 * re-claimed run.
 *
 * @returns {boolean} true when a row was updated
 */
function failTask(db, taskId, error, { claimToken = null } = {}) {
  const ts = nowIso();

  try {
    db.exec('BEGIN IMMEDIATE');

    const conditions = ['id = ?', "status IN ('pending', 'running')"];
    const params = [taskId];
    if (claimToken) { conditions.push('claim_token = ?'); params.push(claimToken); }

    // A failed task has no live claim: leaving claimed_by/claim_token/lease
    // behind would make a later completion look plausible to the fencing
    // checks and keep a dead lease in the recovery window.
    const updated = db.prepare(`
      UPDATE tasks SET
        status = 'failed',
        result = ?,
        finished_at = ?,
        claimed_by = NULL,
        claim_token = NULL,
        lease_expires_at = NULL,
        last_heartbeat_at = NULL
      WHERE ${conditions.join(' AND ')}
    `).run(json({ error: String(error) }), ts, ...params);

    if (updated.changes === 0) {
      db.exec('ROLLBACK');
      return false;
    }

    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'failed', ?, ?)
    `).run(taskId, json({ error: String(error) }), ts);

    db.exec('COMMIT');

    // Release rate-limit leases for failed tasks too
    releaseLeasesForTask(db, taskId);
    return true;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * Statuses a manual/targeted requeue may start from. They are terminal, so no
 * executor still owns the task; 'running' is deliberately excluded (cancel it
 * or recover the interrupted claim first).
 */
const REQUEUEABLE_STATUSES = ['succeeded', 'failed', 'unverified', 'rejected'];

/**
 * Return a terminal task to 'pending' for another run.
 *
 * The pinned issue input (prompt) is never touched: a requeue re-runs the
 * same captured requirements. Result fields are cleared so the next run
 * cannot inherit stale worktree/usage/verification evidence, and `attempts`
 * restarts because a requeue is an explicit new run, not a store-level retry.
 *
 * Requeuing a REJECTED task also clears any approval and sets
 * approval_required, so the rerun needs a fresh human approval. Other
 * terminal statuses keep their approval: their rerun was never refused.
 *
 * @param {object} db
 * @param {string} taskId full task id
 * @param {object} [options]
 * @param {string|null} [options.model] replace the stored model (default: keep)
 * A manual requeue is an explicit new run, so it starts a fresh attempt
 * budget. Automatic retries use retryTask() instead.
 *
 * @returns {object} the re-pended task
 */
function requeueTask(db, taskId, { model = null, provider = null } = {}) {
  try {
    db.exec('BEGIN IMMEDIATE');
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    if (!REQUEUEABLE_STATUSES.includes(task.status)) {
      throw new Error(`Cannot requeue task in '${task.status}' status; cancel a running task or recover an interrupted one first`);
    }
    const nextModel = model || task.model;
    // A model change must not keep the previous model's provider: the next
    // claim would acquire rate-limit leases against the wrong path.
    const nextProvider = model ? (provider || null) : task.provider;
    // A rejected task must not inherit an approval: the rejection stands as
    // the human decision until someone approves this rerun. Rows rejected
    // before rejection metadata was separated stored the rejector in
    // approved_by, so clearing it here covers them without a migration —
    // otherwise that name would satisfy the approval gate and run the task.
    // Every other terminal status keeps its approval: rerunning work that
    // already passed review does not re-open that decision.
    const requiresFreshApproval = task.status === 'rejected';
    const nextApprovalRequired = requiresFreshApproval ? 1 : task.approval_required;
    const nextApprovedBy = requiresFreshApproval ? null : task.approved_by;
    const nextApprovedAt = requiresFreshApproval ? null : task.approved_at;
    db.prepare(`
      UPDATE tasks SET
        status = 'pending',
        model = ?,
        provider = ?,
        approval_required = ?,
        approved_by = ?,
        approved_at = ?,
        claimed_by = NULL,
        claim_token = NULL,
        lease_expires_at = NULL,
        last_heartbeat_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        result = NULL,
        attempts = 0
      WHERE id = ?
    `).run(nextModel, nextProvider, nextApprovalRequired, nextApprovedBy, nextApprovedAt, taskId);
    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'requeued', ?, ?)
    `).run(taskId, json({ manual: true, model: nextModel, provider: nextProvider, previous_status: task.status, fresh_approval_required: requiresFreshApproval }), nowIso());
    db.exec('COMMIT');
    releaseLeasesForTask(db, taskId);
    return {
      ...task,
      status: 'pending',
      model: nextModel,
      provider: nextProvider,
      approval_required: nextApprovalRequired,
      approved_by: nextApprovedBy,
      approved_at: nextApprovedAt,
      claimed_by: null,
      claim_token: null,
      lease_expires_at: null,
      last_heartbeat_at: null,
      started_at: null,
      finished_at: null,
      result: null,
      attempts: 0,
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * Claim the retry of one specific failed completion, atomically.
 *
 * Everything happens in one write transaction: the completion fence, the
 * attempt budget, the re-pend and the re-claim. Either the retry is claimed or
 * the task is left exactly as it was — a refused retry can never strand a task
 * in 'pending' with an exhausted budget. Tasks created by `localTaskSource`
 * are exempt from the budget (the local CLI owns their retry policy).
 *
 * @returns {object|null} the claimed task, or null when the retry is
 *   superseded, the budget is spent, or another owner took the task
 */
function retryTask(db, taskId, {
  workerId, expectedCompletionId, model = null, provider = null,
  leaseMinutes = 60, maxAttempts = 3, localTaskSource = null,
} = {}) {
  const localSources = localSourcesOf(localTaskSource);
  try {
    db.exec('BEGIN IMMEDIATE');
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) {
      db.exec('ROLLBACK');
      return null;
    }
    const stored = parseJson(task.result);
    if (!stored || stored.completion_id !== expectedCompletionId) {
      db.exec('ROLLBACK');
      return null; // a different completion now owns the task
    }
    if (task.status !== 'pending' && !REQUEUEABLE_STATUSES.includes(task.status)) {
      db.exec('ROLLBACK');
      return null; // running: someone else is on it
    }
    const effectiveMax = task.max_attempts > 0 ? task.max_attempts : maxAttempts;
    const locallyOwned = localSources.includes(task.source);
    if (!locallyOwned && task.attempts >= effectiveMax) {
      db.exec('ROLLBACK');
      return null; // the store's retry budget is spent
    }

    const nextModel = model || task.model;
    const nextProvider = model ? (provider || null) : task.provider;
    db.prepare(`
      UPDATE tasks SET
        status = 'pending',
        model = ?,
        provider = ?,
        claimed_by = NULL,
        claim_token = NULL,
        lease_expires_at = NULL,
        last_heartbeat_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        result = NULL
      WHERE id = ?
    `).run(nextModel, nextProvider, taskId);
    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'requeued', ?, ?)
    `).run(taskId, json({ auto: true, model: nextModel, provider: nextProvider, previous_status: task.status }), nowIso());

    const { claimed } = claimCandidateWithinTx(
      db, { ...task, model: nextModel, provider: nextProvider }, workerId, leaseMinutes,
    );
    if (!claimed) {
      db.exec('ROLLBACK');
      return null;
    }
    db.exec('COMMIT');
    // No lease release here: the previous claim's leases were released when it
    // completed, and the re-claim inside this transaction just acquired the
    // lease the retry needs. Releasing now would hand capacity back while the
    // retry is running.
    return claimed;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

/**
 * Release a running claim back to 'pending' after an interrupted run.
 *
 * Fenced by claimed_by/claim_token when supplied, so a stale worker cannot
 * re-pend a task another worker has since claimed. The interrupted attempt
 * produced no completion, so its result fields are cleared. `attempts` is
 * NOT reset: only an explicit requeue starts a fresh budget, which keeps the
 * store's retry accounting honest (and local CLI tasks are exempt from the
 * attempt cap anyway).
 *
 * @returns {object|null} the re-pended task, or null when no running claim
 *   matched (already completed, recovered, or reassigned)
 */
function recoverTask(db, taskId, { claimedBy = null, claimToken = null, reason = 'interrupted' } = {}) {
  try {
    db.exec('BEGIN IMMEDIATE');
    const conditions = ['id = ?', "status = 'running'"];
    const params = [taskId];
    if (claimedBy) { conditions.push('claimed_by = ?'); params.push(claimedBy); }
    if (claimToken) { conditions.push('claim_token = ?'); params.push(claimToken); }
    const task = db.prepare(`SELECT * FROM tasks WHERE ${conditions.join(' AND ')}`).get(...params);
    if (!task) {
      db.exec('ROLLBACK');
      return null;
    }
    db.prepare(`
      UPDATE tasks SET
        status = 'pending',
        claimed_by = NULL,
        claim_token = NULL,
        lease_expires_at = NULL,
        last_heartbeat_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        result = NULL
      WHERE id = ?
    `).run(taskId);
    db.prepare(`
      INSERT INTO task_events (task_id, event, payload, created_at)
      VALUES (?, 'recovered', ?, ?)
    `).run(taskId, json({ reason: String(reason) }), nowIso());
    db.exec('COMMIT');
    releaseLeasesForTask(db, taskId);
    return {
      ...task,
      status: 'pending',
      claimed_by: null,
      claim_token: null,
      finished_at: null,
      result: null,
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

module.exports = {
  createTask,
  claimNextTask,
  claimTaskById,
  claimGateRefusal,
  blockingDependencies,
  completeTask,
  failTask,
  requeueTask,
  retryTask,
  recoverTask,
};
