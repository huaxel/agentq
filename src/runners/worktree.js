'use strict';

/**
 * Worktree preparation, label/branch safety checks, commit policy, setup
 * command resolution, and verification/snapshot helpers for job runners.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { captureGitSnapshot } = require('./verification-evidence.js');
const { parseCommitAuthor } = require('../queue/db.js');
const { canonicalizePath } = require('../lib/paths.js');

// A managed worktree slot is `job-<task id>`. Task ids are UUIDs today, and
// the numeric ids of the pre-SQLite queue survive on imported rows, so both
// spellings name a slot a sibling job can own. Only those two shapes are
// slots: scratch directories the executor creates match neither and stay
// allowed.
const MANAGED_SLOT_NAME = /^job-(?:\d+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

// The executor's stdout is dominated by the pi session echoing the (untrusted)
// issue body, so it is never parsed for metadata (that is what the
// AGENTQ_RESULT file is for). A worktree reported in that file is still
// untrusted input from the executor's perspective: it is trusted only if it
// stays inside the job's own footprint:
//   - the prepared execution dir (runCwd), or
//   - the job's work area (log root: worktrees/, logs, db — operator-managed
//     scratch space; sibling job worktrees live here too, and branch deletion
//     is separately gated by jobBranchIsJobOwned() at prune time), or
//   - a `pi-*` dir under TMPDIR (pi-task.sh standalone creates
//     $(mktemp -d)/pi-<slug>; the pi- prefix is the documented contract).
// Everything else — user dirs, other repos, other queues' data roots — is
// dropped and the label falls back to runCwd. Resolve existing ancestors too,
// so non-existent descendants compare correctly when TMPDIR contains symlinks.
// A dangling or otherwise unresolved symlink is rejected rather than treated
// as a lexical path inside an allowed area.
function trustedWorktreeLabel(label, runCwd, workArea, jobId) {
  if (typeof label !== 'string' || !path.isAbsolute(label)) return null;
  const canonicalLabel = canonicalizePath(label);
  if (!canonicalLabel) return null;
  const p = path.resolve(canonicalLabel);
  const canonical = target => {
    if (!target) return null;
    const resolved = canonicalizePath(target);
    return resolved ? path.resolve(resolved) : null;
  };
  const under = base => {
    const b = canonical(base);
    return !!b && p.startsWith(b + path.sep);
  };
  if (p === canonicalizePath(runCwd)) return label;
  if (under(workArea)) {
    // Sibling managed worktrees (worktrees/job-<id>, any depth) are the
    // structured, GUESSABLE targets inside the shared work area that prune
    // can act on (registered worktrees of the repo). Reject them entirely
    // unless id is this job's own, for either id spelling. Other work-area
    // paths stay allowed (executor-created scratch, not registered
    // worktrees).
    const rel = path.relative(canonical(workArea), p).split(path.sep);
    if (rel[0] === 'worktrees' && MANAGED_SLOT_NAME.test(rel[1])
      && jobId != null && rel[1] !== `job-${jobId}`) return null;
    return label;
  }
  if (under(canonicalizePath(os.tmpdir())) && path.basename(p).startsWith('pi-')) return label;
  return null;
}

// A branch label is persisted and later passed to `git branch -D`; reject
// anything that is not a sane refname (no leading dash — git option injection
// via argv — no '..'/'@{' components, no whitespace/control characters).
function isSafeBranchName(label) {
  return typeof label === 'string'
    && /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/.test(label)
    && !label.includes('..')
    && !label.includes('@{');
}

// The job's work area: the operator-managed scratch space for job work
// (queue root — worktrees/, logs, usage, db). OrchestratorSource and
// SqliteSource both derive it from worktreeBase. Computed directly so
// validation has no mkdir side effects (unlike sink.worktreePath()).
function sinkWorkArea(sink) {
  if (sink.worktreeBase) return path.dirname(sink.worktreeBase);
  if (sink.statePath) return path.dirname(sink.statePath);
  return null;
}

/**
 * The commit policy for a job, tolerant of every job shape.
 *
 * Local claims project the row through taskToJob (an object), while the
 * orchestrator returns the raw row (a JSON string, or nothing on old rows).
 * Anything unreadable falls back to today's behaviour: the agent commits.
 *
 * @param {Record<string, any>} job
 * @returns {{ commit: 'agent'|'none', author: { name: string, email: string }|null }}
 */
function commitPolicyOf(job) {
  let policy = job?.execution_policy;
  if (typeof policy === 'string') {
    try {
      policy = JSON.parse(policy);
    } catch {
      policy = null;
    }
  }
  if (!policy || typeof policy !== 'object') return { commit: 'agent', author: null };
  const author = policy.author
    && typeof policy.author.name === 'string' && policy.author.name.trim()
    && typeof policy.author.email === 'string' && policy.author.email.trim()
    ? { name: policy.author.name.trim(), email: policy.author.email.trim() }
    : null;
  return { commit: policy.commit === 'none' ? 'none' : 'agent', author };
}

