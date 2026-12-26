'use strict';

/**
 * Queue source construction, quota refresh before auto-routing claims, and the
 * run-next / run-by-id / drain / parallel-drain execution loops.
 */

const os = require('node:os');
const { executeJob, resolveAutoModel } = require('../../runners/execute.js');
const { resolvePaths } = require('../../core/snapshot.js');
const { refreshQuotaIfStale } = require('../../lib/quota-refresh.js');
const { isSqliteBusy } = require('../../queue/db-helpers.js');
const { OrchestratorSource, SqliteSource } = require('../../queue/sources.js');

/**
 * Refresh stale quota before a routing decision and report it on stderr.
 *
 * One line only when a collection ran: a fresh snapshot, an opt-out, a rate
 * limit and another process's refresh are the normal quiet cases. The
 * refresher never throws; a failure is reported as a skipped refresh, never as
 * a failed command.
 */
/** Refresh outcomes that mean "no collection was started by this command". */
const SILENT_REFRESH_REASONS = new Set(['fresh', 'disabled', 'rate limited', 'refreshed by another process']);

async function refreshQuotaForAuto(options) {
  const quotaPath = resolvePaths({ quotaPath: options.quota }).quotaPath;
  const outcome = await refreshQuotaIfStale({
    quotaPath,
    enabled: options.noQuotaRefresh !== true,
  });
  // One line only when a collection actually ran (or failed): nothing to do,
  // opted out, rate-limited, or already refreshed elsewhere stay silent.
  if (SILENT_REFRESH_REASONS.has(outcome.reason)) return outcome;
  if (outcome.refreshed) {
    const seconds = (outcome.durationMs ?? 0) / 1000;
    process.stderr.write(`quota refreshed in ${seconds.toFixed(1)}s\n`);
  } else {
    process.stderr.write(`quota refresh skipped: ${outcome.reason}\n`);
  }
  return outcome;
}

/** Refresh only when this claim will actually route an 'auto' model. */
async function refreshQuotaForClaim(source, options, { taskId = null } = {}) {
  if (options.noQuotaRefresh === true) return null;
  const needsRouting = taskId === null
    ? (typeof source.hasPendingAutoModel === 'function' && source.hasPendingAutoModel())
    : (typeof source.taskNeedsRouting === 'function' && source.taskNeedsRouting(taskId, options.model));
  if (!needsRouting) return null;
  return refreshQuotaForAuto(options);
}

function createSource(global) {
  if (global.source === 'orchestrator') {
    const workerId = global.workerId || `agentq-${os.hostname()}-${process.pid}`;
    return new OrchestratorSource(global.orchestratorUrl, workerId, {
      authToken: global.authToken,
      kind: global.kind,
    });
  }
  if (global.source !== 'local') throw new Error(`Unknown source: ${global.source}`);
  // --worker-id is the local claim identity when given: the MCP dispatcher
  // marks its workers so the queue can count dispatch claims.
  return new SqliteSource(global.db, { kind: global.kind, workerId: global.workerId || undefined });
}

/** Run `fn` against a source, opening (and closing) one for a bare db path. */
async function withSource(input, fn) {
  if (typeof input !== 'string') return fn(input);
  const source = new SqliteSource(input);
  try {
    return await fn(source);
  } finally {
    await source.stop();
  }
}

async function runNextOnce(source, options) {
  await refreshQuotaForClaim(source, options);
  let job;
  try {
    job = await source.claimNext(options);
  } catch (error) {
    // Another process holds the SQLite write lock (it is mid-claim). That is
    // not an empty queue: report it distinctly so drain() stops instead of
    // claiming there is nothing left to do.
    if (isSqliteBusy(error)) return { status: 'busy' };
    throw error;
  }
  if (!job) {
    // Nothing was claimable. If admission refused candidates, that is the
    // reason the queue looked empty, and the caller must report it.
    const refused = source.refused || [];
    if (refused.length) return { status: 'refused', refused };
    return { status: 'idle' };
  }
  return executeJob(job, options, source);
}

