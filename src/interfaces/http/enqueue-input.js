'use strict';

/**
 * The `POST /api/tasks` input contract: one validated task object per request.
 *
 * The store inserts whatever an enqueue producer hands `createTask`, so a
 * malformed field lands in the database and is only discovered by a worker
 * later, possibly on another machine. This module is the HTTP producer's gate:
 * every accepted field is named, typed and bounded here, and the caller gets a
 * NEW object holding only the normalised values. Nothing is captured from
 * GitHub and nothing is inserted until this returns.
 *
 * This gate is shape only. What `createTask` checks inside its own transaction
 * — a `depends_on` id that does not exist, a dependency cycle — is still
 * checked there, after any capture the route performed, so a request refused
 * for one of those reasons may already have spent a capture. It inserts
 * nothing either way.
 *
 * Trust boundary: this API is operator-only (a bearer `AUTH_TOKEN`, or a
 * loopback bind without one — see docs/agentq.md). A request that passes is
 * therefore a well-formed operator request, not "untrusted content sanitised".
 * The queue's own gates still apply afterwards: a reserved `source` can never
 * be minted here, `trust_level: 'untrusted'` forces `approval_required`, and a
 * worker's execution-time trust gate is untouched. Validation never widens
 * what a task may do; it only refuses requests the queue cannot represent.
 */

const fs = require('node:fs');
const path = require('node:path');
const { RESERVED_TASK_SOURCES, normalizeExecutionPolicy } = require('../../queue/db.js');
const { canonicalQuotaPath } = require('@juanbenjumea/roi-tracker/lib/subscriptions.js');
const { pinTaskInput } = require('../../core/task-input.js');
const { TIER_FLOORS } = require('../../core/routing.js');

const TRUST_LEVELS = Object.freeze(['agent', 'trusted_agent', 'untrusted']);
const CREATABLE_STATUS = 'pending';
const TIERS = Object.freeze(Object.keys(TIER_FLOORS));

/**
 * Fields a creation body may carry. This is exactly the set `createTask`
 * reads; anything else is either a typo or an attempt to write a column the
 * orchestrator owns.
 */
const ACCEPTED_FIELDS = Object.freeze([
  'kind',
  'status',
  'priority',
  'source',
  'repo',
  'issue_num',
  'base_branch',
  'prompt',
  'depends_on',
  'model',
  'provider',
  'executor',
  'routing_policy',
  'callback_url',
  'execution_policy',
  'trust_level',
  'approval_required',
  'max_attempts',
]);

/**
 * Columns the orchestrator sets itself, at creation or through a lifecycle
 * endpoint. A body naming one is refused rather than silently dropped: the
 * old behaviour answered 201 while discarding the value, and `approved_by` in
 * particular reads like an approval that never happened.
 */
const SERVER_MANAGED_FIELDS = Object.freeze([
  'id',
  'approved_by',
  'approved_at',
  'claimed_by',
  'claim_token',
  'attempts',
  'lease_expires_at',
  'last_heartbeat_at',
  'result',
  'created_at',
  'started_at',
  'finished_at',
  'task_input',
]);

// Bounds. Paths are generous because a checkout path can be long; the rest
// mirror the MCP enqueue contract so both producers accept the same values.
const MAX_PATH_CHARS = 4096;
const MAX_BRANCH_CHARS = 255;
const MAX_NAME_CHARS = 128;
const MAX_SOURCE_CHARS = 64;
const MAX_URL_CHARS = 2048;
const MIN_MAX_ATTEMPTS = 1;
const MAX_MAX_ATTEMPTS = 100;
const MAX_DEPENDS_ON = 20;
const MAX_DEPENDS_ON_ID_CHARS = 128;

/** @param {string} message @returns {Error} */
function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

/** @param {string} field @param {string} detail @returns {Error} */
function fail(field, detail) {
  return invalid(`Invalid '${field}': ${detail}`);
}

/** @param {Record<string, any>} source @param {string} field @returns {boolean} */
function supplied(source, field) {
  return source[field] !== undefined && source[field] !== null;
}

/**
 * Reject a body that names a field this route does not store.
 * @param {Record<string, any>} body
 */