/**
 * Resolve the git identity the agent commits under, in order:
 *
 * 1. The task's own author.
 * 2. The target repo's `agentq.commitAuthor` git config, in `Name <email>`
 *    form, so an owner sets a noreply identity once per repo with plain git
 *    config.
 * 3. Nothing: the repo's normal identity, as today.
 *
 * A key that is SET but malformed is fatal. The owner set it to keep their
 * normal identity off agent commits, so silently falling back to that identity
 * would defeat it. An unset key (git exits 1) means "no override".
 *
 * @param {{ name: string, email: string }|null} taskAuthor
 * @param {string|null|undefined} repoPath
 * @returns {{ name: string, email: string }|null}
 */
function resolveCommitAuthor(taskAuthor, repoPath) {
  if (taskAuthor) return taskAuthor;
  if (typeof repoPath !== 'string' || !repoPath) return null;
  let raw;
  try {
    raw = execFileSync('git', ['-C', repoPath, 'config', '--get', 'agentq.commitAuthor'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
    }).trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return parseCommitAuthor(raw);
  } catch {
    throw new Error(`Invalid agentq.commitAuthor in ${repoPath}: expected \`Name <email>\`; refusing to run under the repo's default identity.`);
  }
}

function isGitRepo(repo) {
  try {
    execFileSync('git', ['-C', repo, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The one-off command that prepares a fresh job worktree, in order:
 *
 * 1. `agentq run --setup "CMD"`;
 * 2. the target repo's `agentq.setup` git config, so an owner sets `npm ci`
 *    once per repo with plain git config.
 *
 * Nothing is ever read from a file inside the repo: a repo's content must
 * not be able to make agentq run a command, and only the machine owner can
 * set local git config. An unset key (git exits 1) means "no setup".
 *
 * @param {Record<string, any>} [options] CLI-style options (`setup`)
 * @param {string|null|undefined} repoPath
 * @returns {string|null} the setup command, or null when none is configured
 */
function resolveSetupCommand(options = {}, repoPath) {
  if (typeof options.setup === 'string' && options.setup.trim() !== '') return options.setup;
  if (typeof repoPath !== 'string' || !repoPath) return null;
  let raw;
  try {
    raw = execFileSync('git', ['-C', repoPath, 'config', '--get', 'agentq.setup'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
    }).trim();
  } catch {
    return null;
  }
  return raw || null;
}

/**
 * Where a worktree records that its setup succeeded: inside the worktree's own
 * git dir, so the marker never shows up as a change in the tree (the same place
 * the pi session transcript lives).
 *
 * @param {string} worktree
 * @returns {string}
 */
function setupMarkerPath(worktree) {
  const gitDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
  }).trim();
  return path.join(gitDir, 'agentq-setup.done');
}


function runVerify(command, cwd) {
  const result = spawnSync(command, [], {
    cwd,
    encoding: 'utf8',
    shell: true,
    timeout: 30 * 60 * 1000,
  });
  const output = `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`;
  return { passed: result.status === 0, exitCode: result.status ?? 1, output };
}

// The identity captures are bounded by wall clock, so a loaded machine can miss
// the default budget on work that would otherwise be identical. That reads as
// "identity unavailable", which silently downgrades a passed verification to
// `unverified` — the failure mode looks like a model problem, not a busy host.
// Retry once with a wider budget: the digest comparison is untouched, so a
// retry can turn an unknown into an answer, never a mismatch into a pass.
//
// Accepted cost: on a stalled host the `before` capture can now sample up to 17s
// after the executor exits instead of 2s, so a process orphaned by a clean exit
// has a wider window in which to write before the baseline is taken. That window
// only opens when the first capture already timed out, which needs a host slow
// enough that a surviving writer is the smaller problem.
const SNAPSHOT_RETRY_MAX_MS = 15_000;

function snapshotIdentity(worktree, capture = captureGitSnapshot) {
  const first = capture(worktree);
  if (first.available || first.reason !== 'snapshot-timeout') return first;
  return capture(worktree, { maxMs: SNAPSHOT_RETRY_MAX_MS });
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

// The sink owns paths so each source can point at its own local worktree/log
// directory while reusing this runner.
function prepareJobWorktree(sink, job) {
  if (!isGitRepo(job.repo_path)) return job.repo_path;
  const branch = `agentq/job-${job.id}`;
  const worktree = sink.worktreePath(job.id);
  if (fs.existsSync(worktree)) return worktree;
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  const result = spawnSync('git', ['-C', job.repo_path, 'worktree', 'add', '-B', branch, worktree, job.base_branch], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || 'unknown git worktree error').trim();
    throw new Error(`Failed to create isolated worktree for job #${job.id}: ${detail}`);
  }
  return worktree;
  // Note: worktree/branch are not persisted here; the completion result records
  // them (the managed checkout, or the executor's result file for a standalone
  // checkout).
}


module.exports = {
  MANAGED_SLOT_NAME,
  trustedWorktreeLabel,
  isSafeBranchName,
  sinkWorkArea,
  commitPolicyOf,
  resolveCommitAuthor,
  isGitRepo,
  resolveSetupCommand,
  setupMarkerPath,
  runVerify,
  SNAPSHOT_RETRY_MAX_MS,
  snapshotIdentity,
  sleep,
  prepareJobWorktree,
};
