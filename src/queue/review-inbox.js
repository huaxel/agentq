'use strict';

const { openQueueDbReadOnly } = require('./task-detail.js');

function queryReviewInbox(db, limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('--limit must be an integer from 1 to 100');
  }
  // Off-queue reviews have NULL task_id: exclude those from NOT IN or
  // a single standalone verdict would make the whole inbox disappear.
  return db.prepare(`
    SELECT id, status, repo, finished_at FROM tasks
    WHERE status IN ('succeeded', 'failed')
      AND id NOT IN (SELECT task_id FROM reviews WHERE task_id IS NOT NULL)
    ORDER BY finished_at ASC NULLS LAST, id ASC LIMIT ?
  `).all(limit);
}

function reviewInbox(dbPath, limit) {
  const db = openQueueDbReadOnly(dbPath);
  try {
    return queryReviewInbox(db, limit);
  } finally {
    db.close();
  }
}

module.exports = { reviewInbox, queryReviewInbox };