function assertKnownFields(body) {
  for (const field of Object.keys(body)) {
    if (ACCEPTED_FIELDS.includes(field)) continue;
    if (SERVER_MANAGED_FIELDS.includes(field)) {
      throw invalid(`Field '${field}' is set by the orchestrator and cannot be supplied when creating a task.`);
    }
    throw invalid(`Unknown field '${field}'. Accepted fields: ${ACCEPTED_FIELDS.join(', ')}.`);
  }
}

/**
 * One required-shape string: no NUL, valid UTF-8, and at most `max` characters.
 * `max` of null means the request body limit is the only bound.
 * @param {string} field
 * @param {unknown} value
 * @param {number|null} max
 * @returns {string}
 */
function boundedString(field, value, max) {
  if (typeof value !== 'string') throw fail(field, 'expected a string');
  if (value.includes('\0')) throw fail(field, 'must not contain a NUL byte');
  if (Buffer.from(value).toString('utf8') !== value) throw fail(field, 'must be valid UTF-8');
  if (max !== null && value.length > max) throw fail(field, `must be at most ${max} characters`);
  return value;
}

/**
 * @param {Record<string, any>} body
 * @param {string} field
 * @param {number|null} max
 * @returns {string}
 */
function text(body, field, max) {
  return boundedString(field, body[field], max);
}

/**
 * A non-empty single-token string (kind, source, model, branch, trust level).
 * @param {Record<string, any>} body
 * @param {string} field
 * @param {number} max
 * @returns {string}
 */
function token(body, field, max) {
  const value = text(body, field, max).trim();
  if (!value) throw fail(field, 'must be a non-empty string');
  return value;
}

// The characters `git check-ref-format` forbids in a refname besides `..` and
// `@{`: git's revision syntax and a backslash. Space and control characters are
// checked by code point instead, so a name is refused rather than interpreted.
const INVALID_REF_CHARS = '~^:?*[\\';

/** @param {string} name @returns {boolean} */
function hasInvalidRefChars(name) {
  for (const char of name) {
    const code = char.codePointAt(0);
    if (code <= 0x20 || code === 0x7f) return true;
    if (INVALID_REF_CHARS.includes(char)) return true;
  }
  return false;
}

/**
 * A branch name a worker checks out as a literal ref.
 *
 * `base_branch` reaches `git worktree add` as one argv element
 * (src/runners/execute.js), so this is not the runner's restricted *label*
 * rule: every name git itself accepts is accepted, including non-ASCII and a
 * trailing `_`. It refuses what git refuses — an empty or `/`-separated
 * component, a component starting with `.` or ending with `.`/`.lock`, `..`,
 * `@{`, control characters, space, `~^:?*[\` — plus the three values git would
 * read as something other than the branch the operator named: a leading `-`
 * (git option injection via argv), the `@` reflog shorthand for `HEAD`, and
 * `HEAD` itself. The rules are git's own; test/orchestrator-http.test.js pins
 * them to `git check-ref-format refs/heads/<name>`.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isBranchName(name) {
  return typeof name === 'string'
    && name !== ''
    && !name.startsWith('-')
    && name !== '@'
    && name !== 'HEAD'
    && !name.includes('..')
    && !name.includes('@{')
    && !hasInvalidRefChars(name)
    && name.split('/').every((component) => component !== ''
      && !component.startsWith('.')
      && !component.endsWith('.')
      && !component.endsWith('.lock'));
}

/**
 * A path the worker will act on. The value is resolved to an absolute path so
 * a stored path cannot depend on the server's working directory later. It is
 * not required to exist: for an orchestrator server the repository lives on
 * the worker's machine, and only a GitHub capture (which runs here) needs a
 * local directory.
 * @param {Record<string, any>} body
 * @param {string} field
 * @returns {string}
 */
function absolutePath(body, field) {
  const value = text(body, field, MAX_PATH_CHARS);
  if (!value.trim()) throw fail(field, 'must be a non-empty path');
  return path.resolve(value);
}

/**
 * A positive issue number, the only shape a GitHub task can carry.
 * @param {unknown} value
 * @returns {number}
 */
function issueNumber(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw fail('issue_num', 'expected a positive integer issue number');
  }
  return value;
}

