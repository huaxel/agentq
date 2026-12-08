'use strict';
/**
 * Cheap deterministic detectors.
 *
 * These run frequently and cost almost nothing. They exist so the expensive
 * curator is triggered by a real observation rather than by a cron tick or by
 * a tool call the agent might have skipped.
 *
 * Nothing here calls a model. If a detector needs a model to work, it is a
 * curator job, not a detector.
 */

const { loadEvalCases, ofKind, refsOf } = require('./store.js');
const { lastRetrieval } = require('./events.js');

const DAY_MS = 24 * 60 * 60 * 1000;

function ageInDays(iso, now) {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return Math.floor((now - then) / DAY_MS);
}

function daysSince(iso, today) {
  if (!iso) return null;
  const then = Date.parse(iso + 'T00:00:00Z');
  if (Number.isNaN(then)) return null;
  const now = Date.parse((today || iso) + 'T00:00:00Z');
  return Math.floor((now - then) / DAY_MS);
}

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(text) {
  return new Set(normalize(text).split(' ').filter((w) => w.length > 2));
}

function jaccard(a, b) {
  const left = tokenSet(a);
  const right = tokenSet(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function stalePointers(store, options, now) {
  const out = [];
  for (const artifact of ofKind(store, 'pointer')) {
    const ttl = artifact.data.ttl_days;
    const age = daysSince(artifact.data.retrieved_at, options.today);
    if (!Number.isInteger(ttl) || age === null) continue;
    if (age > ttl) {
      out.push({
        code: 'stale_pointer',
        severity: 'error',
        id: artifact.id,
        detail: 'age ' + age + 'd exceeds ttl ' + ttl + 'd',
        fix: 're-resolve the pointer, then refresh semantics; do not extend the ttl blindly',
      });
    }
  }
  return out;
}

function unverifiedSkills(store, options, now) {
  const out = [];
  const sla = options.verifySlaDays || 90;
  for (const artifact of ofKind(store, 'skill')) {
    const verified = artifact.data.verified_at || (artifact.data.provenance || {}).verified_at;
    const age = daysSince(verified, options.today);
    if (age === null) {
      out.push({
        code: 'unverified_skill',
        severity: 'warn',
        id: artifact.id,
        detail: 'no verified_at',
        fix: 'set verified_at when the frozen cases next pass',
      });
      continue;
    }
    if (age > sla) {
      out.push({
        code: 'unverified_skill',
        severity: 'warn',
        id: artifact.id,
        detail: 'verified ' + age + 'd ago, sla ' + sla + 'd',
        fix: 're-run the frozen cases, then bump verified_at',
      });
    }
  }
  return out;
}

function ambiguousTriggers(store) {
  const out = [];
  const byTrigger = new Map();
  for (const artifact of ofKind(store, 'skill')) {
    const trigger = normalize(artifact.data.trigger);
    if (!trigger) continue;
    if (!byTrigger.has(trigger)) byTrigger.set(trigger, []);
    byTrigger.get(trigger).push(artifact.id);
  }
  for (const [trigger, ids] of byTrigger) {
    if (ids.length > 1) {
      out.push({
        code: 'ambiguous_trigger',
        severity: 'error',
        id: ids.join(','),
        detail: 'identical trigger: ' + JSON.stringify(trigger),
        fix: 'canonicalize into one skill, or separate them with does_not_apply',
      });
    }
  }
  return out;
}

function contradictions(store) {
  const out = [];
  const byKey = new Map();
  for (const artifact of ofKind(store, 'fact')) {
    if (artifact.data.tombstoned) continue;
    const key = normalize(artifact.data.key || artifact.data.statement);
    const scope = normalize(artifact.data.scope);
    const composite = key + '|' + scope;
    if (!byKey.has(composite)) byKey.set(composite, []);
    byKey.get(composite).push(artifact);
  }
  for (const [composite, facts] of byKey) {
    if (facts.length < 2) continue;
    const statements = new Set(facts.map((f) => normalize(f.data.statement)));
    if (statements.size > 1) {
      out.push({
        code: 'contradiction',
        severity: 'error',
        id: facts.map((f) => f.id).join(','),
        detail: 'same key and scope with different statements: ' + composite,
        fix: 'supersede one with a tombstone; do not leave both authoritative',
      });
    }
  }
  return out;
}

function nearDuplicates(store, threshold) {
  const limit = threshold || 0.7;
  const out = [];
  const items = [...store.artifacts.values()];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (a.kind !== b.kind) continue;
      if ((a.data.supersedes || []).includes(b.id) || (b.data.supersedes || []).includes(a.id)) continue;
      if (a.data.superseded_by === b.id || b.data.superseded_by === a.id) continue;
      const score = jaccard(
        (a.data.trigger || '') + ' ' + (a.data.statement || '') + ' ' + (a.data.id || ''),
        (b.data.trigger || '') + ' ' + (b.data.statement || '') + ' ' + (b.data.id || ''),
      );
      if (score >= limit) {
        out.push({
          code: 'near_duplicate',
          severity: 'warn',
          id: a.id + ',' + b.id,
          detail: a.kind + ' pair similarity ' + score.toFixed(2),
          fix: 'merge into a canonical artifact; duplicates drift apart and then contradict',
        });
      }
    }
  }
  return out;
}

