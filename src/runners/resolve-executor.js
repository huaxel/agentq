'use strict';

/**
 * Executor and model/harness resolution for agentq jobs, plus attempt-outcome
 * attribution and recording.
 */

const path = require('node:path');
const { loadRunnables, harnessForModel } = require('../core/catalog.js');
const { providerFor, resolveAutoModel: resolveAutoModelFor } = require('../core/auto-model.js');
const { loadConfig } = require('../lib/model-picker.js');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_EXECUTOR = path.join(ROOT, 'pi-task.sh');
const CLAUDE_EXECUTOR = path.join(ROOT, 'claude-task.sh');
const WORKFLOW_EXECUTOR = path.join(ROOT, 'pi-workflow.sh');
const CUA_FEEDBACK_EXECUTOR = path.join(ROOT, 'src', 'runners', 'cua-feedback.js');
// Harnesses agentq can launch. A runnable that names anything else is a
// catalog entry without an executor: refuse it before claiming rather than
// silently running the model on a harness it was not scored for.
const EXECUTABLE_HARNESSES = Object.freeze(['pi', 'claude']);

// Resolve the model a job will run on. Explicit models pass through; 'auto'
// is decided by the routing core (runnables + ROI scores + quota freshness)
// and throws when nothing is eligible, rather than falling back silently.
function resolveAutoModel(storedModel, options = {}) {
  if (storedModel !== 'auto') return storedModel;
  return resolveAutoModelFor(storedModel, {
    tier: options.tier,
    quotaPath: options.quota,
    threshold: options.threshold,
    // Every documented routing input travels with the runner too: dropping
    // one here silently routed a run against the wrong snapshot.
    roiOutputPath: options.roiOutputPath,
    runnablesPath: options.runnablesPath,
    roiConfigPath: options.roiConfigPath,
    config: options.config,
    pathHealth: options.pathHealth,
    trackRecords: options.trackRecords,
  }).model;
}

/**
 * The config this run attributes against: the one that routed it.
 *
 * Same precedence as `resolvePaths` (src/core/snapshot.js), which the router
 * itself uses: an already-loaded `config`, else the option's path, else
 * `AGENTQ_ROI_CONFIG`, else the home setup merged over the method defaults.
 * Reading the ambient default regardless would attribute a run to paths from a
 * different setup than the one that routed it — the same mistake as dropping a
 * routing input, and silent for the same reason: both configs are plausible,
 * only one is this run's.
 *
 * @param {{ config?: Record<string, any>, roiConfigPath?: string }} [options]
 * @returns {Record<string, any>|null}
 */
function attributionConfig(options = {}) {
  if (options.config) return options.config;
  const configPath = options.roiConfigPath ?? process.env.AGENTQ_ROI_CONFIG ?? null;
  return loadConfig(configPath);
}

/**
 * The quota path the attempt actually ran on: the routed provider persisted
 * on the job, else the explicit model's attributed path. Null when no path
 * is known — the caller then skips the row.
 *
 * @param {{ provider?: string|null }} [job]
 * @param {string|null} [model]
 * @param {{ config?: Record<string, any>, roiConfigPath?: string }} [options]
 * @returns {string|null}
 */
function attemptPathFor(job = {}, model = null, options = {}) {
  if (job && typeof job.provider === 'string' && job.provider) return job.provider;
  if (typeof model !== 'string' || !model) return null;
  try {
    return providerFor(model, attributionConfig(options)) || null;
  } catch {
    return null;
  }
}

/**
 * Write one path-outcome row per attempt through the sink, so the DB sink
 * records it and non-DB (file/remote) sinks no-op. Recording never fails
 * the job: a throw is logged to stderr and the run continues.
 */
async function recordAttemptOutcome(sink, job, { path, model, outcome }) {
  if (!path || typeof sink.recordPathOutcome !== 'function') return;
  try {
    await sink.recordPathOutcome(job, { path, model, outcome });
  } catch (error) {
    console.error(`job #${job?.id}: path outcome not recorded (${error instanceof Error ? error.message : String(error)})`);
  }
}

// A missing runnables file must not break explicit pi models, so it degrades to
// "no catalog" (default pi harness). A malformed one is a real mistake and is
// surfaced, because silently launching a different harness is worse.
function loadRunnablesForExecutor(options = {}) {
  if (Array.isArray(options.runnables)) return options.runnables;
  try {
    return loadRunnables(options.runnablesPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
}

// Which harness runs this model. Explicit models that are not runnables (jules,
// a custom --executor target) keep the default pi harness.
function resolveHarness(model, options = {}) {
  const harness = harnessForModel(loadRunnablesForExecutor(options), model);
  if (harness === null) return 'pi';
  if (!EXECUTABLE_HARNESSES.includes(harness)) {
    throw new Error(
      `Model ${model} declares harness '${harness}', which agentq cannot execute ` +
        `(known harnesses: ${EXECUTABLE_HARNESSES.join(', ')}).`,
    );
  }
  return harness;
}

function resolveExecutor(job, options = {}) {
  // The resolved model (auto already expanded) decides the harness. Feedback
  // and CUA stay pi-only: their executors are pi sessions, not Claude Code.
  const model = options.model ?? job?.model ?? null;
  const harness = resolveHarness(model, options);
  if (options?.cua) {
    if (job?.kind !== 'feedback') throw new Error('--cua can run feedback jobs only.');
    if (harness === 'claude') {
      throw new Error(`--cua runs feedback jobs on pi only; model ${model} uses the claude harness.`);
    }
    return CUA_FEEDBACK_EXECUTOR;
  }
  if (job?.kind === 'feedback' && harness === 'claude') {
    throw new Error(
      `Feedback jobs run on pi only; model ${model} uses the claude harness. ` +
        'Enqueue the task with a pi-harness model.',
    );
  }
  // Workflow mode: use pi-workflow.sh instead of pi-task.sh
  if (options?.workflow || job?.workflow) {
    if (harness === 'claude') {
      throw new Error(`--workflow is pi-only; model ${model} uses the claude harness.`);
    }
    if (options?.executor) return path.resolve(options.executor);
    return path.resolve(WORKFLOW_EXECUTOR);
  }
  // Explicit executor choices (CLI flag, then the job's persisted executor)
  // keep winning; the harness only supplies the default.
  if (options?.executor) return path.resolve(options.executor);
  if (job?.executor) return path.resolve(job.executor);
  if (harness === 'claude') return path.resolve(CLAUDE_EXECUTOR);
  return path.resolve(DEFAULT_EXECUTOR);
}


/**
 * The executor's first positional argument.
 *
 * A GitHub task keeps its issue number (the documented standalone contract);
 * a spec task has none, so it passes its own id and the executor names the
 * worktree from the pinned title.
 *
 * @param {Record<string, any>} job
 * @param {Record<string, any>|null} [input] the validated pinned input
 * @returns {string}
 */
function executorSubject(job, input = job.task_input ?? null) {
  if (input && input.source === 'github') return String(input.ref);
  if (input) return String(job.id);
  return String(job.issue_number);
}

module.exports = {
  DEFAULT_EXECUTOR,
  CLAUDE_EXECUTOR,
  WORKFLOW_EXECUTOR,
  CUA_FEEDBACK_EXECUTOR,
  EXECUTABLE_HARNESSES,
  resolveAutoModel,
  attributionConfig,
  attemptPathFor,
  recordAttemptOutcome,
  loadRunnablesForExecutor,
  resolveHarness,
  resolveExecutor,
  executorSubject,
};
