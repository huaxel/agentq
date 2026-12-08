'use strict';
/**
 * Retention sweeps.
 *
 * When a source goes away (a document is deleted, a contract ends, a source
 * window closes), everything derived from it inherits that loss of rights. The
 * dangerous outcome is silent survival: the source is gone, the fact lives on,
 * and nobody can say where it came from.
 *
 * A sweep never deletes knowledge. It classifies every artifact that derived
 * from the ref into what a machine may do and what needs a person:
 *
 *   fact     tombstoned mechanically, with a reason, record kept
 *   pointer  re-resolved or retired by a human; a stale pointer is a future lie
 *   skill    re-derived from a surviving source, or retired
 *   rubric   re-derived; a check with no basis is an arbitrary rule
 *   deviation override re-justified, or dropped
 *
 * Transitive dependents are reported but never touched: their justification is
 * now broken, and repairing that is judgment.
 */

const events = require('./events.js');
const { impact } = require('./lineage.js');
const { refsOf } = require('./store.js');
const history = require('./history.js');

const HUMAN_REASON = {
  pointer: 're-resolve against a surviving source, or retire the pointer',
  skill: 're-derive the procedure from a surviving source, or retire it',
  rubric: 're-derive the check, or drop it; a check with no basis is an arbitrary rule',
  deviation: 're-justify the override, or drop it',
  fact: 'transitively derived; check whether it still holds on its own',
};

/** Classify everything derived from `ref` without changing anything. */
function sweep(store, ref) {
  const direct = [...store.artifacts.values()].filter(
    (artifact) => artifact.id !== ref && refsOf(artifact.data).includes(ref),
  );
  const directIds = new Set(direct.map((artifact) => artifact.id));
  const transitive = impact(store, ref)
    .filter((id) => !directIds.has(id))
    .map((id) => store.artifacts.get(id))
    .filter(Boolean);

  const entries = [];
  for (const artifact of direct) {
    const mechanical = artifact.kind === 'fact' && !artifact.data.tombstoned;
    entries.push({
      id: artifact.id,
      kind: artifact.kind,
      relation: 'direct',
      action: mechanical ? 'tombstone' : 'human',
      why: mechanical ? 'derived directly from the removed source' : HUMAN_REASON[artifact.kind] || 'review',
      alreadyGone: Boolean(artifact.data.tombstoned),
    });
  }
  for (const artifact of transitive) {
    entries.push({
      id: artifact.id,
      kind: artifact.kind,
      relation: 'transitive',
      action: 'human',
      why: 'derived through a removed source, so its justification is now broken',
      alreadyGone: Boolean(artifact.data.tombstoned),
    });
  }

  return {
    ref,
    entries,
    tombstone: entries.filter((entry) => entry.action === 'tombstone').map((entry) => entry.id),
    human: entries.filter((entry) => entry.action === 'human').map((entry) => entry.id),
    clean: entries.length === 0,
  };
}

/**
 * Apply the mechanical half. Only direct facts are tombstoned, and only once.
 * Everything else is returned as remaining work with its reason attached.
 */
function applySweep(store, ref, options) {
  const opts = options || {};
  const plan = sweep(store, ref);
  const tombstoned = [];
  for (const id of plan.tombstone) {
    history.tombstone(store, id, {
      reason: opts.reason || 'retention',
      note: opts.note || 'source ' + ref + ' withdrawn',
      actor: opts.actor || 'human',
    });
    tombstoned.push(id);
  }
  const remaining = plan.entries.filter((entry) => entry.action === 'human');
  events.append(store.root, 'retention_sweep', {
    actor: opts.actor || 'human',
    ref,
    tombstoned: tombstoned.length,
    remaining: remaining.length,
  });
  return { ref, tombstoned, remaining };
}

module.exports = { HUMAN_REASON, applySweep, sweep };
