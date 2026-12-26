'use strict';

/**
 * Shared helpers for queue sources — DB path validation, task/job mapping,
 * enqueue input/policy normalization, standalone worktree ownership, and
 * model-choice event recording.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  fetchTaskInput, readSpecFile, taskInputFromTask, taskSlug,
} = require('../core/task-input.js');
const { normalizeTier } = require('../core/auto-model.js');
const { EXECUTOR_TIMEOUT_MS } = require('./job-state.js');
const { canonicalizePath } = require('../lib/paths.js');
const { modelChosenEvent, optionRoles } = require('../lib/model-choice.js');
const {
  createTaskEvent,
  defaultCommitMode,
  executionPolicyOf,
  initSchema,
  normalizeExecutionPolicy,
  openDb,
  parseCommitAuthor,
} = require('./db.js');

/** Task kinds a plain pi/claude worker can run when named by id. */
const PI_TASK_KINDS = Object.freeze(['github_issue', 'spec']);

// --- Queue database ---

const LEGACY_LOG_ERROR = 'agentq now stores its queue in SQLite; import this log once with: agentq import-log --log <path>';

/**
 * Refuse a path that names a legacy JSONL event log.
 *
 * A `.log` name is conclusive on its own (even before the file exists), and so
 * is a file whose first byte is '{': a SQLite database starts with
 * "SQLite format 3\0", so a JSONL log renamed to .sqlite is still a log.
 * Opening one as SQLite would either corrupt it or produce a confusing
 * "file is not a database" error, so fail with the migration instruction.
 */
