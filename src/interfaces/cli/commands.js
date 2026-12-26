'use strict';

/**
 * CLI command handlers (status, import-log, pick, paths, show, review,
 * workflow management, home, and Jules session commands) plus output formatting.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  coverageIssues, getPathGaps, getTrackRecordPolicy, recommend, resolvePaths,
} = require('../../core/snapshot.js');
const { degradedMarkers } = require('../../core/routing.js');
const { loadPathHealthFile } = require('../../queue/path-health.js');
const { loadReviewsFile, loadTrackRecordsFile } = require('../../queue/track-records.js');
const { loadRunnables } = require('../../core/catalog.js');
const { REVIEW_TIERS, REVIEW_VERDICTS, trackRecordStats } = require('../../core/track-record.js');
const { DEFAULT_TIER, summarizeRejections } = require('../../core/auto-model.js');
const { REVIEWABLE_STATUSES, reviewAttribution } = require('../../core/review-attribution.js');
const { reviewInbox } = require('../../queue/review-inbox.js');
const { reviewCosts } = require('../../queue/review-costs.js');
const { showTask } = require('../../queue/task-detail.js');
const { openQueueDb } = require('../../queue/sources.js');
const {
  formatOptionsTable,
  formatGapReport,
  formatTaskDetail,
  formatTrackRecordTable,
  formatStatusTable,
  formatQueueSummary,
} = require('./format.js');
const { agentqHome, homeConfigStatus, initHome } = require('@juanbenjumea/roi-tracker/lib/home.js');
const { defaultDbPath, SAVED_WORKFLOWS_DIR } = require('./args.js');
const { refreshQuotaForAuto } = require('./runner-loop.js');

// --- Menu data layer: pure functions the TUI consumes ---
// No I/O, no readline — these render the "model + quota + impact" table.

function print(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (Array.isArray(result)) {
    if (!result.length) {
      process.stdout.write('no jobs\n');
      return;
    }
    for (const job of result) {
      const subject = job.subject ?? (job.issue_number != null ? `issue ${job.issue_number}` : (job.kind || 'task'));
      process.stdout.write(`#${job.id} ${job.status.padEnd(9)} ${subject} ${job.model ?? '(unset)'} ${job.branch || ''}\n`);
    }
    return;
  }
  if (result.status === 'refused') process.stdout.write(`refused ${result.refused.length} job(s)\n`);
  else if (result.status === 'idle') process.stdout.write('idle: no pending jobs\n');
  else if (result.id) process.stdout.write(`#${result.id} ${result.status}${result.exitCode != null ? ` exit=${result.exitCode}` : ''}\n`);
  else if (result.recovered != null) process.stdout.write(`recovered ${result.recovered} stale job(s) (${result.skipped} still running)\n`);
  else process.stdout.write(`${JSON.stringify(result)}\n`);
}

/** Valid values for `status --status`; the same set the menu counts. */
const STATUS_VALUES = ['pending', 'blocked', 'running', 'succeeded', 'failed', 'unverified', 'rejected'];

/** Unfinished statuses, the ones `status --active` keeps. */
const ACTIVE_STATUSES = ['pending', 'blocked', 'running'];

/**
 * `agentq status` — a readable, filterable table.
 *
 * Filtering (status, kind, --active) and the limit apply to both output shapes,
 * but only when given: `--json` with no flags must stay byte-for-byte identical
 * to the old `JSON.stringify(status())`. The text table is newest-first and
 * carries a `showing N of M` footer whenever filters or the limit cut rows,
 * then a `queue:` summary of the whole queue regardless of what is shown.
 * `--active` (unfinished tasks only) and `--status` are mutually exclusive.
 *
 * @param {import('../../queue/sources.js').SqliteSource} source
 * @param {Record<string, any>} options
 * @returns {number} process exit code
 */
