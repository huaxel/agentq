'use strict';
/**
 * Lineage — which artifacts depend on a source, and what a change touches.
 *
 * This is the piece that makes maintenance affordable. Without it the only
 * honest policy is "re-verify everything", which in practice means nothing
 * gets re-verified.
 */

const { refsOf, sourceMap } = require('./store.js');

/** Artifact ids that transitively depend on `ref` (a source or an artifact id). */
function impact(store, ref) {
  const reverse = sourceMap(store);
  const seen = new Set();
  const frontier = [ref];
  while (frontier.length > 0) {
    const current = frontier.pop();
    for (const dependent of reverse.get(current) || []) {
      if (!seen.has(dependent)) {
        seen.add(dependent);
        frontier.push(dependent);
      }
    }
  }
  return [...seen].sort();
}

/** Direct dependents only, for display. */
function directDependents(store, ref) {
  return sourceMap(store).get(ref) || [];
}

/** External sources the store depends on, with their dependents. */
function sources(store) {
  const out = [];
  for (const [ref, dependents] of sourceMap(store)) {
    if (!store.artifacts.has(ref)) out.push({ ref, dependents });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref));
}

/** Impact set with the eval cases that must run before the change lands. */
function impactReport(store, ref, cases) {
  const affected = impact(store, ref);
  const direct = new Set(directDependents(store, ref));
  return {
    ref,
    direct: affected.filter((id) => direct.has(id)),
    transitive: affected.filter((id) => !direct.has(id)),
    evals: affected.filter((id) => (cases.get(id) || []).length > 0),
    unguarded: affected.filter((id) => {
      const artifact = store.artifacts.get(id);
      return artifact && artifact.kind === 'skill' && (cases.get(id) || []).length === 0;
    }),
  };
}

/** Full dependency list of one artifact, for review. */
function dependencies(store, id) {
  const artifact = store.artifacts.get(id);
  if (!artifact) return [];
  return refsOf(artifact.data).map((ref) => ({
    ref,
    kind: store.artifacts.has(ref) ? store.artifacts.get(ref).kind : 'source',
  }));
}

module.exports = { dependencies, directDependents, impact, impactReport, sources };
