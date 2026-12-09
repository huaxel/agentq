'use strict';

/**
 * Orchestrator worker and rate-limit queries — registration, heartbeats,
 * lease management, and utilization.
 */

const { nowIso, uuidv4, json } = require('./db-helpers.js');

function registerWorker(db, worker) {
  const ts = nowIso();
  db.prepare(`
    INSERT INTO workers (id, name, executor, provider, model, capabilities, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      executor = excluded.executor,
      provider = excluded.provider,
      model = excluded.model,
      capabilities = excluded.capabilities,
      last_seen = excluded.last_seen
  `).run(
    worker.id,
    worker.name || null,
    worker.executor || null,
    worker.provider || null,
    worker.model || null,
    json(worker.capabilities || []),
    ts,
  );
  return { id: worker.id, ...worker, last_seen: ts };
}

function listWorkers(db) {
  return db.prepare('SELECT * FROM workers ORDER BY id').all();
}

function heartbeatWorker(db, workerId) {
  db.prepare(
    'UPDATE workers SET last_seen = ? WHERE id = ?',
  ).run(nowIso(), workerId);
}

/**
 * Renew one claim's lease — the exact task this worker holds under this proof.
 *
 * Liveness is claim-scoped, not worker-scoped: a heartbeat names the claim it
 * reports, and only that claim's row matches. Otherwise a live worker could
 * keep a dead claim (its own earlier attempt, or a same-named worker's) in the
 * recovery window, and recoverExpiredTasks would never re-pend it. Without a
 * renewal a task that legitimately outlives its claim-time lease would be
 * re-pended (and duplicated) even while its worker keeps heartbeating.
 *
 * The task row and the rate-limit leases the claim took are renewed in one
 * transaction, so a non-matching proof changes neither.
 *
 * @returns {boolean} true when the task row matched this claim and was renewed
 */
function renewTaskClaimLease(db, taskId, workerId, claimToken, leaseMinutes = 60) {
  // A missing part of the fence is not a weaker fence: it renews nothing.
  if (!taskId || !workerId || !claimToken) return false;
  const ts = nowIso();
  const leaseExpires = new Date(Date.now() + leaseMinutes * 60 * 1000).toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    const renewed = db.prepare(`
      UPDATE tasks SET last_heartbeat_at = ?, lease_expires_at = ?
      WHERE id = ? AND claimed_by = ? AND claim_token = ? AND status = 'running'
    `).run(ts, leaseExpires, taskId, workerId, claimToken);
    if (Number(renewed.changes) === 0) {
      db.exec('ROLLBACK');
      return false;
    }
    // The claim still holds; keep the rate capacity it took for the same
    // window. Scoped by task id inside the transaction, so a rejected proof
    // never extends capacity either.
    db.prepare('UPDATE rate_leases SET expires_at = ? WHERE task_id = ?')
      .run(leaseExpires, taskId);
    db.exec('COMMIT');
    return true;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw err;
  }
}

// --- Rate limit queries ---

function setRateLimit(db, rl) {
  // SQLite treats NULL as distinct from itself in a PRIMARY KEY/UNIQUE index,
  // so ON CONFLICT never fires for a NULL model column — each call would
  // insert a duplicate row instead of updating. Use '' (the column's own
  // schema default) so global (model-less) limits are a stable, updatable key.
  db.prepare(`
    INSERT INTO rate_limits (provider, metric, model, limit_val)
    VALUES (?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET limit_val = excluded.limit_val
  `).run(rl.provider, rl.metric, rl.model || '', rl.limit_val);
}

function getRateLimits(db, provider) {
  if (provider) {
    return db.prepare(
      'SELECT * FROM rate_limits WHERE provider = ?',
    ).all(provider);
  }
  return db.prepare('SELECT * FROM rate_limits').all();
}