/**
 * Release a claim this process holds when a pre-launch step fails.
 *
 * The claim is already committed, but nothing has launched an executor, so no
 * other code path will ever report an outcome: without this release the task
 * sits 'running' until its lease expires (hours). The sink fences the write on
 * THIS job's claimed_by/claim_token, so a task another worker has since
 * re-claimed is left alone. `retryable: true` re-pends it because the failure
 * says nothing about the task: no run happened, and the attempt budget bounds
 * a failure that repeats.
 *
 * A failing release is logged, never allowed to replace the original error.
 */
async function releasePreLaunchClaim(source, job, error) {
  try {
    await source.sink.recover(job, error, { retryable: true });
  } catch (recoverErr) {
    console.error(`job #${job.id}: failed to release the claim for the error below (${recoverErr.message})`);
  }
}

async function claimForParallel(source, options) {
  // Same stale-quota rule as the sequential claim path: only a routing
  // decision needs fresh capacity.
  await refreshQuotaForClaim(source, options);
  const job = await source.claimNext(options);
  // A throw here is an AMBIGUOUS acknowledgement: there is no known job, so
  // there is no claim proof to release. Report it and leave the queue alone.
  if (!job) return { status: 'idle' };
  // Both steps below run after the claim is committed, so either failing
  // strands the task unless the claim is released here.
  try {
    // The SQLite claim already resolved and persisted the routed model; the
    // orchestrator source may still hand back 'auto', so resolve it here too.
    const model = resolveAutoModel(job.model, options);
    await source.sink.claim(job, { model });
    return { job, model };
  } catch (error) {
    await releasePreLaunchClaim(source, job, error);
    // Log the reason as the runner's resolveExecutor handler does: the caller
    // turns this into a one-line exit status, so the cause belongs in the run
    // log too. The original error is what escapes.
    console.error(`job ${job.id}: ${error?.message ?? error}`);
    throw error;
  }
}

async function runNext(input, options) {
  return withSource(input, (source) => runNextOnce(source, options));
}

/**
 * Run one specific task by id (full id or unique prefix).
 *
 * Same executor, admission and exit-code semantics as run-next; the only
 * difference is which task is claimed. A task that is not pending is an error
 * (the caller named it), while an admission refusal is reported as `refused`
 * so the CLI exits 2 with the reason and the task stays pending.
 */
async function runByIdOnce(source, options) {
  if (!options.id) throw new Error('run requires --id');
  await refreshQuotaForClaim(source, options, { taskId: options.id });
  let job;
  try {
    job = await source.claimById(options);
  } catch (error) {
    if (isSqliteBusy(error)) return { status: 'busy' };
    throw error;
  }
  if (!job) {
    const refused = source.refused || [];
    if (refused.length) return { status: 'refused', refused };
    return { status: 'idle' };
  }
  return executeJob(job, options, source);
}

async function runById(input, options) {
  return withSource(input, (source) => runByIdOnce(source, options));
}

async function drain(input, options) {
  return withSource(input, (source) => drainSource(source, options));
}

async function drainSource(source, options) {
  const summary = { status: 'drained', ran: 0, succeeded: 0, failed: 0, unverified: 0 };
  const refused = [];
  while (true) {
    const result = await runNext(source, options);
    if (result.status === 'refused') {
      refused.push(...result.refused);
      break;
    }
    if (result.status === 'busy') {
      // Another process holds the SQLite write lock — stop rather than spin
      // waiting for it, but report 'busy', not 'drained': pending jobs may
      // remain untouched, this was not a genuinely empty queue.
      summary.status = 'busy';
      break;
    }
    if (result.status === 'idle') break;
    summary.ran += 1;
    if (result.status === 'succeeded') summary.succeeded += 1;
    else if (result.status === 'unverified') summary.unverified += 1;
    else if (result.status === 'failed') summary.failed += 1;
    if (options.stopWhen && result.stop) { summary.stop = true; break; }
  }
  if (refused.length) {
    summary.refused = refused;
    // Nothing ran and something was refused: the queue is not empty, it is
    // unrunnable for this worker.
    if (summary.ran === 0) summary.status = 'refused';
  }
  if (typeof source.status === 'function') {
    const blocked = source.status().filter(j => j.status === 'blocked').length;
    if (blocked > 0) summary.blocked = blocked;
  }
  return summary;
}

