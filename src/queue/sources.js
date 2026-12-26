#!/usr/bin/env node
'use strict';

/**
 * Queue sources for agentq.
 *
 * There is one store: the orchestrator SQLite schema (`src/queue/db*.js`).
 * Two access modes sit on top of it:
 *
 *   SqliteSource       — in-process, `--source local` (default). Calls the
 *                        db functions directly on the database file.
 *   OrchestratorSource — over HTTP, `--source orchestrator`.
 *
 * A QueueSource is also a JobSink so `executeJob` can record state transitions
 * without knowing which backend owns the queue.
 *
 * Facade over the cohesive module split:
 *   source-helpers.js      — DB path validation, task/job mapping, ownership, routing records
 *   sqlite-source.js       — SqliteJobSink and SqliteSource
 *   orchestrator-source.js — OrchestratorSource (HTTP worker backend)
 */

const { LOCAL_TASK_SOURCES } = require('./db.js');
const {
  LEGACY_LOG_ERROR,
  assertQueueDbPath,
  openQueueDb,
  taskToJob,
  parseDependencyIds,
  localWorkerIdError,
  enqueueExecutionPolicy,
} = require('./source-helpers.js');
const { SqliteJobSink, SqliteSource } = require('./sqlite-source.js');
const { OrchestratorSource } = require('./orchestrator-source.js');

module.exports = {
  LEGACY_LOG_ERROR,
  assertQueueDbPath,
  openQueueDb,
  taskToJob,
  SqliteJobSink,
  parseDependencyIds,
  localWorkerIdError,
  LOCAL_TASK_SOURCES,
  enqueueExecutionPolicy,
  SqliteSource,
  OrchestratorSource,
};
