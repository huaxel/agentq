#!/usr/bin/env node
'use strict';

/**
 * Orchestrator database — SQLite client with schema, migrations, and queries.
 * Uses node:sqlite (DatabaseSync, available in Node >=22.5.0).
 *
 * Facade over the cohesive module split:
 *   db-schema.js    — SQLite schema, connection setup, and additive migrations
 *   db-policy.js    — commit modes, execution policy, and source-ownership rules
 *   db-tasks.js     — task creation, claiming, and lifecycle transitions
 *   db-queries.js   — task read queries, id resolution, dependencies, and events
 *   db-admin.js     — approvals, expiry recovery, pruning, patching, bulk ops, exports
 *   db-reviews.js   — outcome reviews and their enum validation
 *   db-outcomes.js  — per-attempt path outcomes for health and track records
 *   db-usage.js     — usage rows and provider/total rollups
 *   db-workers.js   — worker registration, heartbeats, rate-limit leases
 *   db-migration.js — one-shot agentq.log import and Jules sessions
 */

const {
  SCHEMA,
  openDb,
  initSchema,
} = require('./db-schema.js');
const {
  COMMIT_MODES,
  defaultCommitMode,
  parseCommitAuthor,
  normalizeExecutionPolicy,
  executionPolicyOf,
  RESERVED_TASK_SOURCES,
  LOCAL_TASK_SOURCES,
  localSourcesOf,
  DISPATCH_WORKER_MARKER,
} = require('./db-policy.js');
const {
  createTask,
  claimNextTask,
  claimTaskById,
  claimGateRefusal,
  blockingDependencies,
  completeTask,
  failTask,
  requeueTask,
  retryTask,
  recoverTask,
} = require('./db-tasks.js');
const {
  MIN_ID_PREFIX,
  resolveTaskId,
  getTask,
  listTasks,
  listRunningTasks,
  countByStatus,
  listTaskEvents,
  listAllTaskEvents,
  createTaskEvent,
  listDependencies,
  listDispatchClaims,
} = require('./db-queries.js');
const {
  approveTask,
  rejectTask,
  listPendingApprovals,
  recoverExpiredTasks,
  hasExpiredTasks,
  pruneCompletedTasks,
  pruneTask,
  updatePendingTask,
  updateTaskPriority,
  updateTaskPrompt,
  bulkApproveTasks,
  bulkRejectTasks,
  bulkDeleteTasks,
  exportTasksAsJsonl,
  exportTasksAsCsv,
  cleanupStaleWorkers,
} = require('./db-admin.js');
const {
  addReview,
  amendReview,
  listReviews,
  REVIEW_TIERS,
  REVIEW_VERDICTS,
} = require('./db-reviews.js');
const {
  recordPathOutcome,
  getPathOutcomes,
  getVerifyFailures,
  PATH_OUTCOMES,
  PATH_OUTCOME_RETENTION_MS,
  PATH_OUTCOME_WINDOW_MS,
} = require('./db-outcomes.js');
const {
  recordUsage,
  getUsageByTask,
  getUsageByProvider,
  getTotalUsage,
} = require('./db-usage.js');
const {
  registerWorker,
  listWorkers,
  heartbeatWorker,
  renewTaskClaimLease,
  setRateLimit,
  getRateLimits,
  leaseResource,
  releaseLease,
  releaseLeasesForTask,
  getActiveLeases,
  acquireRateLimitLeaseWithinTx,
  getProviderUtilization,
  listUtilization,
} = require('./db-workers.js');
const {
  migrateAgentqLog,
  storeJulesSession,
  updateJulesSession,
  getJulesSession,
  getJulesSessionByTask,
  listJulesSessions,
  findInflightJulesSessions,
} = require('./db-migration.js');

module.exports = {
  openDb,
  initSchema,
  createTask,
  claimNextTask,
  claimTaskById,
  claimGateRefusal,
  blockingDependencies,
  listDispatchClaims,
  DISPATCH_WORKER_MARKER,
  completeTask,
  failTask,
  requeueTask,
  retryTask,
  recoverTask,
  resolveTaskId,
  MIN_ID_PREFIX,
  COMMIT_MODES,
  defaultCommitMode,
  parseCommitAuthor,
  normalizeExecutionPolicy,
  executionPolicyOf,
  RESERVED_TASK_SOURCES,
  LOCAL_TASK_SOURCES,
  localSourcesOf,
  getTask,
  listTasks,
  listRunningTasks,
  countByStatus,
  listTaskEvents,
  listAllTaskEvents,
  listDependencies,
  registerWorker,
  listWorkers,
  heartbeatWorker,
  renewTaskClaimLease,
  setRateLimit,
  getRateLimits,
  leaseResource,
  releaseLease,
  releaseLeasesForTask,
  getActiveLeases,
  acquireRateLimitLeaseWithinTx,
  getProviderUtilization,
  listUtilization,
  approveTask,
  rejectTask,
  listPendingApprovals,
  getUsageByTask,
  getUsageByProvider,
  getTotalUsage,
  recoverExpiredTasks,
  hasExpiredTasks,
  pruneCompletedTasks,
  pruneTask,
  updatePendingTask,
  updateTaskPriority,
  updateTaskPrompt,
  bulkApproveTasks,
  bulkRejectTasks,
  bulkDeleteTasks,
  exportTasksAsJsonl,
  exportTasksAsCsv,
  cleanupStaleWorkers,
  storeJulesSession,
  updateJulesSession,
  getJulesSession,
  getJulesSessionByTask,
  listJulesSessions,
  findInflightJulesSessions,
  createTaskEvent,
  recordUsage,
  recordPathOutcome,
  getPathOutcomes,
  getVerifyFailures,
  addReview,
  amendReview,
  listReviews,
  REVIEW_TIERS,
  REVIEW_VERDICTS,
  PATH_OUTCOMES,
  PATH_OUTCOME_RETENTION_MS,
  PATH_OUTCOME_WINDOW_MS,
  migrateAgentqLog,
  SCHEMA,
};
