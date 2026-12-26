'use strict';

/**
 * In-process SQLite queue source (`--source local`) and its JobSink adapter.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { admit } = require('../core/admission.js');
const { validateTaskJob } = require('../core/task-input.js');
const { attributePath } = require('@juanbenjumea/roi-tracker/lib/path-attribution.js');
const { loadConfigFor } = require('../lib/model-picker.js');
const { resolveAutoModel: resolveAutoModelFor, storedTier } = require('../core/auto-model.js');
const { loadPathHealth } = require('./path-health.js');
const { loadTrackRecords } = require('./track-records.js');
const {
  cancelJob,
  jobWorktreePath,
  readPidFile,
  removePidFile,
} = require('./job-state.js');
const { pidAlive } = require('../lib/pid-alive.js');
const {
  claimNextTask,
  claimTaskById,
  completeTask,
  createTask,
  createTaskEvent,
  failTask,
  getTask,
  LOCAL_TASK_SOURCES,
  listTasks,
  recordPathOutcome,
  recoverTask,
  requeueTask,
  resolveTaskId,
  retryTask,
} = require('./db.js');
const {
  PI_TASK_KINDS,
  openQueueDb,
  enqueueKind,
  enqueueInput,
  taskToJob,
  enqueueExecutionPolicy,
  parseDependencyIds,
  currentBranch,
  isContractWorktreePath,
  standaloneOwnership,
  branchAlreadyGone,
  LOCAL_LEASE_MINUTES,
  recordModelChoice,
} = require('./source-helpers.js');

/**
 * JobSink over the SQLite task store.
 *
 * The source is not its own sink: executeJob's sink methods (claim/finish/
 * recover/requeue) and the source's administrative methods (requeue/recover by
 * id) would otherwise collide, and they mean different things.
 */
class SqliteJobSink {
  constructor(source) {
    this.source = source;
    // The work-area/label checks and pid files read these off the sink.
    this.worktreeBase = source.worktreeBase;
    this.statePath = source.statePath;
  }

  async claim(job, { model } = {}) {
    // claimNext already committed the claim and the routed model. A direct
    // executeJob call may still resolve 'auto' itself, so keep the audit row
    // truthful about what actually ran — but only for THIS claim.
    if (!model || model === job.model) return;
    this.source.db.prepare(`
      UPDATE tasks SET model = ?
      WHERE id = ? AND status = 'running' AND claimed_by = ? AND claim_token = ?
    `).run(model, job.id, job.claimed_by || this.source.workerId, job.claim_token || '');
    job.model = model;
  }

  /**
   * Persist the completion.
   *
   * The payload uses the same snake_case keys the HTTP worker sends, so
   * completeTask's immutability checks (the pinned input digest) actually run
   * on a local completion too. Returns the completion receipt and the status
   * the store ACTUALLY recorded: a task with attempts left may have been
   * re-pended instead of finished.
   */
  async finish(job, result) {
    const completionId = randomUUID();
    completeTask(this.source.db, job.id, {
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
      completion_id: completionId,
    }, {
      claimedBy: job.claimed_by || this.source.workerId,
      claimToken: job.claim_token || null,
    });
    const stored = getTask(this.source.db, job.id);
    return { completionId, status: stored?.status ?? result.status };
  }

  /**
   * Release a claim.
   *
   * `retryable` (the default) is an interrupted or transient run: re-pend it so
   * the lease/PID recovery path can pick it up again.
   *
   * `retryable: false` is a deterministic refusal (an unlaunchable harness, or
   * a pi-only mode with a claude-harness model). Re-pending it would re-claim
   * and re-refuse the same head-of-queue task on every pass and starve the
   * tasks behind it, so finish it as failed with the reason in its result,
   * fenced to this claim. `requeue` starts it again once the cause is fixed.
   */
  async recover(job, err, { retryable = true } = {}) {
    const reason = err?.message || String(err || 'interrupted');
    if (retryable === false) {
      failTask(this.source.db, job.id, reason, { claimToken: job.claim_token || null });
      return;
    }
    recoverTask(this.source.db, job.id, {
      claimedBy: job.claimed_by || this.source.workerId,
      claimToken: job.claim_token || null,
      reason,
    });
  }

