#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  prepareJobWorktree,
  resolveAutoModel,
  resolveExecutor,
  runVerify,
} = require('../../runners/execute.js');
const { jobWorktreePath } = require('../../queue/job-state.js');
const { loadTrackRecords } = require('../../queue/track-records.js');
const { normalizeTier } = require('../../core/auto-model.js');
const { isSqliteBusy } = require('../../queue/db-helpers.js');
const { localWorkerIdError, parseDependencyIds } = require('../../queue/sources.js');
const {
  buildModelRows,
  formatModelRow,
  formatModelTable,
  formatTrackRecordTable,
  truncateRepo,
  formatCost,
  formatJobBlock,
  summarizeCosts,
} = require('./format.js');
const { usage, parseArgs } = require('./args.js');
const {
  createSource,
  runNext,
  runById,
  drain,
  drainParallel,
} = require('./runner-loop.js');
const {
  print,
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
} = require('./commands.js');

async function main(argv = process.argv.slice(2)) {
  const { command, global, options } = parseArgs(argv);
  if (command === 'help') {
    // No args → launch the interactive menu instead of printing usage.
    if (argv.length === 0) {
      require('./menu.js').main().catch(e => {
        process.stderr.write(`${e.message}\n`);
        process.exitCode = 1;
      });
      return 0;
    }
    process.stdout.write(usage());
    return 0;
  }

  if (options.parallel != null && (!Number.isInteger(options.parallel) || options.parallel < 1 || options.parallel > 128)) {
    throw new Error('--parallel must be an integer between 1 and 128');
  }
  if (options.tier !== undefined) options.tier = normalizeTier(options.tier);
  if (options.threshold !== undefined && !Number.isFinite(options.threshold)) {
    throw new Error('--threshold must be a number');
  }
  if (!['github_issue', 'spec', 'feedback'].includes(global.kind)) {
    throw new Error(`unsupported task kind: ${global.kind}`);
  }
  const runCommands = ['run-next', 'drain', 'run'];
  if (global.kind === 'feedback' && !runCommands.includes(command)) {
    throw new Error('--kind feedback is only supported with run-next, drain or run');
  }
  if (global.kind === 'feedback' && runCommands.includes(command)) {
    if (!options.executor && !options.cua) throw new Error('feedback workers require --executor or --cua');
    if (global.source === 'orchestrator' && !options.model) {
      throw new Error('orchestrator feedback workers require --model matching the queued task (use auto for auto-routed tasks)');
    }
    if (!options.sandbox && !options.cua && !options.allowUntrusted) {
      throw new Error('feedback workers require --sandbox, --cua, or the explicit --allow-untrusted override');
    }
  }
  if (command === 'enqueue') {
    const hasSpec = options.spec !== undefined && options.spec !== '';
    const hasIssue = options.issue !== undefined && options.issue !== '';
    if (hasSpec === hasIssue) {
      throw new Error(hasSpec
        ? 'enqueue accepts exactly one of --issue or --spec, not both'
        : 'enqueue requires --issue N or --spec FILE');
    }
  }
  if (command === 'run') {
    if (!options.id) throw new Error('run requires --id');
    // A specific task is claimed in the local SQLite queue. The orchestrator
    // source has no claim-by-id endpoint, so fail loudly instead of silently
    // claiming "the next" task, which would run the wrong work.
    if (global.source === 'orchestrator') {
      throw new Error(
        "'run --id' claims a task by id in the local SQLite queue and is not implemented for --source orchestrator. " +
        'Use run-next against the orchestrator, or run it against the shared database without --source orchestrator.',
      );
    }
  }
  options.noQuotaRefresh = global.quotaRefresh === false;
  if (global.source === 'local') options.kind = global.kind;

  // Commands that do not open a queue source: they must not create or require
  // its database (pick/list-workflows/save-workflow are pure, jules-* open the
  // orchestrator database themselves, import-log opens the target itself, and
  // `show` reads an existing queue through a read-only handle instead).
  if (command === 'home') return commandHome(options);
  if (command === 'paths') return commandPaths(options);
  if (command === 'show') return commandShow(global, options);
  if (command === 'review') return commandReview(global, options);
  if (command === 'import-log') return commandImportLog(global, options);
  if (command === 'pick') return commandPick(global, options);
  if (command === 'save-workflow') return commandSaveWorkflow(options);
  if (command === 'list-workflows') return commandListWorkflows(options);
  if (command === 'jules-reconnect') return commandJulesReconnect(options);
  if (command === 'jules-sessions') return commandJulesSessions(options);

  if (global.source === 'local' && global.workerId) {
    // The local claim identity feeds the dispatch concurrency cap, so only the
    // two documented shapes are accepted. A usage error, not a runtime one.
    const problem = localWorkerIdError(global.workerId);
    if (problem) {
      process.stderr.write(`${problem}\n`);
      return 2;
    }
  }

  let source;
  try {
    source = createSource(global);
  } catch (error) {
    // Opening the queue itself can hit another process's write lock (WAL mode
    // and schema init are writes). For `run --id` that is the same retryable
    // busy condition as a claim, so report it the same way (exit 3) instead of
    // a generic failure.
    if (command === 'run' && isSqliteBusy(error)) {
      process.stderr.write('queue busy: another process holds the SQLite write lock; nothing was claimed\n');
      print({ status: 'busy' }, options.json);
      return 3;
    }
    throw error;
  }
  await source.start();
  // Outcome reviews live in the queue this command opened, so --db is
  // authoritative for every routing decision made below, including the
  // runner's own 'auto' resolution. A source without a local database (the
  // orchestrator) routes without records, exactly as it does without health.
  if (source && source.db) options.trackRecords = loadTrackRecords(source.db);
  try {
    if (command === 'enqueue') {
      print(await source.enqueue(options), options.json);
      return 0;
    }
    // status/requeue/recover/prune/cancel/import-usage are administrative
    // operations on the local queue file. Fail loudly rather than silently
    // reading/writing a local database when --source orchestrator was
    // requested, which would look like it worked but touch the wrong queue.
    if (['status', 'requeue', 'recover', 'prune', 'cancel', 'import-usage'].includes(command) && global.source === 'orchestrator') {
      throw new Error(
        `'${command}' is not implemented for --source orchestrator. ` +
        `Use the orchestrator's HTTP API (GET /api/tasks, POST /api/tasks/:id/approve, etc.) ` +
        `or run it against the shared database without --source orchestrator.`
      );
    }
    if (command === 'status') {
      return commandStatus(source, options);
    }
    if (command === 'run-next') {
      const result = await runNext(source, options);
      if (result.status === 'refused') {
        reportRefusals(result.refused);
        if (options.json) print({ status: 'refused', refused: result.refused }, true);
        else print(result, false);
        return 2;
      }
      print(result, options.json);
      return (result.status === 'failed' || result.status === 'unverified') ? result.exitCode || 1 : 0;
    }
    if (command === 'run') {
      const result = await runById(source, options);
      if (result.status === 'refused') {
        reportRefusals(result.refused);
        if (options.json) print({ status: 'refused', refused: result.refused }, true);
        else print(result, false);
        return 2;
      }
      if (result.status === 'busy') {
        // Another process held the write lock, so nothing was claimed. This is
        // distinct from both "refused" (2) and a failed run (the executor's
        // code), and it is retryable: a dispatcher can simply try again.
        process.stderr.write('queue busy: another process holds the SQLite write lock; nothing was claimed\n');
        print(result, options.json);
        return 3;
      }
      print(result, options.json);
      return (result.status === 'failed' || result.status === 'unverified') ? result.exitCode || 1 : 0;
    }
    if (command === 'drain') {
      const result = options.parallel > 1
        ? await drainParallel(source, options, options.parallel)
        : await drain(source, options);
      if (result.refused?.length) reportRefusals(result.refused);
      print(result, options.json);
      if (result.failed > 0 || result.unverified > 0) return 1;
      // Nothing ran because everything claimable was refused by admission.
      return (result.ran === 0 && result.refused?.length) ? 2 : 0;
    }
    if (command === 'requeue') {
      print(source.requeue(options), options.json);
      return 0;
    }
    if (command === 'recover') {
      print(source.recover(options), options.json);
      return 0;
    }
    if (command === 'prune') {
      print(source.prune(options), options.json);
      return 0;
    }
    if (command === 'cancel') {
      const result = source.cancel(options);
      print(result, options.json);
      // A cancel succeeds when the task ends up failed (killed, or never
      // started). A running task with no reachable executor is reported
      // unchanged so a live run is never marked failed behind its back.
      return result.status === 'failed' ? 0 : 1;
    }
    if (command === 'import-usage') {
      // Legacy local runs wrote usage.jsonl next to the queue file; import it
      // once into the same database the queue now lives in.
      const usagePath = path.join(path.dirname(global.db), 'usage.jsonl');
      if (!fs.existsSync(usagePath)) { print({ imported: 0 }, options.json); return 0; }
      const { recordUsage } = require('../../queue/db.js');
      const db = source.db;
      const lines = fs.readFileSync(usagePath, 'utf8').split('\n').filter(Boolean);
      let imported = 0;
      let skipped = 0;
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          // Idempotent: a job that already has usage recorded is skipped.
          const existing = db.prepare('SELECT id FROM usage_records WHERE task_id = ?').get(String(rec.jobId));
          if (existing) { skipped++; continue; }
          recordUsage(db, {
            taskId: String(rec.jobId),
            provider: null,
            model: rec.model,
            inputTokens: rec.inputTokens,
            outputTokens: rec.outputTokens,
            cacheTokens: rec.cacheTokens,
            cost: rec.cost,
          });
          imported++;
        } catch { /* skip corrupt lines */ }
      }
      print({ imported, skipped, total: lines.length }, options.json);
      return 0;
    }
    throw new Error(`Unknown command: ${command}`);
  } finally {
    await source.stop();
  }
}

module.exports = {
  main,
  runNext,
  runById,
  drain,
  drainParallel,
  createSource,
  jobWorktreePath,
  resolveAutoModel,
  runVerify,
  summarizeCosts,
  buildModelRows,
  formatModelRow,
  formatModelTable,
  formatTrackRecordTable,
  truncateRepo,
  formatJobBlock,
  formatCost,
  resolveExecutor,
  parseArgs,
  parseDependencyIds,
  prepareJobWorktree,
};

// Runnable directly (the file keeps its shebang) and through bin/agentq.js,
// which is the stable entry point for npm scripts, the package "bin" map and
// the MCP dispatcher's spawned worker.
if (require.main === module) {
  main().then(exitCode => {
    process.exitCode = exitCode ?? 0;
  }).catch(err => {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  });
}