function deadKnowledge(store, options, now) {
  const out = [];
  const windowDays = options.deadAfterDays || 30;
  const retrievals = lastRetrieval(store.root);
  for (const artifact of store.artifacts.values()) {
    if (artifact.kind !== 'skill') continue;
    const last = retrievals.get(artifact.id);
    if (!last) {
      out.push({
        code: 'never_retrieved',
        severity: 'warn',
        id: artifact.id,
        detail: 'no retrieval events recorded',
        fix: 'either the trigger is wrong or the skill is dead weight; decide which',
      });
      continue;
    }
    const age = ageInDays(last, now);
    if (age !== null && age > windowDays) {
      out.push({
        code: 'dead_knowledge',
        severity: 'warn',
        id: artifact.id,
        detail: 'last retrieved ' + age + 'd ago',
        fix: 'sunset review: should this still exist?',
      });
    }
  }
  return out;
}

/** An artifact that still points at a superseded or tombstoned fact is now wrong. */
function dependsOnDead(store) {
  const out = [];
  for (const artifact of store.artifacts.values()) {
    const supersedes = new Set(artifact.data.supersedes || []);
    for (const ref of refsOf(artifact.data)) {
      if (supersedes.has(ref) || artifact.data.superseded_by === ref) continue;
      const target = store.artifacts.get(ref);
      if (!target || target.kind !== 'fact' || !target.data.tombstoned) continue;
      out.push({
        code: 'depends_on_dead',
        severity: 'error',
        id: artifact.id,
        detail: 'depends on ' + (target.data.tombstone_reason || 'tombstoned') + ' fact: ' + ref,
        fix: 'repoint at the live entry, then re-verify; a dead dependency is invisible until it is wrong',
      });
    }
  }
  return out;
}

function unguardedSkills(store, cases) {
  const out = [];
  for (const artifact of ofKind(store, 'skill')) {
    if ((cases.get(artifact.id) || []).length === 0) {
      out.push({
        code: 'unguarded_skill',
        severity: 'warn',
        id: artifact.id,
        detail: 'no frozen cases',
        fix: 'harvest cases from past corrections; an unverified skill cannot earn autonomy',
      });
    }
  }
  return out;
}

function integrityFindings(store) {
  return [...ambiguousTriggers(store), ...contradictions(store), ...dependsOnDead(store)];
}

function detect(store, options) {
  const opts = options || {};
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const now = Date.parse(today + 'T00:00:00Z');
  const cases = loadEvalCases(store);
  return [
    ...stalePointers(store, opts, now),
    ...unverifiedSkills(store, opts, now),
    ...integrityFindings(store),
    ...nearDuplicates(store, opts.duplicateThreshold),
    ...deadKnowledge(store, opts, now),
    ...unguardedSkills(store, cases),
  ];
}

module.exports = { detect, integrityFindings, jaccard, normalize };