function commandStatus(source, options) {
  const all = source.status();
  // A flag-vs-flag conflict is checked before the value, so `--active --status
  // anything` says which two flags cannot be combined.
  if (options.active && options.status != null) {
    throw new Error('--active and --status are mutually exclusive');
  }
  if (options.status != null && !STATUS_VALUES.includes(options.status)) {
    throw new Error(
      `invalid --status ${options.status}: expected one of ${STATUS_VALUES.join(', ')}`,
    );
  }
  const statusFilter = options.status != null ? options.status : null;
  // The worker's global kind controls dispatch, not which rows status shows.
  const kindFilter = options.statusKind ?? null;
  const activeFilter = Boolean(options.active);
  if (options.limit != null && !(Number.isInteger(options.limit) && options.limit > 0)) {
    throw new Error('--limit must be a positive integer');
  }
  const limit = options.limit != null ? options.limit : 20;

  const filtered = all.filter((job) => {
    if (activeFilter && !ACTIVE_STATUSES.includes(job.status)) return false;
    if (statusFilter && job.status !== statusFilter) return false;
    if (kindFilter && job.kind !== kindFilter) return false;
    return true;
  });

  if (options.json) {
    // `--json` keeps source.status()'s order (oldest first) and fields; the
    // limit only applies when explicitly requested, so the no-flag shape is
    // unchanged.
    const out = options.limit != null ? filtered.slice(0, limit) : filtered;
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  }

  // Text: newest first. created_at can tie; fall back to id so the order is
  // stable and not UUID-dependent.
  const ordered = [...filtered].sort((a, b) => {
    if (a.created_at !== b.created_at) {
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    }
    return (b.id || '').localeCompare(a.id || '');
  });
  const shown = ordered.slice(0, limit);
  process.stdout.write(`${formatStatusTable(shown, { now: new Date(), allJobs: all })}\n`);
  if (shown.length < all.length) {
    process.stdout.write(`showing ${shown.length} of ${all.length}\n`);
  }
  // The summary is the queue as a whole, so it stays put when a filter or the
  // limit cuts the table. An empty queue has nothing to count: `no tasks` only.
  const summary = formatQueueSummary(all);
  if (summary) process.stdout.write(`${summary}\n`);
  return 0;
}

/** Print admission refusals: the queue is not empty, it is unrunnable here. */
function reportRefusals(refused) {
  for (const entry of refused) {
    process.stderr.write(`job ${String(entry.id).slice(0, 8)}: ${entry.reason}\n`);
  }
}

// --- Commands that never touch the local queue database ---

function commandImportLog(global, options) {
  if (!options.log) throw new Error('import-log requires --log PATH');
  const logPath = path.resolve(options.log);
  if (!fs.existsSync(logPath)) throw new Error(`Log file not found: ${logPath}`);
  const { migrateAgentqLog } = require('../../queue/db.js');
  const db = openQueueDb(global.db);
  try {
    const result = migrateAgentqLog(db, logPath);
    if (!options.json && result.collisions.length) {
      process.stderr.write(`id collision(s) left untouched: ${result.collisions.join(', ')}\n`);
    }
    print(result, options.json);
    return 0;
  } finally {
    db.close();
  }
}

async function commandPick(global, options) {
  const tier = options.tier || DEFAULT_TIER;
  // An explicit model is not routed, so there is nothing to rank.
  if (options.model && options.model !== 'auto') {
    print({ model: options.model, provider: null, explicit: true, tier }, options.json);
    return 0;
  }
  const snapshotArgs = { quotaPath: options.quota, threshold: options.threshold };
  await refreshQuotaForAuto({ quota: options.quota, noQuotaRefresh: global.quotaRefresh === false });
  // A runnable on a path that does not declare its model is a setup mistake
  // routing cannot repair. roi-tracker's `npm run verify` fails on it; here it is a warning
  // so a pick still returns the best decision it can.
  for (const issue of coverageIssues(snapshotArgs)) process.stderr.write(`coverage: ${issue}\n`);
  const decision = recommend({
    ...snapshotArgs,
    tier,
    excludeDataSharing: options.private === true,
    pathHealth: loadPathHealthFile(global.db),
    // Outcome reviews live in the same queue file --db names. Read-only: a
    // missing queue is no records, never an error.
    trackRecords: loadTrackRecordsFile(global.db, { runnablesPath: resolvePaths({}).runnablesPath }),
  });
  if (options.json) {
    print({ tier, ...decision }, true);
    return decision.default ? 0 : 1;
  }
  // The shortlist, not the whole catalog: the caller weighs a few options and
  // picks. `default` is only what "auto" would take, so it is a footnote.
  if (decision.options.length) {
    process.stdout.write(`${formatOptionsTable(decision.options, { title: `options (tier ${tier})` })}\n`);
    for (const marker of degradedMarkers(decision.options)) {
      process.stdout.write(`degraded: ${marker.path} (${marker.reason})\n`);
    }
  }
  if (decision.default) {
    process.stdout.write(`default → ${decision.default.id} (${decision.default.path})\n`);
    return 0;
  }
  process.stdout.write(`default → no eligible model: ${summarizeRejections(decision.rejected)}\n`);
  return 1;
}

