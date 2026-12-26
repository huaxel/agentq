'use strict';

/**
 * Task execution-policy and source-ownership constants and helpers.
 * Pure module (no SQLite, no I/O) shared across queue modules and callers.
 */

/** Commit modes for a task's execution policy. */
const COMMIT_MODES = Object.freeze(['agent', 'none']);

/**
 * The default commit mode for a task kind: spec tasks stay uncommitted for
 * review, issue tasks keep today's agent-commits behaviour.
 *
 * @param {string|null|undefined} kind
 * @returns {'agent'|'none'}
 */
function defaultCommitMode(kind) {
  return kind === 'spec' ? 'none' : 'agent';
}

/**
 * Parse a `Name <email>` author value strictly.
 *
 * @param {string} value
 * @returns {{ name: string, email: string }}
 */
function parseCommitAuthor(value) {
  const text = String(value ?? '').trim();
  const match = /^(.*\S)\s+<([^<>\s@]+@[^<>\s@]+)>$/.exec(text);
  if (!match) throw new Error('Invalid --commit-author: expected `Name <email>`.');
  return { name: match[1].trim(), email: match[2] };
}

/**
 * Normalize an execution policy to its stored shape.
 *
 * @param {Record<string, any>|null|undefined} policy
 * @param {string|null|undefined} kind task kind, for the commit default
 * @returns {{ commit: 'agent'|'none', author: { name: string, email: string }|null }}
 */
function normalizeExecutionPolicy(policy, kind = null) {
  const input = policy && typeof policy === 'object' ? policy : {};
  const commit = input.commit === undefined || input.commit === null
    ? defaultCommitMode(kind)
    : input.commit;
  if (!COMMIT_MODES.includes(commit)) {
    throw new Error(`Invalid commit mode: ${String(commit)} (expected one of ${COMMIT_MODES.join(', ')}).`);
  }
  let author = null;
  if (input.author !== undefined && input.author !== null) {
    const { name, email } = input.author;
    if (typeof name !== 'string' || !name.trim()
      || typeof email !== 'string' || !/^[^<>\s]+@[^<>\s]+$/.test(email.trim())) {
      throw new Error('Invalid execution policy author: expected { name, email }.');
    }
    author = { name: name.trim(), email: email.trim() };
  }
  return { commit, author };
}

/**
 * Read a task row's stored execution policy, or null when none was stored.
 * An unreadable value is never fatal: the caller falls back to the default.
 *
 * @param {Record<string, any>} row
 * @returns {{ commit: 'agent'|'none', author: { name: string, email: string }|null }|null}
 */
function executionPolicyOf(row) {
  if (!row || row.execution_policy == null) return null;
  try {
    const parsed = typeof row.execution_policy === 'string'
      ? JSON.parse(row.execution_policy)
      : row.execution_policy;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!COMMIT_MODES.includes(parsed.commit)) return null;
    return normalizeExecutionPolicy(parsed, null);
  } catch {
    return null;
  }
}

/**
 * Task sources only agentq itself writes.
 *
 * They are security-relevant: a locally-owned source lets a local worker claim
 * an unapproved task and exempts it from the store's attempt cap. A client must
 * never be able to mint one, so the HTTP create route rejects them and the MCP
 * server always forces its own.
 */
const RESERVED_TASK_SOURCES = Object.freeze(['cli', 'mcp', 'agentq']);

/**
 * Sources this machine owns: the CLI's own enqueues and jobs imported from a
 * legacy local log. A local worker may claim their unapproved tasks (enqueueing
 * here is the human act) and owns their retry/attempt policy. Not the same list
 * as RESERVED_TASK_SOURCES: 'mcp' is reserved (no HTTP client can mint it) but
 * is NOT locally owned, so its approval and attempt budget still apply.
 */
const LOCAL_TASK_SOURCES = Object.freeze(['cli', 'agentq']);

/**
 * Normalise a `localTaskSource` option to an array of source names.
 *
 * @param {string|string[]|null|undefined} value
 * @returns {string[]}
 */
function localSourcesOf(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((entry) => typeof entry === 'string' && entry.length > 0);
}

/**
 * Worker-id marker for runs started by the MCP dispatcher.
 *
 * The dispatcher names its workers `local-<host>-dispatch-<pid>`, so a
 * dispatch claim is recognisable from the queue alone: the concurrency cap
 * counts these rows, which keeps it correct across a server restart. Kept in
 * sync with `dispatchWorkerId()` in src/interfaces/mcp/dispatch.js (that
 * module must not require this one, because this file loads node:sqlite).
 */
const DISPATCH_WORKER_MARKER = '-dispatch-';

module.exports = {
  COMMIT_MODES,
  defaultCommitMode,
  parseCommitAuthor,
  normalizeExecutionPolicy,
  executionPolicyOf,
  RESERVED_TASK_SOURCES,
  LOCAL_TASK_SOURCES,
  localSourcesOf,
  DISPATCH_WORKER_MARKER,
};