  async requeue(job) {
    // Only used by the sink-level retry protocol; local retries go through
    // SqliteSource.claimRetry(), which re-claims the same task by id.
    requeueTask(this.source.db, job.id, {});
  }

  jobLogPath(id) {
    return this.source.jobLogPath(id);
  }

  worktreePath(id) {
    return this.source.worktreePath(id);
  }

  /** Usage is recorded by completeTask from the completion payload. */
  recordUsage() {}

  /**
   * Record one attempt's outcome for the quota path it ran on. The DB sink
   * persists it (pruning rows older than 7 days); non-DB sinks no-op (see
   * OrchestratorSource below). Recording never fails the job: the runner
   * logs and continues when this throws.
   */
  async recordPathOutcome(job, { path, model, outcome }) {
    recordPathOutcome(this.source.db, { path, model, taskId: job.id, outcome });
  }

  /** Fire webhook callback if the job has one configured. */
  async fireCallback(job, result) {
    const callbackUrl = job.callback_url;
    if (!callbackUrl) return;
    try {
      const payload = JSON.stringify({
        jobId: job.id,
        status: result.status,
        exitCode: result.exit,
        model: job.model,
        worktree: result.worktree,
        branch: result.branch,
        verified: result.verified,
        ts: new Date().toISOString(),
      });
      await fetch(callbackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(10000), // 10s timeout
      });
    } catch (err) {
      // Callback failures are non-fatal
      console.error(`Callback to ${callbackUrl} failed: ${err.message}`);
    }
  }
}

class SqliteSource {
  /**
   * @param {string} dbPath SQLite queue file (shared with the orchestrator)
   * @param {{ issueRunner?: Function, kind?: string|null, workerId?: string }} [options]
   */
  constructor(dbPath, options = {}) {
    this.dbPath = path.resolve(dbPath);
    this.issueRunner = options.issueRunner;
    this.kind = options.kind || null;
    // The worker id is the claim identity recorded on the task. The MCP
    // dispatcher passes its own (`local-<host>-dispatch-<pid>`) so the
    // concurrency cap can count dispatch claims from the queue; recover()
    // accepts both shapes.
    this.workerId = options.workerId || `local-${os.hostname()}-${process.pid}`;
    this.worktreeBase = path.join(path.dirname(this.dbPath), 'worktrees');
    this.logBase = path.join(path.dirname(this.dbPath), 'logs');
    // PID files live beside the per-job logs; the queue file locates them.
    this.statePath = this.dbPath;
    this.db = openQueueDb(this.dbPath);
    // The sink writes claim/finish/recover/requeue to the same database.
    this.sink = new SqliteJobSink(this);
    this.inProcessRetry = true;
    // Admission refusals from the most recent claimNext() call, as
    // `{ id, reason }`. A refusal is not an empty queue: the CLI reports it.
    this.refused = [];
    // claimNext() commits the claim itself (atomically, in SQLite) and filters
    // candidates through admission, so a refused job is normally never
    // claimed. The flag still says "the claim is already committed": if
    // executeJob's gate ever refuses a claimed job (a mutated or tampered
    // job), the claim must be released or the task is stranded 'running'.
    this.claimIsRemote = true;
  }

  async start() { /* nothing to start: the database is opened in the constructor */ }

  async stop() {
    try { this.db.close(); } catch { /* already closed */ }
  }

  // --- Queue operations ---