function leaseResource(db, lease) {
  db.prepare(`
    INSERT INTO rate_leases (id, provider, model, metric, amount, task_id, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    lease.id || uuidv4(),
    lease.provider,
    lease.model || null,
    lease.metric,
    lease.amount,
    lease.task_id,
    lease.expires_at,
  );
}

function releaseLease(db, leaseId) {
  db.prepare('DELETE FROM rate_leases WHERE id = ?').run(leaseId);
}

function releaseLeasesForTask(db, taskId) {
  db.prepare('DELETE FROM rate_leases WHERE task_id = ?').run(taskId);
}

// model === undefined -> no model filter (every lease for provider+metric,
//   used for provider-wide/global rate limits); model === null -> only
//   leases explicitly recorded with no model; a string -> that exact model.
function getActiveLeases(db, provider, metric, model) {
  const modelClause = model === undefined ? '' : model === null ? 'AND model IS NULL' : 'AND model = ?';
  const rows = db.prepare(`
    SELECT SUM(amount) as total FROM rate_leases
    WHERE provider = ? AND metric = ? AND expires_at > ?
    ${modelClause}
  `).all(
    provider,
    metric,
    nowIso(),
    ...(model !== undefined && model !== null ? [model] : []),
  );
  if (!rows.length || rows[0].total == null) return [{ total: 0 }];
  return rows;
}

/**
 * Group a provider's rate limits by metric, pairing each metric's global
 * (model-less) limit with the limit for the task's model, if any.
 * Uses the task's model for scoping; if model is null, only global limits apply.
 */
function getApplicableMetrics(limits, model) {
  const metrics = [...new Set(limits.map(l => l.metric))];
  const applicable = [];
  for (const metric of metrics) {
    const globalLimit = limits.find(l => l.metric === metric && (!l.model || l.model === ''));
    const modelLimit = model ? limits.find(l => l.metric === metric && l.model === model) : null;
    if (globalLimit || modelLimit) {
      applicable.push({ metric, globalLimit, modelLimit });
    }
  }
  return applicable;
}

/**
 * Acquire rate-limit capacity for a task inside the caller's active
 * transaction, so INSERTs are rolled back on failure (the caller does
 * ROLLBACK + continue instead of releasing leases). Must only be called
 * after BEGIN IMMEDIATE.
 *
 * Returns an array of lease objects on success, or null if capacity is
 * exhausted. Returns an empty array when no limits are defined for this
 * provider or none apply to this model (capacity is unlimited).
 */
function acquireRateLimitLeaseWithinTx(db, provider, model, taskId, leaseTtlMinutes = 120) {
  const limits = getRateLimits(db, provider);
  if (!limits.length) return [];

  const applicable = getApplicableMetrics(limits, model);
  if (!applicable.length) return [];

  // Check capacity across all applicable limits jointly
  for (const { metric, globalLimit, modelLimit } of applicable) {
    if (globalLimit) {
      const active = getActiveLeases(db, provider, metric, undefined);
      const totalUsed = active.length ? active[0].total : 0;
      if (globalLimit.limit_val - totalUsed <= 0) return null;
    }
    if (modelLimit) {
      const active = getActiveLeases(db, provider, metric, model);
      const totalUsed = active.length ? active[0].total : 0;
      if (modelLimit.limit_val - totalUsed <= 0) return null;
    }
  }

  const leaseResults = [];
  for (const { metric } of applicable) {
    const leaseId = uuidv4();
    const expiresAt = new Date(Date.now() + leaseTtlMinutes * 60 * 1000).toISOString();
    const amount = 1;

    db.prepare(`
      INSERT INTO rate_leases (id, provider, model, metric, amount, task_id, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(leaseId, provider, model || null, metric, amount, taskId, expiresAt);

    leaseResults.push({ id: leaseId, metric, amount });
  }

  return leaseResults;
}

// --- Utilization ---

/**
 * Map key for a lease scope. A model-less scope (`undefined` = every model for
 * the provider+metric, `null` = only leases recorded with no model) must not
 * collide with a model named like the empty string, so the key is the JSON of
 * the scope tuple.
 */
function leaseScopeKey(provider, metric, model) {
  return JSON.stringify(model === undefined ? [provider, metric] : [provider, metric, model]);
}

/**
 * Sum active lease amounts once per provider/metric and once per
 * provider/metric/model.
 *
 * getActiveLeases answers one scope per call; a view that reports many limits
 * wants all of them, and read one at a time it cost one query per metric. Both
 * groupings travel in one statement, each over the same rows under the same
 * expiry bound, so the provider-wide total and the model split cannot disagree
 * about which leases are active.
 *
 * Every total is a SQLite SUM over the lease rows themselves. Adding model
 * subtotals together in JS would not be the same number: doubles do not add
 * associatively, so a metric total sitting on a displayed-rounding threshold
 * (0.015 + 0.015 + 0.005 = 0.035) can come out as 0.034999999999999996 — 0.03
 * once rounded — while the sum of its model subtotals rounds to 0.04.
 *
 * Active leases are deleted when released, so the scan is bounded by the leases
 * currently held rather than by expired history, and idx_rate_leases_expires
 * serves the range.
 *
 * @param {string|null} provider restricts the read to one provider; null reads
 *   every provider (the whole-view case)
 * @returns {{byMetric: Map<string, number>, byScope: Map<string, number>}}
 *   byMetric sums every model of a provider+metric; byScope keeps the models
 *   apart, with a null key for leases recorded without one.
 */
function activeLeaseTotals(db, provider = null, ts = nowIso()) {
  const providerClause = provider == null ? '' : 'AND provider = ?';
  const rows = db.prepare(`
    SELECT 'metric' AS scope, provider, metric, NULL AS model, SUM(amount) AS total
    FROM rate_leases
    WHERE expires_at > ? ${providerClause}
    GROUP BY provider, metric
    UNION ALL
    SELECT 'model' AS scope, provider, metric, model, SUM(amount) AS total
    FROM rate_leases
    WHERE expires_at > ? ${providerClause}
    GROUP BY provider, metric, model
  `).all(...(provider == null ? [ts, ts] : [ts, provider, ts, provider]));
  const byMetric = new Map();
  const byScope = new Map();
  for (const row of rows) {
    if (row.scope === 'metric') {
      byMetric.set(leaseScopeKey(row.provider, row.metric, undefined), row.total);
    } else {
      byScope.set(leaseScopeKey(row.provider, row.metric, row.model), row.total);
    }
  }
  return { byMetric, byScope };
}

/** Used capacity for one scope, matching getActiveLeases' model semantics. */
function activeLeaseTotalFor(totals, provider, metric, model) {
  const scope = model === undefined ? totals.byMetric : totals.byScope;
  return scope.get(leaseScopeKey(provider, metric, model)) || 0;
}

function utilizationBlock(limit, model, totalUsed) {
  return {
    provider: limit.provider,
    metric: limit.metric,
    model,
    limit: limit.limit_val,
    used: Math.round(totalUsed * 100) / 100,
    remaining: Math.max(0, limit.limit_val - totalUsed),
    utilization: Math.round((totalUsed / limit.limit_val) * 10000) / 100,
  };
}

/**
 * Utilization blocks for one provider's limits in one model scope, reading the
 * used amounts from an already-computed `totals` snapshot instead of querying
 * per metric.
 */
function utilizationFor(limits, provider, model, totals) {
  // When model is specified, try to find a model-specific limit for that
  // model. If found, return utilization for that specific limit.
  if (model) {
    const modelSpecificLimits = limits.filter(
      l => l.provider === provider && l.model === model,
    );
    if (modelSpecificLimits.length) {
      return modelSpecificLimits.map(limit => utilizationBlock(
        limit,
        model,
        activeLeaseTotalFor(totals, provider, limit.metric, model),
      ));
    }
    // No model-specific limit found — fall through to global limits below
  }

  // Global limits (or per-metric fallback if model is null/undefined)
  const globalLimits = limits.filter(l => !l.model || l.model === '');
  const limitsToReport = globalLimits.length ? globalLimits : (() => {
    const map = new Map();
    for (const l of limits) {
      if (!map.has(l.metric)) map.set(l.metric, l);
    }
    return [...map.values()];
  })();

  return limitsToReport.map(limit => utilizationBlock(
    limit,
    limit.model || model || null,
    activeLeaseTotalFor(totals, provider, limit.metric, limit.model || undefined),
  ));
}

/**
 * Get effective rate-limit utilization (used / limit) for a provider.
 * When `model` is provided, returns utilization scoped to that model;
 * when null, returns utilization across all models.
 */
function getProviderUtilization(db, provider, model) {
  const limits = getRateLimits(db, provider);
  if (!limits.length) return [];
  return utilizationFor(limits, provider, model, activeLeaseTotals(db, provider));
}

/**
 * Every configured limit in the order getRateLimits(db, provider) returns one
 * provider's limits — the (provider, metric, model) primary key — carrying the
 * rowid along.
 *
 * The order has to come from SQLite. Its BINARY collation compares UTF-8
 * bytes, while JS compares UTF-16 code units, and the two disagree as soon as
 * a name holds a supplementary character: `model-\u{1F600}` sorts after
 * `model-\u{FF5E}` in SQLite and before it in JS. Keeping the rowid lets the
 * caller restore insertion order with a numeric sort instead of matching
 * SQLite's collation by hand.
 */
function readLimitsInPrimaryKeyOrder(db) {
  return db.prepare(`
    SELECT rowid AS row_id, * FROM rate_limits
    ORDER BY provider, metric, model
  `).all();
}

/**
 * The first utilization block for every model scope of one provider, built
 * from that provider's limits in primary-key order.
 *
 * listUtilization reports only the first block of each definition's scope. That
 * selection rule is utilizationFor's: a limit of the definition's own model
 * wins over the global limits, which in turn win over the first limit per
 * metric. Every branch picks a row by primary-key order, so one pass over a
 * provider's limits answers all of its scopes — re-running the filters once per
 * definition would be O(definitions × that provider's limits).
 *
 * @param {object} totals the activeLeaseTotals snapshot the blocks read from
 * @param {object[]} limits one provider's limits in primary-key order
 * @param {string} provider the provider those limits belong to
 * @returns {(model: string|undefined) => object|null} block lookup by scope
 */
function firstBlockByScope(totals, limits, provider) {
  const firstByModel = new Map();
  const firstByMetric = new Map();
  for (const limit of limits) {
    if (!firstByModel.has(limit.model)) firstByModel.set(limit.model, limit);
    if (!firstByMetric.has(limit.metric)) firstByMetric.set(limit.metric, limit);
  }
  // A global limit wins over the per-metric fallback, and NULL and '' models
  // both count as global.
  const firstReported = limits.find(limit => !limit.model)
    || firstByMetric.values().next().value
    || null;

  return (model) => {
    if (model) {
      const exact = firstByModel.get(model);
      if (exact) {
        return utilizationBlock(exact, model, activeLeaseTotalFor(totals, provider, exact.metric, model));
      }
    }
    if (!firstReported) return null;
    return utilizationBlock(
      firstReported,
      firstReported.model || model || null,
      activeLeaseTotalFor(totals, provider, firstReported.metric, firstReported.model || undefined),
    );
  };
}

/**
 * Utilization for every configured rate-limit definition: the unfiltered
 * view behind `GET /api/utilization`.
 *
 * One block per definition, selected the way that endpoint has always selected
 * it — the first utilization block for the definition's own provider and model
 * scope — so a scope with several metrics still yields one entry per
 * definition. Reporting that used to cost a rate-limit read and a lease read
 * per definition; it is now two reads for the whole view.
 */
function listUtilization(db) {
  const limits = readLimitsInPrimaryKeyOrder(db);
  if (!limits.length) return [];
  const totals = activeLeaseTotals(db);

  const limitsByProvider = new Map();
  for (const limit of limits) {
    const group = limitsByProvider.get(limit.provider);
    if (group) group.push(limit);
    else limitsByProvider.set(limit.provider, [limit]);
  }
  const blocksByProvider = new Map();
  for (const [provider, providerLimits] of limitsByProvider) {
    blocksByProvider.set(provider, firstBlockByScope(totals, providerLimits, provider));
  }

  // Definitions are reported in insertion order, which is the order the
  // whole-table read behind the old per-definition loop returned. The rows are
  // in primary-key order here, so rowid puts them back.
  return [...limits].sort((a, b) => a.row_id - b.row_id).map((limit) => {
    const block = blocksByProvider.get(limit.provider)(limit.model || undefined);
    return block || { metric: limit.metric, provider: limit.provider };
  });
}

module.exports = {
  registerWorker,
  listWorkers,
  heartbeatWorker,
  renewTaskClaimLease,
  setRateLimit,
  getRateLimits,
  leaseResource,
  releaseLease,
  releaseLeasesForTask,
  getActiveLeases,
  acquireRateLimitLeaseWithinTx,
  getProviderUtilization,
  listUtilization,
};