/**
 * Queue priority: an integer, so the column keeps an exact SQLite INTEGER and
 * the dashboard's numeric ordering cannot be poisoned with a string.
 * @param {unknown} value
 * @returns {number}
 */
function priority(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw fail('priority', 'expected an integer');
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function maxAttempts(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < MIN_MAX_ATTEMPTS || value > MAX_MAX_ATTEMPTS) {
    throw fail('max_attempts', `expected an integer between ${MIN_MAX_ATTEMPTS} and ${MAX_MAX_ATTEMPTS}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function approvalRequired(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw fail('approval_required', 'expected a boolean or 0/1');
}

/**
 * `{ tier }` is the whole stored routing policy; anything else would be JSON
 * the queue never reads. The tier itself is the routing core's set.
 * @param {unknown} value
 * @returns {{ tier: string }|null}
 */
function routingPolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail('routing_policy', 'expected an object like { "tier": "small" }');
  }
  const unknown = Object.keys(value).filter((key) => key !== 'tier');
  if (unknown.length) {
    throw fail('routing_policy', `unknown key(s): ${unknown.join(', ')} (only 'tier' is stored)`);
  }
  if (!supplied(value, 'tier')) return null;
  const tier = value.tier;
  if (typeof tier !== 'string' || !TIERS.includes(tier)) {
    throw fail('routing_policy.tier', `expected one of ${TIERS.join(', ')}`);
  }
  return { tier };
}

/**
 * The commit identity, bounded to the two fields anything reads back.
 *
 * `normalizeExecutionPolicy` reads `name` and `email` and ignores the rest, so
 * an extra key would be stored invisibly while the request was answered 201.
 * Here the author is exactly `{ name, email }`: an extra key is refused, and
 * both strings pass the same NUL/UTF-8/length cleaning as every other field
 * before the normaliser sees them. The email's shape stays the normaliser's
 * rule, so the accepted form cannot drift from the store's.
 * @param {unknown} value
 * @returns {{ name: string, email: string }}
 */
function commitAuthor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail('execution_policy.author', 'expected an object like { "name": "A", "email": "a@example.com" }');
  }
  const unknown = Object.keys(value).filter((key) => key !== 'name' && key !== 'email');
  if (unknown.length) {
    throw fail('execution_policy.author', `unknown key(s): ${unknown.join(', ')} (only 'name' and 'email' are stored)`);
  }
  const author = {};
  for (const key of ['name', 'email']) {
    const field = `execution_policy.author.${key}`;
    const cleaned = boundedString(field, value[key], MAX_NAME_CHARS).trim();
    if (!cleaned) throw fail(field, 'must be a non-empty string');
    author[key] = cleaned;
  }
  return author;
}

/**
 * The commit policy, validated by the same normaliser the store uses so the
 * accepted shapes cannot drift. A malformed policy is refused before any
 * capture: the task must not exist if it cannot run.
 * @param {unknown} value
 * @param {string} kind
 * @returns {{ commit: string, author: Record<string, string>|null }}
 */
function executionPolicy(value, kind) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail('execution_policy', 'expected an object like { "commit": "none", "author": null }');
  }
  const unknown = Object.keys(value).filter((key) => key !== 'commit' && key !== 'author');
  if (unknown.length) {
    throw fail('execution_policy', `unknown key(s): ${unknown.join(', ')} (only 'commit' and 'author' are stored)`);
  }
  const policy = {
    commit: value.commit,
    author: supplied(value, 'author') ? commitAuthor(value.author) : null,
  };
  try {
    return normalizeExecutionPolicy(policy, kind);
  } catch (error) {
    throw invalid(error.message);
  }
}

/**
 * A callback the worker will POST to when the task finishes. Only absolute
 * http(s) URLs without credentials are representable, so a stored value can
 * never be a `file:`/`data:` target or carry a hop's userinfo.
 * @param {Record<string, any>} body
 * @returns {string}
 */
function callbackUrl(body) {
  const value = text(body, 'callback_url', MAX_URL_CHARS).trim();
  if (!value) throw fail('callback_url', 'must be a non-empty URL');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail('callback_url', 'expected an absolute http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw fail('callback_url', 'only http and https URLs can be called back');
  }
  if (url.username || url.password) throw fail('callback_url', 'must not carry credentials');
  if (!url.hostname) throw fail('callback_url', 'must name a host');
  return value;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function dependsOn(value) {
  if (!Array.isArray(value)) throw fail('depends_on', 'expected an array of task ids');
  if (value.length > MAX_DEPENDS_ON) {
    throw fail('depends_on', `at most ${MAX_DEPENDS_ON} task ids`);
  }
  return value.map((id) => {
    if (typeof id !== 'string' || !id.trim()) {
      throw fail('depends_on', 'entries must be non-empty task id strings');
    }
    if (id.length > MAX_DEPENDS_ON_ID_CHARS) {
      throw fail('depends_on', `entries must be at most ${MAX_DEPENDS_ON_ID_CHARS} characters`);
    }
    return id.trim();
  });
}

/**
 * The capture a creation request asks for, or null when the caller supplied a
 * pinned snapshot (or no snapshot is needed). A GitHub task without a prompt
 * is the only shape that spends a capture, and only over a local directory.
 * @param {string|null} repo
 * @param {number} issueNum
 * @returns {{ repo: string, issue_num: number }}
 */
function captureRequest(repo, issueNum) {
  if (repo === null) throw fail('repo', "required to capture the issue snapshot");
  let stat;
  try {
    stat = fs.statSync(repo);
  } catch {
    throw invalid('Issue capture requires an accessible repository directory on the enqueueing server.');
  }
  if (!stat.isDirectory()) {
    throw invalid('Issue capture requires an accessible repository directory on the enqueueing server.');
  }
  return { repo, issue_num: issueNum };
}

/**
 * Validate one `POST /api/tasks` body and build the task to insert.
 *
 * @param {unknown} body parsed JSON body
 * @returns {{ task: Record<string, any>, capture: { repo: string, issue_num: number }|null }}
 * @throws {Error} with statusCode 400 on any unsupported field or shape
 */
/**
 * @param {Record<string, any>} body the parsed request body
 * @param {{ subscriptions?: Array<Record<string, any>> }} [options]
 *   `subscriptions` is the operator's `config.paths` (the server's loaded config). It is
 *   consulted only when the body names a `provider`; without it no provider can be matched,
 *   so a non-empty one is refused rather than trusted.
 * @returns {{ task: Record<string, any>, capture: null | { repo: string, issue_num: number } }}
 */
function validateEnqueueInput(body, options = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('JSON body must be an object');
  }
  assertKnownFields(body);

  /** @type {Record<string, any>} */
  const task = {};

  // kind is resolved below, after issue_num: an absent or null kind with a
  // valid issue_num is the long-standing shorthand for `github_issue`, while an
  // explicit kind that contradicts issue_num is refused.
  let kind = null;
  if (supplied(body, 'kind')) {
    kind = token(body, 'kind', MAX_SOURCE_CHARS);
    if (!/^[a-z][a-z0-9_-]*$/.test(kind)) {
      throw fail('kind', 'expected a lowercase kind token such as github_issue, spec, prompt or feedback');
    }
  }

  if (supplied(body, 'status') && body.status !== CREATABLE_STATUS) {
    throw fail('status', `only '${CREATABLE_STATUS}' can be created`);
  }
  if (supplied(body, 'priority')) task.priority = priority(body.priority);
  if (supplied(body, 'max_attempts')) task.max_attempts = maxAttempts(body.max_attempts);

  if (supplied(body, 'source')) {
    const source = token(body, 'source', MAX_SOURCE_CHARS);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(source)) {
      throw fail('source', 'expected a source token of letters, digits, dot, dash, underscore or colon');
    }
    if (RESERVED_TASK_SOURCES.includes(source)) {
      throw invalid(`source '${source}' is reserved for agentq's own enqueues`);
    }
    task.source = source;
  }

  let repo = null;
  if (supplied(body, 'repo')) {
    repo = absolutePath(body, 'repo');
    task.repo = repo;
  }

  let issueNum = null;
  if (supplied(body, 'issue_num')) {
    issueNum = issueNumber(body.issue_num);
    if (kind !== null && kind !== 'github_issue') {
      throw fail('issue_num', "only valid for kind 'github_issue'");
    }
    kind = 'github_issue';
    task.issue_num = issueNum;
  }
  task.kind = kind || 'prompt';

  if (supplied(body, 'base_branch')) {
    const branch = token(body, 'base_branch', MAX_BRANCH_CHARS);
    if (!isBranchName(branch)) {
      throw fail('base_branch', `not a branch name git can check out: '${branch}'`);
    }
    task.base_branch = branch;
  }

  if (supplied(body, 'model')) task.model = token(body, 'model', MAX_NAME_CHARS);
  // `provider` is the task's **quota path** — the bucket its rate-limit lease is
  // keyed by — not the model's vendor. The CLI attributes a model to a path and
  // stores that; here an operator may pin one, but the value must be a quota
  // path this setup declares, and it is stored in its canonical spelling
  // (`sourcePath ?? id`, @juanbenjumea/roi-tracker/lib/subscriptions.js). An empty string is the
  // long-standing "no provider" sentinel and is stored as NULL. Anything else —
  // a vendor name, a typo, a bucket from another machine's config — is refused:
  // stored as written it would become a lease bucket nothing funds, and the
  // queue would admit work against a subscription that does not exist.
  if (supplied(body, 'provider')) {
    const requested = text(body, 'provider', MAX_NAME_CHARS).trim();
    if (requested) {
      const canonical = canonicalQuotaPath(options.subscriptions, requested);
      if (canonical === null) {
        throw fail(
          'provider',
          `'${requested}' is not a quota path in this setup's config/roi.config.json; ` +
            'name a path this server declares, or omit provider to store the task unattributed',
        );
      }
      task.provider = canonical;
    }
  }
  // Operator selection is preserved: the HTTP API may still name the executor
  // a worker runs, exactly as the CLI does. Only its shape is checked here.
  if (supplied(body, 'executor')) task.executor = absolutePath(body, 'executor');

  let prompt = null;
  // An empty prompt is the same "not supplied" the route has always read: a
  // GitHub task with `prompt: ""` captures the issue snapshot. Whitespace-only
  // is supplied text and is refused below, because it names no task.
  if (supplied(body, 'prompt') && body.prompt !== '') {
    // A pinned snapshot can be up to 512 KiB (MAX_INPUT_BYTES); the request
    // body limit is the byte bound, not a character cap here.
    prompt = text(body, 'prompt', null);
    if (!prompt.trim()) throw fail('prompt', 'must be a non-empty string');
  }

  if (kind === 'github_issue' && issueNum === null) {
    throw fail('issue_num', "required for kind 'github_issue'");
  }
  if ((kind === 'spec' || kind === 'prompt' || kind === 'feedback') && prompt === null) {
    throw fail('prompt', `kind '${kind}' requires a prompt`);
  }

  // The stored prompt is authoritative: a pinned snapshot must validate and
  // match issue_num before anything is captured or stored. `pinTaskInput` is
  // the store's own rule, so a snapshot refused here is one createTask would
  // refuse after the fact. Plain instructions are not snapshots and pass
  // through untouched.
  if (prompt !== null) {
    pinTaskInput({ kind, issue_num: issueNum, prompt });
    task.prompt = prompt;
  }

  if (supplied(body, 'routing_policy')) {
    const policy = routingPolicy(body.routing_policy);
    if (policy) task.routing_policy = policy;
  }
  if (supplied(body, 'execution_policy')) {
    task.execution_policy = executionPolicy(body.execution_policy, kind);
  }
  if (supplied(body, 'callback_url')) task.callback_url = callbackUrl(body);
  if (supplied(body, 'depends_on')) task.depends_on = dependsOn(body.depends_on);
  if (supplied(body, 'trust_level')) {
    const trustLevel = token(body, 'trust_level', MAX_NAME_CHARS);
    if (!TRUST_LEVELS.includes(trustLevel)) {
      throw fail('trust_level', `expected one of ${TRUST_LEVELS.join(', ')}`);
    }
    task.trust_level = trustLevel;
  }
  if (supplied(body, 'approval_required')) {
    task.approval_required = approvalRequired(body.approval_required);
  }

  const capture = kind === 'github_issue' && prompt === null
    ? captureRequest(repo, issueNum)
    : null;

  return { task, capture };
}

module.exports = {
  ACCEPTED_FIELDS,
  SERVER_MANAGED_FIELDS,
  validateEnqueueInput,
};
