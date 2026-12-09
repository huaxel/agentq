'use strict';

/**
 * Orchestrator usage queries — the usage rows the queue records per task and
 * the provider/total rollups the status and dashboard views read.
 */

const { nowIso } = require('./db-helpers.js');

function recordUsage(db, { taskId, provider, model, inputTokens, outputTokens, cacheTokens, cost }) {
  db.prepare(`
    INSERT INTO usage_records (task_id, provider, model, input_tokens, output_tokens, cache_tokens, cost, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(taskId, provider || null, model || null, inputTokens || 0, outputTokens || 0, cacheTokens || 0, cost || 0, nowIso());
}

function getUsageByTask(db, taskId) {
  return db.prepare('SELECT * FROM usage_records WHERE task_id = ? ORDER BY created_at DESC').all(taskId);
}

function getUsageByProvider(db, provider, days = 7) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  return db.prepare(
    `SELECT provider, model, SUM(input_tokens) as total_input,
            SUM(output_tokens) as total_output,
            SUM(cost) as total_cost
     FROM usage_records WHERE provider = ? AND created_at >= ?
     GROUP BY provider, model`,
  ).all(provider, cutoff);
}

function getTotalUsage(db, days = 7) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  return db.prepare(
    `SELECT SUM(cost) as total_cost,
            SUM(input_tokens) as total_input,
            SUM(output_tokens) as total_output
     FROM usage_records WHERE created_at >= ?`,
  ).get(cutoff);
}

module.exports = {
  recordUsage,
  getUsageByTask,
  getUsageByProvider,
  getTotalUsage,
};