/**
 * `agentq paths gaps`: what the price tables promise and the setup cannot run,
 * and what the setup runs that no price table covers. Read-only.
 */
function commandPaths(options) {
  if (options.action !== 'gaps') {
    throw new Error(`unknown paths command: ${options.action} (expected "gaps")`);
  }
  const report = getPathGaps({});
  if (options.json) {
    print(report, true);
    return 0;
  }
  process.stdout.write(`${formatGapReport(report)}\n`);
  return 0;
}

/**
 * `agentq show --id ID`: one task in full — header, pinned input, the
 * `task_events` audit trail, and the reviews linked to it.
 *
 * Read-only, and it deliberately does not go through a queue source: opening a
 * source would create the file and run schema migrations, which are writes. The
 * id is a full id or a unique prefix, resolved by the store's own resolver, so
 * an unknown or ambiguous prefix reports exactly the error `run --id` reports.
 */
function commandShow(global, options) {
  if (!options.id) throw new Error('show requires --id');
  if (global.source === 'orchestrator') {
    throw new Error(
      "'show' reads the local queue file and is not implemented for --source orchestrator. " +
      "Use the orchestrator's HTTP API (GET /api/tasks/:id) or run it against the shared database without --source orchestrator.",
    );
  }
  const detail = showTask(global.db, options.id);
  if (options.json) {
    print(detail, true);
    return 0;
  }
  process.stdout.write(`${formatTaskDetail(detail)}\n`);
  return 0;
}

/**
 * `agentq review <action>`: record an outcome review, or read the reviews and
 * the track records they fold into.
 *
 * A review is the caller's verdict on what a model produced. It is recorded
 * here (and over MCP by `review_task`) and never changes a task's status: the
 * queue records what happened, the review records what was thought of it.
 */
function commandReview(global, options) {
  if (options.action === 'add') return commandReviewAdd(global, options);
  if (options.action === 'amend') return commandReviewAmend(global, options);
  if (options.action === 'list') return commandReviewList(global, options);
  if (options.action === 'stats') return commandReviewStats(global, options);
  if (options.action === 'inbox') {
    const rows = reviewInbox(global.db, options.limit);
    if (options.json) print(rows, true);
    else if (!rows.length) process.stdout.write('No finished tasks awaiting review.\n');
    else for (const row of rows) {
      process.stdout.write(`${row.id}  ${row.status}  ${row.finished_at ?? '(no finish time)'}  ${row.repo ?? '(no repo)'}\n`);
    }
    return 0;
  }
  if (options.action === 'costs') {
    const report = reviewCosts(global.db);
    if (options.json) print(report, true);
    else {
      for (const [status, { reviewed, finished }] of Object.entries(report.coverage)) {
        process.stdout.write(`Review coverage (${status}): ${reviewed}/${finished} tasks\n`);
      }
      if (!report.rows.length) process.stdout.write('No priced, unambiguous reviewed tasks.\n');
      for (const r of report.rows) {
        const rate = r.usdPerAccepted === null ? 'n/a' : `$${r.usdPerAccepted.toFixed(4)}`;
        process.stdout.write(`${r.model} ${r.tier} ${r.repo ?? '(no repo)'}: ${rate}/accepted (${r.accepted}/${r.tasks} accepted; $${r.recordedUsd.toFixed(4)} recorded)\n`);
      }
      for (const [reason, n] of Object.entries(report.excludedReviews)) process.stdout.write(`excluded ${reason}: ${n} reviews\n`);
    }
    return 0;
  }
  throw new Error(`unknown review command: ${options.action ?? '(none)'} (expected add, amend, list, inbox, stats or costs)`);
}

