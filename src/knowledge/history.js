'use strict';
/**
 * History — supersession, tombstones, and reconstructing what was believed.
 *
 * Forgetting is harder than remembering, and it is the part most knowledge
 * systems skip. Three obligations, all satisfied here:
 *
 *   supersede  a correction is a new entry plus a tombstone, never an overwrite,
 *              because past decisions were made under the old fact
 *   tombstone  a removal carries a reason, so a deletion is explainable later
 *   as-of      answer "what did we believe on this date", which is what an audit
 *              asks and what a post-hoc agent investigation needs
 *
 * Two clocks are tracked: valid_from (when it was true in the world) and
 * recorded_at (when this store came to believe it).
 */

const fs = require('node:fs');

const events = require('./events.js');
const { ofKind } = require('./store.js');

const TOMBSTONE_REASONS = new Set(['wrong', 'superseded', 'retention']);

/** Atomic write: temp file in the same directory, then rename. */
function writeArtifactFile(file, data) {
  const temp = file + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(temp, file);
}

/**
 * Merge over the file as it is on disk, not as it was when the store was loaded.
 * A long-lived process must not clobber an edit made after it read the artifact.
 */
function freshen(artifact) {
  return JSON.parse(fs.readFileSync(artifact.file, 'utf8'));
}

function requireFact(store, id) {
  const artifact = store.artifacts.get(id);
  if (!artifact) throw new Error('unknown artifact: ' + id);
  if (artifact.kind !== 'fact') throw new Error(id + ' is a ' + artifact.kind + ', not a fact');
  return artifact;
}

/**
 * A fact that already carries a tombstone or an outgoing link is retired and
 * cannot take part in a new transition. Verified against the file on disk, not
 * the loaded copy, so a long-lived process cannot reverse a link it has not seen.
 */
function isInactive(record) {
  return Boolean(record.tombstoned) || Boolean(record.superseded_by);
}

/**
 * Mark `oldId` as superseded by `newId`. Both files move, and the event log
 * records when, so as-of queries can tell the two states apart.
 */
function setSupersession(store, oldId, newId, options) {
  const opts = options || {};
  const oldFact = requireFact(store, oldId);
  const newFact = requireFact(store, newId);
  if (oldId === newId) throw new Error('a fact cannot supersede itself');

  const oldRecord = freshen(oldFact);
  const newRecord = freshen(newFact);
  if (isInactive(oldRecord)) throw new Error('cannot supersede inactive source fact: ' + oldId);
  if (isInactive(newRecord)) throw new Error('cannot use inactive replacement fact: ' + newId);

  const oldData = Object.assign({}, oldRecord, {
    tombstoned: true,
    tombstone_reason: 'superseded',
    superseded_by: newId,
  });
  const supersedes = new Set(newRecord.supersedes || []);
  supersedes.add(oldId);
  const newData = Object.assign({}, newRecord, { supersedes: [...supersedes].sort() });

  writeArtifactFile(oldFact.file, oldData);
  writeArtifactFile(newFact.file, newData);

  events.append(store.root, 'supersede', {
    actor: opts.actor || 'curator',
    artifact: oldId,
    superseded_by: newId,
    ts: opts.at,
  });
  return { old: oldData, next: newData };
}

/** Remove a fact from authority without losing the record of it. */
function tombstone(store, id, options) {
  const opts = options || {};
  const reason = opts.reason;
  if (!TOMBSTONE_REASONS.has(reason)) {
    throw new Error('tombstone reason must be one of ' + [...TOMBSTONE_REASONS].join('|'));
  }
  const fact = requireFact(store, id);
  const data = Object.assign({}, freshen(fact), {
    tombstoned: true,
    tombstone_reason: reason,
    tombstone_note: opts.note || null,
  });
  writeArtifactFile(fact.file, data);
  events.append(store.root, 'tombstone', {
    actor: opts.actor || 'curator',
    artifact: id,
    reason,
    note: opts.note || null,
    ts: opts.at,
  });
  return data;
}

function deathTimestamps(store) {
  const dead = new Map();
  for (const event of events.read(store.root)) {
    if (event.type !== 'tombstone' && event.type !== 'supersede') continue;
    if (!event.artifact) continue;
    const previous = dead.get(event.artifact);
    if (!previous || event.ts < previous) dead.set(event.artifact, event.ts);
  }
  return dead;
}

/**
 * Facts about `key` that were live on `date`.
 *
 * A fact counts when it had been recorded, its valid_from had arrived, and it
 * had not yet been tombstoned or superseded at that date. Entries that carry a
 * superseded_by pointer but no recorded supersede event are treated as dead,
 * because the pointer is the stronger statement.
 */
function asOf(store, key, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('date must be YYYY-MM-DD');
  const dead = deathTimestamps(store);
  return ofKind(store, 'fact').filter((fact) => {
    if ((fact.data.key || '') !== key) return false;
    if (!fact.data.recorded_at || fact.data.recorded_at > date) return false;
    if (fact.data.valid_from && fact.data.valid_from > date) return false;
    if (fact.data.superseded_by) {
      const when = dead.get(fact.id);
      return Boolean(when && when.slice(0, 10) > date);
    }
    const when = dead.get(fact.id);
    if (when && when.slice(0, 10) <= date) return false;
    return true;
  });
}

/** Every version of a key, newest last, with how and when each stopped applying. */
function history(store, key) {
  const facts = ofKind(store, 'fact')
    .filter((fact) => (fact.data.key || '') === key)
    .sort((a, b) => String(a.data.recorded_at).localeCompare(String(b.data.recorded_at)));
  const ids = new Set(facts.map((fact) => fact.id));
  const related = events
    .read(store.root)
    .filter((event) => ids.has(event.artifact) && ['tombstone', 'supersede'].includes(event.type));
  return {
    key,
    entries: facts.map((fact) => ({
      id: fact.id,
      statement: fact.data.statement,
      valid_from: fact.data.valid_from,
      recorded_at: fact.data.recorded_at,
      tombstoned: Boolean(fact.data.tombstoned),
      tombstone_reason: fact.data.tombstone_reason || null,
      superseded_by: fact.data.superseded_by || null,
    })),
    events: related,
  };
}

module.exports = {
  TOMBSTONE_REASONS,
  asOf,
  deathTimestamps,
  history,
  setSupersession,
  tombstone,
  writeArtifactFile,
};
