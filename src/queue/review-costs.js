'use strict';

const { openQueueDbReadOnly } = require('./task-detail.js');

// A review is task-level, not attempt-level. Classify before aggregating so
// repeated reviews, requeues and usage imports cannot multiply spend.
function reviewCosts(dbPath) {
  const db = openQueueDbReadOnly(dbPath);
  try {
    return queryReviewCosts(db);
  } finally {
    db.close();
  }
}

function queryReviewCosts(db) {
  const groups = db.prepare(`
    WITH reviewed AS (
      SELECT *, count(*) OVER (PARTITION BY task_id) AS reviews_per_task FROM reviews
    ), usage AS (
      SELECT task_id, count(*) AS entries, min(cost) AS cost FROM usage_records GROUP BY task_id
    ), classified AS (
      SELECT r.model, r.tier, t.repo, r.verdict, u.cost, CASE
        WHEN t.id IS NULL THEN 'no_linked_task'
        WHEN r.reviews_per_task != 1 THEN 'multiple_reviews'
        WHEN t.attempts != 1 OR EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event='requeued') THEN 'ambiguous_attempt'
        WHEN u.entries IS NULL THEN 'no_usage'
        WHEN u.entries != 1 THEN 'multiple_usage_rows'
        WHEN typeof(u.cost) NOT IN ('real','integer') OR NOT (u.cost > 0 AND u.cost < 1e999) THEN 'unpriced'
      END AS reason
      FROM reviewed r LEFT JOIN tasks t ON t.id=r.task_id LEFT JOIN usage u ON u.task_id=t.id
    ), cost_groups AS (
      SELECT reason, CASE WHEN reason IS NULL THEN model END AS reviewedModel,
        CASE WHEN reason IS NULL THEN tier END AS reviewedTier,
        CASE WHEN reason IS NULL THEN repo END AS reviewedRepo,
        count(*) AS n, sum(verdict='accepted') AS accepted, sum(cost) AS dollars
      FROM classified GROUP BY reason, reviewedModel, reviewedTier, reviewedRepo
    ), coverage AS (
      SELECT status, count(*) AS finished,
        count(link.task_id) AS linked
      FROM tasks LEFT JOIN (SELECT DISTINCT task_id FROM reviews WHERE task_id IS NOT NULL) link
        ON link.task_id = tasks.id
      WHERE status IN ('succeeded', 'failed') GROUP BY status
    )
    SELECT cost_groups.*, NULL AS outcome, NULL AS finished, NULL AS linked FROM cost_groups
    UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, status, finished, linked FROM coverage
    ORDER BY reviewedModel, reviewedTier, reviewedRepo
  `).all();
  const rows = [];
  const excludedReviews = {};
  const coverage = { succeeded: { finished: 0, reviewed: 0 }, failed: { finished: 0, reviewed: 0 } };
  for (const group of groups) {
    if (group.outcome) {
      coverage[group.outcome] = { finished: group.finished, reviewed: group.linked };
      continue;
    }
    if (group.reason) excludedReviews[group.reason] = group.n;
    else rows.push({ model: group.reviewedModel, tier: group.reviewedTier, repo: group.reviewedRepo,
      tasks: group.n, accepted: group.accepted, recordedUsd: group.dollars,
      usdPerAccepted: group.accepted ? group.dollars / group.accepted : null });
  }
  return { rows, excludedReviews, coverage };
}

module.exports = { reviewCosts, queryReviewCosts };