function commandReviewAdd(global, options) {
  if (options.task == null && !options.model) throw new Error('review add requires --model');
  if (options.task == null && !options.tier) throw new Error(`review add requires --tier (${REVIEW_TIERS.join('|')})`);
  if (!options.verdict) throw new Error(`review add requires --verdict (${REVIEW_VERDICTS.join('|')})`);
  if (options.tier != null && !REVIEW_TIERS.includes(options.tier)) {
    throw new Error(`unknown tier: ${options.tier} (expected ${REVIEW_TIERS.join('|')})`);
  }
  if (!REVIEW_VERDICTS.includes(options.verdict)) {
    throw new Error(`unknown verdict: ${options.verdict} (expected ${REVIEW_VERDICTS.join('|')})`);
  }
  let { model, tier } = options;
  if (options.task == null) {
    const { runnablesPath } = resolvePaths({});
    if (!loadRunnables(runnablesPath).some(runnable => runnable.id === model)) {
      throw new Error(`unknown model: ${model} (not a runnable; see ${runnablesPath})`);
    }
  }
  const { addReview, resolveTaskId, getTask, listTaskEvents } = require('../../queue/db.js');
  const db = openQueueDb(global.db);
  try {
    // Keep a requeue or new claim from changing the attribution between lookup and insert.
    db.exec('BEGIN IMMEDIATE');
    const taskId = options.task == null ? null : resolveTaskId(db, options.task);
    if (taskId !== null) {
      const task = getTask(db, taskId);
      if (!REVIEWABLE_STATUSES.includes(task.status)) throw new Error(`task ${taskId} is ${task.status}: only a succeeded or failed task has an outcome to review`);
      const attribution = reviewAttribution(task, listTaskEvents(db, taskId), tier);
      if (model != null && model !== attribution.model) throw new Error(`--model ${model} disagrees with recorded model ${attribution.model}`);
      ({ model, tier } = attribution);
    }
    const review = addReview(db, {
      model,
      tier,
      verdict: options.verdict,
      taskId,
      note: options.note ?? null,
      reviewer: options.reviewer ?? null,
    });
    db.exec('COMMIT');
    if (options.json) {
      print({ status: 'recorded', review }, true);
    } else {
      process.stdout.write(`recorded review ${review.id}: ${review.model} ${review.tier} ${review.verdict}\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

/**
 * `agentq review amend --id N [--verdict V] [--tier T] [--note TEXT] [--json]`.
 *
 * Correct a recorded review. At least one of --verdict, --tier or --note is
 * required; the enums are validated exactly as `review add` validates them
 * (via the same `amendReview` helper). Model, task and reviewer are frozen.
 */
function commandReviewAmend(global, options) {
  if (options.id == null || options.id === '') throw new Error('review amend requires --id');
  if (options.verdict == null && options.tier == null && options.note == null) {
    throw new Error('review amend requires at least one of --verdict, --tier or --note');
  }
  const changes = {};
  if (options.verdict != null) changes.verdict = options.verdict;
  if (options.tier != null) changes.tier = options.tier;
  if (options.note != null) changes.note = options.note;
  const { amendReview } = require('../../queue/db.js');
  const db = openQueueDb(global.db);
  try {
    const review = amendReview(db, options.id, changes);
    if (options.json) {
      print({ status: 'amended', review }, true);
    } else {
      process.stdout.write(`amended review ${review.id}: ${review.model} ${review.tier} ${review.verdict}\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

function commandReviewList(global, options) {
  const reviews = loadReviewsFile(global.db, { model: options.model ?? null });
  if (options.json) {
    // `--json` prints the full rows, which already include `id`; assert it so
    // a future refactor can't silently drop the column `amend` points at.
    if (reviews.length && !('id' in reviews[0])) {
      throw new Error('review list: --json output is missing the review id');
    }
    print(reviews, true);
    return 0;
  }
  if (!reviews.length) {
    process.stdout.write('no reviews\n');
    return 0;
  }
  for (const review of reviews) {
    const task = review.task_id ? ` task=${review.task_id}` : '';
    const note = review.note ? `  ${review.note}` : '';
    const reviewer = review.reviewer ? ` by ${review.reviewer}` : '';
    process.stdout.write(
      `${String(review.id).padStart(4)}  ${review.created_at}  ${String(review.model).padEnd(40)} ${review.tier.padEnd(6)} `
      + `${review.verdict.padEnd(18)} ${review.source}${task}${reviewer}${note}\n`,
    );
  }
  return 0;
}

function commandReviewStats(global, options) {
  const { runnablesPath } = resolvePaths({});
  // One policy for both the rows and the table: `needed` answers "how far from
  // unlocking here", so it has to be measured against the thresholds routing uses.
  const policy = getTrackRecordPolicy();
  const stats = trackRecordStats(loadTrackRecordsFile(global.db, { runnablesPath }), policy);
  if (options.json) {
    print(stats, true);
    return 0;
  }
  process.stdout.write(`${formatTrackRecordTable(stats, policy)}\n`);
  return 0;
}

function commandSaveWorkflow(options) {
  if (!options.name) throw new Error('save-workflow requires --name');
  if (!options.file) throw new Error('save-workflow requires --file');
  // The name becomes a filename under ~/.pi/workflows/saved/ — reject
  // separators and traversal (`--name ../../x` would write outside it).
  if (!/^[A-Za-z0-9._-]+$/.test(options.name)) {
    throw new Error(`Invalid workflow name: ${options.name}`);
  }
  const src = path.resolve(options.file);
  if (!fs.existsSync(src)) throw new Error(`File not found: ${src}`);
  fs.mkdirSync(SAVED_WORKFLOWS_DIR, { recursive: true });
  const dest = path.join(SAVED_WORKFLOWS_DIR, `${options.name}.js`);
  fs.copyFileSync(src, dest);
  print({ status: 'saved', name: options.name, path: dest }, options.json);
  return 0;
}

function commandListWorkflows(options) {
  const saved = [];
  if (fs.existsSync(SAVED_WORKFLOWS_DIR)) {
    for (const f of fs.readdirSync(SAVED_WORKFLOWS_DIR)) {
      if (f.endsWith('.js')) {
        const name = f.slice(0, -3);
        const stat = fs.statSync(path.join(SAVED_WORKFLOWS_DIR, f));
        saved.push({ name, path: path.join(SAVED_WORKFLOWS_DIR, f), size: stat.size, modified: stat.mtime });
      }
    }
  }
  print(saved, options.json);
  return 0;
}

/**
 * `agentq home` prints the resolved home and the config files that exist;
 * `agentq home init [--force]` creates the layout and seeds the example setup
 * (only where a file is missing, unless --force).
 */
function commandHome(options) {
  if (options.action === undefined) {
    const home = agentqHome();
    process.stdout.write(`home: ${home}\n`);
    for (const file of homeConfigStatus({ home })) {
      process.stdout.write(`  ${file.exists ? 'ok     ' : 'missing'} config/${file.name}\n`);
    }
    return 0;
  }
  if (options.action !== 'init') throw new Error(`unknown home command: ${options.action} (expected "init")`);
  const result = initHome({ force: options.force === true });
  process.stdout.write(`home: ${result.home}\n`);
  for (const name of result.created) process.stdout.write(`  wrote  config/${name}\n`);
  for (const name of result.kept) process.stdout.write(`  kept   config/${name} (use --force to overwrite)\n`);
  return 0;
}

async function commandJulesReconnect(options) {
  const { openDb, initSchema } = require('../../queue/db.js');
  const { reconnectJulesSession } = require('../../queue/jules-sync.js');
  // Jules sessions live in the orchestrator database. Same ORCHESTRATOR_DB
  // convention as jules-issue.js (the default is the same file --db names).
  const dbPath = process.env.ORCHESTRATOR_DB || defaultDbPath();
  const db = openDb(dbPath);
  initSchema(db);
  try {
    const onEvent = (name, data) => console.error(`  ${name}: ${JSON.stringify(data)}`);
    const results = await reconnectJulesSession(db, {
      onEvent,
      pollIntervalMs: Number(process.env.JULES_POLL_INTERVAL_MS) || 10000,
      timeoutMs: Number(process.env.JULES_TIMEOUT_MS) || 30 * 60 * 1000,
    });
    print(results.length ? results : { status: 'no-inflight-sessions' }, options.json);
    return results.length ? 0 : 1;
  } finally {
    db.close();
  }
}

function commandJulesSessions(options) {
  const { openDb, initSchema, listJulesSessions } = require('../../queue/db.js');
  const dbPath = process.env.ORCHESTRATOR_DB || defaultDbPath();
  const db = openDb(dbPath);
  initSchema(db);
  try {
    const sessions = listJulesSessions(db, { limit: options.limit || 20 });
    print(sessions, options.json);
    return 0;
  } finally {
    db.close();
  }
}

module.exports = {
  print,
  STATUS_VALUES,
  ACTIVE_STATUSES,
  commandStatus,
  reportRefusals,
  commandImportLog,
  commandPick,
  commandPaths,
  commandShow,
  commandReview,
  commandSaveWorkflow,
  commandListWorkflows,
  commandHome,
  commandJulesReconnect,
  commandJulesSessions,
};