  async enqueue(options = {}) {
    if (!options.repo) throw new Error('enqueue requires --repo');
    const repo = path.resolve(options.repo);
    if (!fs.existsSync(repo)) throw new Error(`Repo path does not exist: ${repo}`);

    const model = options.model || 'auto';
    const base = options.base || currentBranch(repo);
    // --untrusted takes precedence (explicit opt-out), then --trusted.
    const trusted = !options.untrusted && !!options.trusted;
    const deps = parseDependencyIds(options.dependsOn).map((dep) => resolveTaskId(this.db, dep));
    const config = loadConfigFor();
    // Validate the commit policy before any capture: a malformed
    // --commit-author must be refused without touching gh or the spec file.
    const executionPolicy = enqueueExecutionPolicy(options, enqueueKind(options));
    // Capture before creating the task: a failed gh call or spec read must not
    // leave a half-created job behind, and a bad dependency id must not spend
    // a capture first.
    const { kind, issue, taskInput } = enqueueInput(options, repo, this.issueRunner);

    const task = createTask(this.db, {
      kind,
      source: 'cli',
      repo,
      issue_num: issue,
      base_branch: base,
      prompt: JSON.stringify(taskInput),
      routing_policy: options.tier ? { tier: options.tier } : null,
      execution_policy: executionPolicy,
      model,
      provider: model === 'auto' ? null : attributePath(config, model).pathId,
      executor: options.executor ? path.resolve(options.executor) : null,
      callback_url: options.callbackUrl || null,
      trust_level: trusted ? 'trusted_agent' : 'agent',
      // An untrusted issue needs a human checkpoint. The local CLI is that
      // human (its own worker may claim `source = 'cli'` tasks), but an HTTP
      // orchestrator worker must not pick it up and fail it on the trust gate.
      approval_required: trusted ? 0 : 1,
      depends_on: deps,
      // The CLI owns retry policy (--retry): the store must not re-pend a
      // failed local run on its own, so a single attempt is terminal.
      max_attempts: 1,
    });
    return { id: task.id, status: deps.length ? 'blocked' : 'pending' };
  }

  /**
   * Would the next claim need model routing (`model = 'auto'`)?
   *
   * `run-next`/`drain` refresh stale quota before claiming, but only when a
   * routing decision is actually coming: a pinned model does not read capacity.
   * This is the same predicate claimNextTask's resolver uses.
   *
   * @returns {boolean}
   */
  hasPendingAutoModel() {
    return Boolean(this.db.prepare(
      "SELECT 1 AS ok FROM tasks WHERE status = 'pending' AND model = 'auto' LIMIT 1",
    ).get());
  }

  /**
   * Would claiming this task (by id, with an optional --model override) need
   * model routing? An unknown or ambiguous id is false: the claim reports the
   * real error, the refresh does not guess.
   *
   * @param {string} id
   * @param {string|null} [requestedModel]
   * @returns {boolean}
   */
  taskNeedsRouting(id, requestedModel = null) {
    try {
      const row = getTask(this.db, resolveTaskId(this.db, id));
      if (!row) return false;
      const model = typeof requestedModel === 'string' && requestedModel.trim() ? requestedModel : row.model;
      return model === 'auto';
    } catch {
      return false;
    }
  }

