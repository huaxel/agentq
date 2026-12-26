'use strict';

/**
 * Remote HTTP queue source (`--source orchestrator`) backed by OrchestratorWorker.
 */

const fs = require('node:fs');
const path = require('node:path');
const { OrchestratorWorker } = require('./worker.js');
const { attributePath } = require('@juanbenjumea/roi-tracker/lib/path-attribution.js');
const { loadConfigFor } = require('../lib/model-picker.js');
const { homeDataPath } = require('@juanbenjumea/roi-tracker/lib/home.js');
const { EXECUTOR_TIMEOUT_MS } = require('./job-state.js');
const {
  enqueueKind,
  enqueueInput,
  enqueueExecutionPolicy,
  currentBranch,
  normalizeTask,
} = require('./source-helpers.js');

class OrchestratorSource {
  constructor(baseUrl, workerId, options = {}) {
    this.worker = new OrchestratorWorker(baseUrl, workerId, {
      authToken: options.authToken,
      heartbeatInterval: options.heartbeatInterval,
    });
    this.kind = options.kind || 'github_issue';
    this.issueRunner = options.issueRunner;
    // AGENTQ_WORKER_DIR relocates the worker's logs/worktrees (tests use it to
    // stay out of the checkout).
    const workerDir = process.env.AGENTQ_WORKER_DIR || homeDataPath('agentq-worker');
    this.worktreeBase = options.worktreeBase || path.join(workerDir, 'worktrees');
    this.logBase = options.logBase || path.join(workerDir, 'logs');
    this.inProcessRetry = false;
    this._started = false;
    // claimNext() claims over HTTP eagerly, before executeJob's trust gate
    // runs — a refused job must release that claim (see execute.js).
    this.claimIsRemote = true;
    // The source is its own sink: claim/finish/recover/requeue map to worker API calls.
    this.sink = this;
  }

  async start() {
    if (this._started) return;
    await this.worker.register({
      name: this.worker.workerId,
      executor: 'agentq',
      capabilities: [this.kind],
    });
    this.worker.startHeartbeat();
    this._started = true;
  }

  async stop() {
    if (!this._started) return;
    this.worker.stopHeartbeat();
    this._started = false;
  }

  async claimNext(options = {}) {
    const kind = options.kind || this.kind;
    if (kind === 'feedback'
      && ((!options.executor && !options.cua) || !options.model
        || (!options.sandbox && !options.cua && !options.allowUntrusted))) {
      throw new Error('feedback claims require an executor, model, and sandbox boundary before queue access');
    }
    const task = await this.worker.claimNext({
      kind,
      model: kind === 'feedback' ? undefined : options.model,
      modelOverride: kind === 'feedback' ? options.model : undefined,
      maxAttempts: options.maxAttempts,
      // Claim a lease long enough to cover the whole job up front. Heartbeats
      // normally renew it while the async executor runs, but a temporary event
      // loop stall or network interruption must not let recovery duplicate a
      // legitimately long-running task.
      leaseMinutes: Math.ceil(EXECUTOR_TIMEOUT_MS / 60_000) + 30,
    });
    if (!task) return null;
    return normalizeTask(task);
  }

  async enqueue(options = {}) {
    if (!options.repo) throw new Error('enqueue requires --repo');
    const repo = path.resolve(options.repo);
    if (!fs.existsSync(repo)) throw new Error(`Repo path does not exist: ${repo}`);
    const executionPolicy = enqueueExecutionPolicy(options, enqueueKind(options));
    const { kind, issue, taskInput } = enqueueInput(options, repo, this.issueRunner);

    const model = options.model || 'auto';
    const base = options.base || currentBranch(repo);
    const trusted = !options.untrusted && options.trusted;
    const trustLevel = trusted ? 'trusted_agent' : 'agent';
    const config = loadConfigFor();
    const provider = model === 'auto' ? null : attributePath(config, model).pathId;

    const task = await this.worker.enqueue({
      kind,
      repo,
      issue_num: issue,
      base_branch: base,
      model,
      provider,
      routing_policy: options.tier ? { tier: options.tier } : null,
      execution_policy: executionPolicy,
      prompt: JSON.stringify(taskInput),
      executor: options.executor ? path.resolve(options.executor) : null,
      trust_level: trustLevel,
      approval_required: trusted ? 0 : 1,
    });
    return { id: task.id, status: trusted ? 'pending' : 'pending_approval' };
  }

  // JobSink interface (also exposed via this.sink)
  async claim(job, { model }) {
    // Claim already happened via HTTP; no local event to write.
  }

  async finish(job, result) {
    await this.worker.complete(job.id, {
      attempt_id: result.attemptId,
      input_sha256: result.inputSha256,
      status: result.status,
      exit: result.exit,
      worktree: result.worktree,
      branch: result.branch,
      session: result.session,
      usage: result.usage,
      log: result.log,
      verified: result.verified,
      verification: result.verification,
      setup: result.setup ?? null,
      stop: result.stop,
      unexpected_commits: result.unexpectedCommits ?? null,
      result_file: result.resultFile ?? null,
    }, {
      // The job's own proof, passed explicitly: this worker may hold a newer
      // claim on the same task by now, and completing with that one would
      // report this job's outcome against a run that did not produce it.
      claimToken: job.claim_token || null,
    });
    // The server owns the stored status; there is no local completion receipt.
    return { completionId: null, status: result.status };
  }

  async recover(job, err, { retryable = true } = {}) {
    await this.worker.fail(job.id, err || 'worker error during execution', {
      retryable,
      claimToken: job.claim_token || null,
    });
  }

  async requeue(job, { auto, retryCount }) {
    // Retry is handled server-side via max_attempts.
  }

  jobLogPath(id) {
    fs.mkdirSync(this.logBase, { recursive: true });
    return path.join(this.logBase, `agentq-job-${id}.log`);
  }

  worktreePath(id) {
    fs.mkdirSync(this.worktreeBase, { recursive: true });
    return path.join(this.worktreeBase, `job-${id}`);
  }

  // No-ops for orchestrator source (handled server-side)
  recordUsage() {}
  async fireCallback() {}

  /**
   * File/remote sink no-op: this worker reports the completion over HTTP and
   * the orchestrator records the outcome itself, in its completion route
   * (src/interfaces/http/routes.js, recordCompletionOutcome). Recording here
   * as well would double-count every remote attempt.
   */
  async recordPathOutcome() {}
}


module.exports = {
  OrchestratorSource,
};