function assertQueueDbPath(dbPath) {
  if (/\.log$/i.test(dbPath)) throw new Error(LEGACY_LOG_ERROR);
  let fd;
  try {
    fd = fs.openSync(dbPath, 'r');
  } catch {
    return; // missing file: openDb creates it
  }
  try {
    const head = Buffer.alloc(16);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    if (read > 0 && head.subarray(0, read).toString('utf8').trimStart().startsWith('{')) {
      throw new Error(LEGACY_LOG_ERROR);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Open (and initialise) the queue database at `dbPath`. */
function openQueueDb(dbPath) {
  assertQueueDbPath(dbPath);
  const db = openDb(dbPath);
  initSchema(db);
  return db;
}

/**
 * How a task's pinned input is named in the CLI: `issue 42` or
 * `spec: Title (/abs/file.md)`.
 *
 * @param {Record<string, any>|null} taskInput
 * @returns {string|null}
 */
function taskSubject(taskInput) {
  if (!taskInput) return null;
  if (taskInput.source === 'github') return `issue ${taskInput.ref}`;
  return `spec: ${taskInput.title} (${taskInput.source === 'file' ? taskInput.ref : 'inline'})`;
}

/**
 * The task kind an enqueue request asks for, decided from the flags alone (no
 * capture), so the commit policy can be validated before gh or a file is read.
 *
 * @param {Record<string, any>} options
 * @returns {'spec'|'github_issue'}
 */
function enqueueKind(options) {
  return typeof options.spec === 'string' && options.spec.trim() !== '' ? 'spec' : 'github_issue';
}

/**
 * Resolve what an enqueue request is for.
 *
 * Exactly one of `--issue` or `--spec` is required. A spec is read now, at
 * enqueue time, so later edits cannot change what runs; a failed read creates
 * nothing.
 *
 * @param {Record<string, any>} options
 * @param {string} repo resolved repository path
 * @param {Function} [issueRunner] injected `gh` runner (tests)
 * @returns {{ kind: string, issue: number|null, taskInput: Record<string, any> }}
 */
function enqueueInput(options, repo, issueRunner) {
  const hasSpec = enqueueKind(options) === 'spec';
  const hasIssue = options.issue !== undefined && options.issue !== null && options.issue !== '';
  if (hasSpec === hasIssue) {
    throw new Error(hasSpec
      ? 'enqueue accepts exactly one of --issue or --spec, not both'
      : 'enqueue requires --issue N or --spec FILE');
  }
  if (hasSpec) return { kind: 'spec', issue: null, taskInput: readSpecFile(options.spec) };
  const issue = Number(options.issue);
  if (!/^[0-9]+$/.test(String(options.issue)) || !Number.isSafeInteger(issue) || issue <= 0) {
    throw new Error(`Invalid --issue: ${options.issue}`);
  }
  return { kind: 'github_issue', issue, taskInput: fetchTaskInput(repo, issue, { run: issueRunner }) };
}

/**
 * Present a task row in the shape the executor, CLI and menu already use.
 *
 * Completion data (exit code, worktree, branch, usage, verification) lives in
 * the task's `result` JSON; everything else is a column.
 */
function taskToJob(task) {
  let result = null;
  try { result = task.result ? JSON.parse(task.result) : null; } catch { result = null; }
  const completion = result && typeof result === 'object' ? result : {};
  const taskInput = taskInputFromTask(task);
  return {
    id: task.id,
    kind: task.kind || 'github_issue',
    source: task.source || null,
    repo_path: task.repo || null,
    issue_number: task.issue_num ?? null,
    task_input: taskInput,
    subject: taskSubject(taskInput),
    prompt: typeof task.prompt === 'string' ? task.prompt : null,
    model: task.model || null,
    provider: task.provider || null,
    base_branch: task.base_branch || 'main',
    executor: task.executor || null,
    callback_url: task.callback_url || null,
    trusted: task.trust_level === 'trusted_agent' ? 1 : 0,
    trust_level: task.trust_level || 'agent',
    status: task.status,
    created_at: task.created_at || null,
    started_at: task.started_at || null,
    finished_at: task.finished_at || null,
    exit_code: completion.exit ?? null,
    worktree_path: completion.worktree ?? null,
    branch: completion.branch ?? null,
    session_path: completion.session ?? null,
    usage_json: completion.usage ? JSON.stringify(completion.usage) : null,
    log_path: completion.log ?? null,
    verified: completion.verified ?? null,
    verification: completion.verification ?? null,
    unexpected_commits: completion.unexpected_commits ?? completion.unexpectedCommits ?? null,
    attempts: task.attempts,
    max_attempts: task.max_attempts,
    claimed_by: task.claimed_by ?? null,
    claim_token: task.claim_token ?? null,
    execution_policy: executionPolicyOf(task),
  };
}

/**
 * Resolve the execution (commit) policy for an enqueue request.
 *
 * `--commit` and `--no-commit` are mutually exclusive; the default is `none`
 * for spec tasks and `agent` for everything else. `--commit-author` parses
 * strictly to `{ name, email }`.
 *
 * @param {Record<string, any>} options CLI-style options (`commit`, `noCommit`, `commitAuthor`)
 * @param {string} kind the resolved task kind
 * @returns {{ commit: 'agent'|'none', author: { name: string, email: string }|null }}
 */
function enqueueExecutionPolicy(options = {}, kind) {
  if (options.commit && options.noCommit) {
    throw new Error('enqueue accepts only one of --commit or --no-commit, not both');
  }
  let commit;
  if (options.commit) commit = 'agent';
  else if (options.noCommit) commit = 'none';
  else commit = defaultCommitMode(kind);
  const author = options.commitAuthor === undefined || options.commitAuthor === null
    ? null
    : parseCommitAuthor(options.commitAuthor);
  return normalizeExecutionPolicy({ commit, author }, kind);
}

/** Split `--depends-on` into task-id tokens (full ids or unique prefixes). */
function parseDependencyIds(value) {
  if (!value) return [];
  const ids = String(value).split(',').map((entry) => entry.trim()).filter(Boolean);
  if (!ids.length) throw new Error(`Invalid --depends-on id: ${value}`);
  return [...new Set(ids)];
}

function currentBranch(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
  } catch {
    return 'master';
  }
}

// --- Local (in-process) SQLite queue source ---

// Only delete a persisted branch if we can prove it belongs to this job.
// The branch name comes from the executor's result file, which the executor
// writes, not agentq — so it is not proof of ownership, and a wrong value must
// never reach prune's `git branch -D` (e.g. `branch: main`). Proof is the
// worktree checkout (the job's worktree still has the branch checked out);
// once the worktree is gone, only job-namespace names (pi/*) are deletable.
// Failing to clean up a stray branch is acceptable; deleting a user branch is
// not, so every unprovable case falls through to a skip.
/**
 * Ownership proof for the STANDALONE (executor-created) resources reported by
 * executor labels. pi-task.sh and pi-workflow.sh allocate
 * `$(mktemp -d)/pi-issue-<issue>` with branch `pi/issue-<issue>` — the random
 * mkdtemp parent is unknowable in advance, so the contract is bound by TMPDIR
 * scope + exact basename. A forged label pair can only ever name these
 * contract resources, so cleanup cannot hit arbitrary worktrees/branches.
 * Ownership requires the resources to MATCH: while the worktree exists, its
 * checkout must be the contract branch (a contract-named worktree checked out
 * on anything else is not provably this job's — delete nothing).
 */
function standaloneContract(job) {
  const input = job?.task_input ?? null;
  if (input) {
    // The same slug the executor derives from the pinned input: a GitHub task
    // keeps `pi-issue-<n>` / `pi/issue-<n>`, a spec gets `pi-task-<slug>` /
    // `pi/task-<slug>`.
    const slug = taskSlug(input);
    return { branch: `pi/${slug}`, worktreeBasename: `pi-${slug}` };
  }
  if (job?.issue_number != null) {
    return { branch: `pi/issue-${job.issue_number}`, worktreeBasename: `pi-issue-${job.issue_number}` };
  }
  return null;
}

function isContractWorktreePath(worktreePath, job) {
  const contract = standaloneContract(job);
  if (!contract) return false;
  const resolved = canonicalizePath(worktreePath);
  const tmp = canonicalizePath(os.tmpdir());
  if (!resolved || !tmp || !resolved.startsWith(tmp + path.sep)) return false;
  return path.basename(resolved) === contract.worktreeBasename;
}

function standaloneOwnership(repoPath, worktreePath, branchLabel, job) {
  const contract = standaloneContract(job);
  if (!contract) return { owned: false };
  const contractBranch = contract.branch;
  if (branchLabel != null && branchLabel !== contractBranch) return { owned: false };
  const resolved = canonicalizePath(worktreePath);
  if (!resolved) return { owned: false };
  if (!fs.existsSync(worktreePath)) return { owned: true };
  let expectedPath;
  try { expectedPath = fs.realpathSync(worktreePath); } catch { return { owned: false }; }
  try {
    const out = execFileSync('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 10_000 });
    for (const block of out.split('\n\n')) {
      const wt = block.match(/^worktree (.+)$/m);
      if (!wt) continue;
      let registeredPath;
      try { registeredPath = fs.realpathSync(wt[1]); } catch { continue; }
      if (registeredPath !== expectedPath) continue;
      const br = block.match(/^branch refs\/heads\/(.+)$/m);
      // The checkout is the live proof the worktree belongs to this job.
      return { owned: !!br && br[1] === contractBranch };
    }
    return { owned: false }; // not a registered worktree of this repo
  } catch {
    return { owned: false };
  }
}

/** True when git reports that the branch simply does not exist (already gone). */
function branchAlreadyGone(result) {
  return /not found|no branch named|unknown revision/i
    .test(`${result.stderr || ''}${result.stdout || ''}`);
}

// Local workers hold the claim for the whole executor window: there is no
// heartbeat process, so a short lease would let `recover` re-pend (and a
// second worker duplicate) a job that is legitimately still running.
const LOCAL_LEASE_MINUTES = Math.ceil(EXECUTOR_TIMEOUT_MS / 60_000) + 30;

// `LOCAL_TASK_SOURCES` (from the task store) names the `tasks.source` values
// this machine owns: the CLI's own enqueues and jobs imported from a legacy
// local log. A local worker may claim their unapproved tasks (enqueueing here
// is the human act) and owns their retry policy; HTTP claimers are unaffected.

/**
 * Local claim identities are `local-<host>-<pid>` (a plain local worker) or
 * `local-<host>-dispatch-<pid>` (a worker the MCP dispatcher started).
 *
 * The shapes are validated because the dispatch concurrency cap counts the
 * second one: a free-form `--worker-id` must not be able to impersonate a
 * dispatch worker (or another host's worker) and take slots that are not its
 * own.
 *
 * @param {string} workerId
 * @param {string} [hostname]
 * @returns {string|null} the problem, or null when the id is valid
 */
function localWorkerIdError(workerId, hostname = os.hostname()) {
  const host = hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^local-${host}-(?:dispatch-)?\\d+$`).test(workerId)) return null;
  return `Invalid --worker-id for the local queue: ${workerId} `
    + `(expected local-${hostname}-<pid> or local-${hostname}-dispatch-<pid>)`;
}

/**
 * The tier a claim resolved at, for the `model-chosen` event.
 *
 * A routed claim carries the normalized tier it used. An explicit model is
 * resolved at no tier at all, so the record keeps the tier the claim asked for
 * (the task's stored tier, else the CLI's). An unknown tier is left out rather
 * than failing a claim that is already committed.
 *
 * @param {Record<string, any>|null} resolved
 * @param {string|null|undefined} tier
 * @returns {string|null}
 */
function claimTier(resolved, tier) {
  if (resolved && typeof resolved.tier === 'string' && resolved.tier) return resolved.tier;
  try {
    return normalizeTier(tier);
  } catch {
    return null;
  }
}

/**
 * The `model-chosen` payload for one claim, or null when the task has no model
 * to record.
 *
 * `resolved` is the routing result the claim used, when it had one: only an
 * 'auto' model (or a feedback `--model` override) goes through
 * `resolveAutoModel`, so an unrouted claim resolved nothing and is either the
 * task's stored concrete model ('pinned') or the caller's `--model`
 * ('caller').
 *
 * Roles come from the routing decision that produced the model — the claim
 * path never runs a second routing pass to fill them — and `dataSharing` is
 * that same decision's own flag. A claim that did not route has no decision to
 * read, and the CLI claim path does not build a catalog (that would read the
 * ROI/AA data an explicit model never touches), so it records `false`, the
 * documented default for an unknown entry.
 *
 * @param {{ task: Record<string, any>, resolved?: Record<string, any>|null, requestedModel?: string|null, tier?: string|null }} input
 * @returns {Record<string, any>|null}
 */
function claimModelChoice({ task, resolved = null, requestedModel = null, tier = null }) {
  const model = resolved ? resolved.model : task?.model;
  if (typeof model !== 'string' || model === '') return null;
  const routed = resolved !== null && resolved.explicit === false;
  return modelChosenEvent({
    model,
    chosenBy: routed ? 'auto' : requestedModel === null ? 'pinned' : 'caller',
    roles: optionRoles(routed ? resolved.decision : null, model),
    tier: claimTier(resolved, tier),
    dataSharing: routed && resolved.default ? resolved.default.dataSharing === true : false,
  });
}

/**
 * Record one claim's model decision as a `model-chosen` task event.
 *
 * One event per claim: a retry that re-resolves is a new decision and writes
 * its own.
 *
 * @param {Record<string, any>} db
 * @param {{ id: string }} task
 * @param {Record<string, any>|null} resolved
 * @param {{ requestedModel?: string|null, tier?: string|null }} [options]
 * @returns {Record<string, any>|null} the payload written, if any
 */
function recordModelChoice(db, task, resolved, options = {}) {
  const payload = claimModelChoice({ task, resolved, ...options });
  if (payload) createTaskEvent(db, task.id, 'model-chosen', payload);
  return payload;
}

function normalizeTask(task) {
  const taskInput = taskInputFromTask(task);
  return {
    id: task.id,
    kind: task.kind || 'github_issue',
    repo_path: task.repo || null,
    issue_number: task.issue_num || null,
    task_input: taskInput,
    subject: taskSubject(taskInput),
    prompt: typeof task.prompt === 'string' ? task.prompt : null,
    model: task.model || null,
    provider: task.provider || null,
    routing_policy: task.routing_policy || null,
    execution_policy: executionPolicyOf(task),
    base_branch: task.base_branch || 'main',
    executor: task.executor || null,
    trusted: task.trust_level === 'trusted_agent' ? 1 : 0,
    // The proof issued with THIS claim. It travels with the job so a report is
    // always made under the claim that ran — never under whatever claim the
    // task id holds when the report is finally sent.
    claim_token: task.claim_token ?? null,
    claimed_by: task.claimed_by ?? null,
  };
}

module.exports = {
  PI_TASK_KINDS,
  LEGACY_LOG_ERROR,
  assertQueueDbPath,
  openQueueDb,
  taskSubject,
  enqueueKind,
  enqueueInput,
  taskToJob,
  enqueueExecutionPolicy,
  parseDependencyIds,
  currentBranch,
  standaloneContract,
  isContractWorktreePath,
  standaloneOwnership,
  branchAlreadyGone,
  LOCAL_LEASE_MINUTES,
  localWorkerIdError,
  claimTier,
  claimModelChoice,
  recordModelChoice,
  normalizeTask,
};