  /**
   * Claim the next runnable task for this worker.
   *
   * Admission runs as the claim's candidate filter, so a job this worker may
   * not run (untrusted without --sandbox, feedback without a boundary, corrupt
   * pinned input) stays pending with no state change at all. Every refusal is
   * recorded in `this.refused` (`{ id, reason }`) so the caller can report why
   * nothing ran instead of claiming the queue is empty.
   */
  async claimNext(options = {}) {
    const kind = options.kind || this.kind || undefined;
    // A feedback worker picks the model on the command line; the override is
    // applied to the candidate BEFORE admission, exactly like the HTTP worker's
    // pre-checks, so a task with no model yet can still be admitted.
    const modelOverride = kind === 'feedback' ? options.model : undefined;
    // The HTTP worker's pre-checks: a feedback claim needs an executor and a
    // boundary before the queue is touched. The model requirement is HTTP-only
    // (there the worker must name the model it will run); locally the task's
    // own model is used, and admission refuses a task that has none.
    if (kind === 'feedback'
      && ((!options.executor && !options.cua)
        || (!options.sandbox && !options.cua && !options.allowUntrusted))) {
      throw new Error('feedback claims require an executor and a sandbox boundary before queue access');
    }

    const refused = [];
    let routingError = null;
    // The model the caller named for this claim, if any. Only a feedback
    // worker's --model overrides the queue, and 'auto' is a routing request,
    // not a choice, so it stays null there.
    const callerModel = typeof modelOverride === 'string' && modelOverride.trim() && modelOverride !== 'auto'
      ? modelOverride
      : null;
    // Resolution results by candidate id: claimNextTask resolves inside its
    // scan, so this is how the claimed task's decision reaches the audit event.
    const resolutions = new Map();
    const health = loadPathHealth(this.db);
    // Read once per claim, like health: the resolver runs per candidate, and a
    // per-candidate queue read would scale with the backlog. A caller that
    // already read them (the CLI) passes its own map.
    const trackRecords = options.trackRecords ?? loadTrackRecords(this.db);
    const resolve = (storedModel, candidate) => {
      try {
        const resolved = resolveAutoModelFor(storedModel, {
          ...options,
          // A task enqueued with --tier routes at that tier even when this
          // drain did not pass one; an explicit --tier still wins.
          tier: options.tier ?? storedTier(candidate),
          pathHealth: health,
          trackRecords,
        });
        resolutions.set(candidate.id, resolved);
        return resolved;
      } catch (error) {
        routingError ??= error;
        throw error; // claimNextTask skips this candidate
      }
    };
    const task = claimNextTask(this.db, this.workerId, {
      kind,
      modelOverride,
      resolveAutoModel: resolve,
      acceptCandidate: (candidate) => {
        const job = taskToJob(candidate);
        if (modelOverride && job.model == null) job.model = modelOverride;
        const verdict = admit(job, options);
        if (!verdict.ok) {
          refused.push({ id: candidate.id, reason: verdict.reason });
          return false;
        }
        return true;
      },
      leaseMinutes: LOCAL_LEASE_MINUTES,
      // This worker is a local CLI: it may run its own unapproved enqueues and
      // owns the retry policy for them.
      localTaskSource: LOCAL_TASK_SOURCES,
    });
    this.refused = refused;
    if (task) {
      recordModelChoice(this.db, task, resolutions.get(task.id) ?? null, {
        requestedModel: callerModel,
        tier: options.tier ?? storedTier(task),
      });
      return taskToJob(task);
    }
    // claimNextTask swallows routing failures to try the next candidate. When
    // nothing else was claimable, report the routing failure instead of an
    // idle queue: silently doing nothing hides a saturated/unmeasured path.
    if (routingError) throw routingError;
    return null;
  }