/**
 * Parallel drain — runs up to N independent jobs concurrently.
 * Jobs with unsatisfied dependencies are skipped until their deps complete.
 * Rate-limit leases prevent model contention.
 */
async function drainParallel(input, options, parallelism) {
  return withSource(input, (source) => drainParallelSource(source, options, parallelism));
}

async function drainParallelSource(source, options, parallelism) {
  const summary = { status: 'drained', ran: 0, succeeded: 0, failed: 0, unverified: 0, parallel: parallelism };
  const refused = [];
  const running = new Map(); // slot → Promise
  let nextSlot = 0;
  let stopRequested = false;
  let firstError = null;

  function startClaimed(claimed) {
    const slot = nextSlot++;
    const promise = Promise.resolve().then(() => executeJob(claimed.job, options, source, {
      preclaimedModel: claimed.model,
    })).then(result => {
      running.delete(slot);
      summary.ran += 1;
      if (result.status === 'succeeded') summary.succeeded += 1;
      else if (result.status === 'unverified') summary.unverified += 1;
      else if (result.status === 'failed') summary.failed += 1;
      if (options.stopWhen && result.stop) {
        stopRequested = true;
        summary.stop = true;
      }
      return result;
    }).catch(err => {
      // An infrastructure failure (output disk, worktree setup, remote report,
      // etc.) must stop new claims, but peers already claimed by this drain
      // still need to finish and report their state before the error escapes.
      running.delete(slot);
      if (!firstError) firstError = err;
      stopRequested = true;
      return { status: 'error' };
    });
    running.set(slot, promise);
  }

  async function fillSlots() {
    if (stopRequested) return;
    const batch = [];
    while (running.size + batch.length < parallelism && !stopRequested) {
      let claimed;
      try {
        claimed = await claimForParallel(source, options);
      } catch (err) {
        if (isSqliteBusy(err)) {
          summary.status = 'busy';
        } else if (!firstError) {
          firstError = err;
        }
        stopRequested = true;
        break;
      }
      if (claimed.status === 'busy') {
        summary.status = 'busy';
        stopRequested = true;
        break;
      }
      if (claimed.status === 'idle') {
        // Nothing claimable: keep the admission refusals so the caller can
        // explain why instead of reporting an empty queue.
        if (source.refused?.length) refused.push(...source.refused);
        break;
      }
      batch.push(claimed);
    }

    // Complete the whole claim wave before starting any executor. This is
    // important for remote claims too: a fast setup failure can recover a task
    // before the next HTTP claim returns, causing two slots to select it.
    for (const claimed of batch) startClaimed(claimed);
  }

  while (true) {
    await fillSlots();
    if (running.size === 0) break;
    // A stop/error prevents new claims, but all jobs already claimed by this
    // drain finish and report their terminal state before it returns or throws.
    await Promise.race(running.values());
  }

  if (firstError) throw firstError;
  if (refused.length) {
    summary.refused = refused;
    if (summary.ran === 0) summary.status = 'refused';
  }
  if (typeof source.status === 'function') {
    const blocked = source.status().filter(j => j.status === 'blocked').length;
    if (blocked > 0) summary.blocked = blocked;
  }
  return summary;
}

module.exports = {
  SILENT_REFRESH_REASONS,
  refreshQuotaForAuto,
  refreshQuotaForClaim,
  createSource,
  withSource,
  runNextOnce,
  runNext,
  runByIdOnce,
  runById,
  drain,
  drainSource,
  drainParallel,
  drainParallelSource,
};
