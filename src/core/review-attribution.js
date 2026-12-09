'use strict';

const { storedTier } = require('./auto-model.js');
const { REVIEW_TIERS } = require('./track-record.js');

/**
 * Statuses a task may be reviewed in.
 *
 * The queue has no `done`: a finished success is `succeeded` and a finished
 * failure is `failed`. Anything still pending, running, unverified or rejected
 * has no outcome to review yet, so the review is refused rather than recorded
 * against work nobody has seen.
 */
const REVIEWABLE_STATUSES = ['succeeded', 'failed'];

/** Tier assumed when neither the argument nor the dispatch event names one. */
const DEFAULT_REVIEW_TIER = 'medium';

/**
 * The model and tier from the most recent `model-chosen` event.
 *
 * The payload is stored as JSON text; an unreadable or absent payload simply
 * contributes nothing, so the caller falls back to the task row.
 *
 * @param {Array<Record<string, any>>|null|undefined} events oldest first
 * @returns {{ model: string|null, tier: string|null }}
 */
function latestModelChoice(events) {
  const rows = Array.isArray(events) ? events : [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.event !== 'model-chosen') continue;
    let payload = row.payload;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        payload = null;
      }
    }
    if (!payload || typeof payload !== 'object') return { model: null, tier: null };
    return {
      model: typeof payload.model === 'string' && payload.model ? payload.model : null,
      tier: typeof payload.tier === 'string' && REVIEW_TIERS.includes(payload.tier) ? payload.tier : null,
    };
  }
  return { model: null, tier: null };
}

function concreteModel(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id !== 'auto' ? id : null;
}

function reviewAttribution(task, events, requestedTier) {
  const chosen = latestModelChoice(events);
  const model = concreteModel(chosen.model) ?? concreteModel(task.model);
  if (!model) throw new Error(`task ${task.id} has no recorded model: nothing to attribute the review to`);
  return { model, tier: requestedTier ?? chosen.tier ?? storedTier(task) ?? DEFAULT_REVIEW_TIER };
}

module.exports = { REVIEWABLE_STATUSES, DEFAULT_REVIEW_TIER, latestModelChoice, reviewAttribution };