  /**
   * Claim one specific pending task by id (full id or unique prefix).
   *
   * `agentq run --id` uses this instead of racing other workers for "the next"
   * task. The model is resolved BEFORE the claim, exactly as claimNext does it,
   * so the audit row records the concrete model that will run: `--model`
   * overrides the stored model for this claim (the same modelOverride the
   * orchestrator worker applies) and `auto` is routed through the routing core.
   *
   * Every gate is a refusal (`this.refused`, printed by the CLI, exit 2) and
   * leaves the task pending with no state change: admission, the worker kind,
   * and — inside claimTaskById's transaction — human approval and unsatisfied
   * dependencies. A task that is not pending is an error, not an idle queue:
   * the caller asked for that exact task.
   */
  async claimById(options = {}) {
    if (!options.id) throw new Error('run --id requires --id');
    this.refused = [];
    const id = resolveTaskId(this.db, options.id);
    const task = getTask(this.db, id);
    if (!task) throw new Error(`No job found with id ${options.id}`);
    if (task.status !== 'pending') {
      throw new Error(`Job #${id} is ${task.status}, not pending: only a pending task can be run by id.`);
    }

    // A worker claims one kind of task. Naming a task of another kind must not
    // run it with this worker's executor and gates: a feedback task needs
    // --kind feedback (and its sandbox/CUA boundary), which is a different
    // worker configuration entirely.
    const workerKind = options.kind || this.kind || 'github_issue';
    // `github_issue` and `spec` are the same executor family: both are plain
    // pi/claude tasks with the same admission gate and pinned input. Naming one
    // by id is explicit, so a default worker may run either. Feedback stays a
    // different worker configuration (it needs a sandbox/CUA boundary).
    const sameFamily = PI_TASK_KINDS.includes(task.kind) && PI_TASK_KINDS.includes(workerKind);
    if (task.kind !== workerKind && !sameFamily) {
      this.refused = [{
        id,
        reason: `Task #${id} is kind '${task.kind}', but this worker runs '${workerKind}'. `
          + (task.kind === 'feedback' ? 'Run it with --kind feedback and its boundary.' : 'Run it with a matching --kind.'),
      }];
      return null;
    }

    const job = taskToJob(task);
    // --model wins for this claim; otherwise the stored model decides. 'auto'
    // is resolved now so admission (and the audit row) sees the concrete model.
    const requested = typeof options.model === 'string' && options.model.trim() ? options.model : null;
    const resolved = resolveAutoModelFor(requested ?? job.model, {
      // A named task routes for the tier it was enqueued with unless this run
      // asks for another one; the same tier review_task records later.
      tier: options.tier ?? storedTier(task),
      quotaPath: options.quota,
      roiOutputPath: options.roiOutputPath,
      runnablesPath: options.runnablesPath,
      roiConfigPath: options.roiConfigPath,
      threshold: options.threshold,
      pathHealth: loadPathHealth(this.db),
      trackRecords: loadTrackRecords(this.db),
    });
    // The quota path is re-attributed only when the model actually changes
    // (same rule as requeue). Keeping the stored provider otherwise preserves
    // rate-limit leases and path attribution for a task claimed as queued —
    // an unattributable explicit model must not silently clear them.
    const provider = resolved.model === task.model
      ? (task.provider ?? resolved.provider ?? null)
      : (resolved.provider ?? null);
    job.model = resolved.model;

    const verdict = admit(job, options);
    if (!verdict.ok) {
      this.refused = [{ id, reason: verdict.reason }];
      return null;
    }

    const claimed = claimTaskById(this.db, id, this.workerId, {
      model: resolved.model,
      provider,
      leaseMinutes: LOCAL_LEASE_MINUTES,
      localTaskSource: LOCAL_TASK_SOURCES,
    });
    if (claimed && typeof claimed.refused === 'string') {
      // Approval or dependency gate, decided inside the claim transaction so a
      // concurrent approval/completion cannot be missed. The task is untouched.
      this.refused = [{ id, reason: claimed.refused }];
      return null;
    }
    if (!claimed) {
      // Lost the race between the read and the write (an exhausted attempt
      // budget is a refusal above). Report the state that actually won.
      const after = getTask(this.db, id);
      throw new Error(`Job #${id} could not be claimed (status ${after?.status ?? 'unknown'}).`);
    }
    // Audit how this claim's model was chosen. `requested` is the caller's
    // --model for THIS claim; without one the stored model decided, which is
    // either a pin or (for 'auto') a routed choice.
    //
    // When dispatch spawned this worker it already recorded the decision (with
    // the correct chosenBy and shortlist roles) and signalled that through the
    // AGENTQ_MODEL_CHOICE_RECORDED environment marker. Recording it again here
    // would write a SECOND `model-chosen` event that is mislabelled: the worker
    // was handed --model, so it would read chosenBy: 'caller' with empty roles
    // even when dispatch routed it 'auto'. The marker is internal (set by
    // dispatch in the spawn env, never by dispatch_task's input), so a `run
    // --id` invoked plainly still records exactly as it always has. A retry
    // does NOT carry this marker through code: claimRetry re-resolves the model
    // and is a new decision, so it always records its own event below.
    if (process.env.AGENTQ_MODEL_CHOICE_RECORDED !== '1') {
      recordModelChoice(this.db, claimed, resolved, {
        requestedModel: requested,
        tier: options.tier ?? storedTier(task),
      });
    }
    return taskToJob(claimed);
  }

  /** All tasks in the same shape the CLI/menu/format.js render. */
  status() {
    const tasks = listTasks(this.db, { limit: 10_000 });
    // Insertion order (rowid) breaks created_at ties: several tasks can be
    // created inside the same millisecond, and the CLI/menu must show them in
    // the order they were queued, not in UUID order.
    const seq = new Map(
      this.db.prepare('SELECT id, rowid AS seq FROM tasks').all().map((row) => [row.id, row.seq]),
    );
    const depStmt = this.db.prepare(`
      SELECT t.id AS id, t.status AS status
      FROM task_dependencies td JOIN tasks t ON t.id = td.depends_on_task_id
      WHERE td.task_id = ?
    `);
    const jobs = tasks.map((task) => {
      const job = taskToJob(task);
      const deps = depStmt.all(task.id);
      job.depends_on = deps.map((dep) => dep.id);
      let inputError = null;
      if (job.status === 'pending') {
        try { validateTaskJob(job); } catch (error) { inputError = error.message; }
      }
      const blocked = job.status === 'pending'
        && (inputError || deps.some((dep) => dep.status !== 'succeeded'));
      if (blocked) job.status = 'blocked';
      if (inputError) job.input_error = inputError;
      return job;
    });
    // Oldest first: the queue's own order, and what the CLI printed before.
    return jobs.sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return (seq.get(a.id) ?? 0) - (seq.get(b.id) ?? 0);
    });
  }

  requeue(options = {}) {
    if (!options.id) throw new Error('requeue requires --id');
    const id = resolveTaskId(this.db, options.id);
    const model = options.model || null;
    // Re-attribute an explicit model change so rate-limit leases follow it.
    const provider = model && model !== 'auto' ? attributePath(loadConfigFor(), model).pathId : null;
    requeueTask(this.db, id, { model, provider });
    return { id, status: 'pending' };
  }

  /**
   * Re-pend interrupted LOCAL runs (this host's claims only).
   *
   * The database is shared with the orchestrator, whose workers hold their own
   * lease/heartbeat: expired orchestrator leases are the orchestrator server's
   * job (`orchestrator recover`), never this command's. A local claim holds a
   * full executor-window lease and has no heartbeat process, so liveness comes
   * from the job's PID file: an old local claim whose executor is gone was
   * interrupted. `attempts` is not reset here; only an explicit requeue starts
   * a fresh budget.
   */
  recover(options = {}) {
    const maxAge = options.maxAge ?? 60;
    const cutoff = new Date(Date.now() - maxAge * 60 * 1000).toISOString();
    // Local worker ids are `local-<hostname>-<pid>` or the dispatcher's
    // `local-<hostname>-dispatch-<pid>`: the remainder after the host prefix
    // must be the pid (optionally marked as a dispatch worker), or host "a"
    // would match another host "a-b"'s claim as its own.
    const localPrefix = `local-${os.hostname()}-`;
    const stale = this.db.prepare(`
      SELECT id, claimed_by, claim_token FROM tasks
      WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?
    `).all(cutoff).filter((row) => {
      const claimedBy = row.claimed_by || '';
      return claimedBy.startsWith(localPrefix) && /^(?:dispatch-)?\d+$/.test(claimedBy.slice(localPrefix.length));
    });
    let recovered = 0;
    for (const row of stale) {
      const pid = readPidFile(this.dbPath, row.id);
      if (pid && pidAlive(pid)) continue;
      if (recoverTask(this.db, row.id, {
        claimedBy: row.claimed_by,
        claimToken: row.claim_token,
        reason: 'stale_local_run',
      })) recovered += 1;
    }
    const skipped = this.db.prepare("SELECT count(*) AS count FROM tasks WHERE status = 'running'").get().count;
    return { recovered, skipped };
  }

  /**
   * Remove finished jobs' worktrees/branches. NEVER deletes task rows or usage.
   *
   * Every ownership rule is unchanged: the agentq worktree is self-derived, and
   * executor-reported standalone resources are deleted only inside the
   * pi-issue contract with a matching checkout. What was removed or skipped is
   * recorded as a `pruned` task event so the audit trail survives; row deletion
   * stays with the age-based `pruneCompletedTasks` orchestrator cleanup.
   *
   * Only tasks that actually have worktree/branch information are considered:
   * a plain prompt task (or an orchestrator task that never ran here) has
   * nothing to clean and is left untouched.
   */
  prune(options = {}) {
    const terminal = new Set(['succeeded', 'failed', 'unverified', 'rejected']);
    const removed = [];
    const skipped = [];
    for (const job of this.status()) {
      if (!terminal.has(job.status)) continue;
      const worktree = jobWorktreePath(this.dbPath, job.id);
      const hasResources = !!job.worktree_path || !!job.branch || fs.existsSync(worktree);
      if (!hasResources) continue;
      let anyRemoved = false;
      const jobSkipped = [];

      // The agentq worktree may already be gone (removed by hand, or never
      // created for this job) — that must not skip the separate pi-issue
      // worktree/branch cleanup below. A task without a repo (a plain prompt
      // task) never had a worktree.
      if (job.repo_path && fs.existsSync(worktree)) {
        const rm = spawnSync(
          'git',
          ['-C', job.repo_path, 'worktree', 'remove', ...(options.force ? ['--force'] : []), worktree],
          { encoding: 'utf8', timeout: 30_000 },
        );
        if (rm.status !== 0) {
          jobSkipped.push({ id: job.id, reason: (rm.stderr || rm.stdout || 'git worktree remove failed').trim() });
        } else {
          const branch = `agentq/job-${job.id}`;
          const brDel = spawnSync(
            'git', ['-C', job.repo_path, 'branch', '-D', branch],
            { encoding: 'utf8', timeout: 10_000 },
          );
          if (brDel.status !== 0 && !branchAlreadyGone(brDel)) {
            jobSkipped.push({ id: job.id, branch, reason: (brDel.stderr || brDel.stdout || 'git branch -D failed').trim() });
          } else if (brDel.status === 0) {
            anyRemoved = true;
          }
        }
      }

      if (job.worktree_path && job.worktree_path !== worktree) {
        const piWt = job.worktree_path;
        if (!isContractWorktreePath(piWt, job)) {
          // Outside this job's standalone contract (pi-issue-<issue> under
          // TMPDIR): not provably this job's resource — never delete it.
          jobSkipped.push({ id: job.id, path: piWt, reason: 'worktree label outside the standalone contract; left for manual cleanup' });
          if (job.branch) {
            jobSkipped.push({ id: job.id, branch: job.branch, reason: 'branch of a non-contract worktree; left for manual deletion' });
          }
        } else {
          // Prove ownership BEFORE any deletion so the proof can use the
          // still-present worktree checkout. A contract-named worktree whose
          // checkout is not the contract branch is not provably this job's:
          // delete NEITHER resource.
          const own = standaloneOwnership(job.repo_path, piWt, job.branch, job);
          if (!own.owned) {
            jobSkipped.push({ id: job.id, path: piWt, reason: 'standalone worktree not verified as job-owned; left for manual cleanup' });
            if (job.branch) {
              jobSkipped.push({ id: job.id, branch: job.branch, reason: 'branch not verified as job-owned; left for manual deletion' });
            }
          } else {
            if (fs.existsSync(piWt)) {
              const piRm = spawnSync(
                'git', ['-C', job.repo_path, 'worktree', 'remove', ...(options.force ? ['--force'] : []), piWt],
                { encoding: 'utf8', timeout: 30_000 },
              );
              if (piRm.status !== 0) {
                jobSkipped.push({ id: job.id, path: piWt, reason: (piRm.stderr || piRm.stdout || 'git worktree remove failed').trim() });
              } else {
                anyRemoved = true;
              }
            }
            if (job.branch) {
              const brDel = spawnSync(
                'git', ['-C', job.repo_path, 'branch', '-D', job.branch],
                { encoding: 'utf8', timeout: 10_000 },
              );
              if (brDel.status !== 0 && !branchAlreadyGone(brDel)) {
                jobSkipped.push({ id: job.id, branch: job.branch, reason: (brDel.stderr || brDel.stdout || 'git branch -D failed').trim() });
              } else if (brDel.status === 0) {
                anyRemoved = true;
              }
            }
          }
        }
      }

      if (anyRemoved) removed.push(job.id);
      skipped.push(...jobSkipped);
      // The record (and its usage) stays: prune only reclaims files. The event
      // keeps an auditable trace of what was removed and what was left behind.
      createTaskEvent(this.db, job.id, 'pruned', {
        removed: anyRemoved,
        skipped: jobSkipped,
        force: !!options.force,
      });
    }
    return { status: 'pruned', removed: removed.length, ids: removed, skipped };
  }

  /**
   * Kill a running executor (pid file) and record the cancellation.
   *
   * A terminal task is never overwritten: its pid file is stale by definition,
   * so it is removed rather than killing whatever process reused that pid. A
   * running task is failed only under the claim that was observed, so a
   * re-claimed run is not clobbered. The store has no 'cancelled' status, so a
   * cancelled run is a failed run with an explicit reason.
   */
  cancel(options = {}) {
    if (!options.id) throw new Error('cancel requires --id');
    const id = resolveTaskId(this.db, options.id);
    const task = getTask(this.db, id);
    if (!task) throw new Error(`No job found with id ${options.id}`);

    if (task.status !== 'pending' && task.status !== 'running') {
      removePidFile(this.dbPath, id);
      return { cancelled: false, reason: `task already ${task.status}`, id, status: task.status };
    }

    const kill = cancelJob(this.dbPath, id);
    // Only record the cancellation when nothing can still report a result for
    // the task: the kill succeeded, or it never started.
    if (kill.cancelled || task.status === 'pending') {
      const failed = failTask(this.db, id, 'cancelled by operator', {
        claimToken: task.status === 'running' ? task.claim_token : null,
      });
      if (failed) return { ...kill, id, status: 'failed' };
    }
    return { ...kill, id, status: getTask(this.db, id)?.status ?? task.status };
  }

  /**
   * Claim the retry of the exact completion this worker just failed.
   *
   * The stored completion id fences the retry: if another owner requeued,
   * re-claimed or replaced the task meanwhile, the stored result no longer
   * matches and no retry is claimed (null). The task is re-pended through the
   * database and re-claimed by id, never through in-memory state.
   */
  async claimRetry(job, { completionId, retryCount, options = {} } = {}) {
    if (!completionId) throw new Error(`Cannot retry job #${job.id} without a completion receipt.`);
    // Read the row first: the retry routes at the tier the task was enqueued
    // with unless this run asks for another one. Resolving before any write
    // still keeps a routing failure from re-pending the task with nobody to
    // run it.
    const task = getTask(this.db, job.id);
    if (!task) return null;
    const resolved = resolveAutoModelFor(job.model, {
      ...options,
      tier: options.tier ?? storedTier(task),
      pathHealth: loadPathHealth(this.db),
      trackRecords: loadTrackRecords(this.db),
    });
    // Same rule as claimById/requeue: re-attribute the path only when the
    // model actually changes. Passing `model` unconditionally used to clear a
    // stored provider on every retry (resolved.provider is null for an
    // explicit model with no config), losing rate-limit leases and path
    // attribution the claim had already established.
    const provider = resolved.model === task.model
      ? (task.provider ?? resolved.provider ?? null)
      : (resolved.provider ?? null);
    let stored = null;
    try { stored = task.result ? JSON.parse(task.result) : null; } catch { stored = null; }
    if (!stored || stored.completion_id !== completionId) return null;
    // Atomic: fence + budget + re-pend + re-claim in one transaction, so a
    // refused retry leaves the task untouched instead of re-pending it.
    const claimed = retryTask(this.db, job.id, {
      workerId: this.workerId,
      expectedCompletionId: completionId,
      model: resolved.model,
      provider,
      leaseMinutes: LOCAL_LEASE_MINUTES,
      // Only locally-owned tasks are exempt from the store's attempt cap; an
      // orchestrator-created task keeps its max_attempts budget.
      localTaskSource: LOCAL_TASK_SOURCES,
    });
    if (!claimed) return null; // superseded, budget spent, or another owner
    // The retry is a new claim and a new model decision: record it, even when
    // it resolved to the same model as the failed attempt.
    recordModelChoice(this.db, { ...task, model: claimed.model }, resolved, {
      tier: options.tier ?? storedTier(task),
    });
    // The retry is a NEW claim with a fresh token: the caller must report the
    // completion under this claim, not the one that just failed. The provider
    // travels with it too: a retry can be routed to a different path, and the
    // outcome must be recorded against the path that actually ran.
    return {
      model: claimed.model,
      provider: claimed.provider ?? null,
      claim_token: claimed.claim_token,
      claimed_by: claimed.claimed_by,
    };
  }

  jobLogPath(id) {
    fs.mkdirSync(this.logBase, { recursive: true });
    return path.join(this.logBase, `agentq-job-${id}.log`);
  }

  worktreePath(id) {
    fs.mkdirSync(this.worktreeBase, { recursive: true });
    return path.join(this.worktreeBase, `job-${id}`);
  }
}

module.exports = {
  SqliteJobSink,
  SqliteSource,
};
