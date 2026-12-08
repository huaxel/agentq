'use strict';
/**
 * Knowledge factory store — artifact loading and the derived index.
 *
 * The store is a directory of JSON artifacts plus an append-only event log.
 * Every view (index.json, rendered tables, prompt blocks) is derived from
 * those two things and is never hand-edited.
 *
 * Artifact kinds:
 *   skills      procedures, the only kind an agent executes
 *   facts       durable domain knowledge, bitemporal
 *   pointers    where live data lives; never a copy of the data
 *   deviations  a user, team, or client override of a standard
 *   rubrics     what a reviewer checks; doubles as an eval rubric
 */

const fs = require('node:fs');
const path = require('node:path');

const KIND_DIRS = {
  skills: 'skill',
  facts: 'fact',
  pointers: 'pointer',
  deviations: 'deviation',
  rubrics: 'rubric',
};

/** Artifact ids are kebab-case with no dots; anything with a dot is an external source. */
const ARTIFACT_ID = /^[a-z0-9][a-z0-9-]*$/;

function isArtifactId(ref) {
  return ARTIFACT_ID.test(String(ref));
}

/** Every artifact id or external source this artifact depends on. */
function refsOf(data) {
  const out = new Set();
  for (const dep of data.depends_on || []) out.add(String(dep));
  for (const item of data.inputs || []) {
    if (item && item.source) out.add(String(item.source));
  }
  for (const ref of data.source_refs || []) out.add(String(ref));
  if (data.source) out.add(String(data.source));
  const over = data.overrides;
  if (over) {
    for (const one of Array.isArray(over) ? over : [over]) out.add(String(one));
  }
  for (const prior of data.supersedes || []) out.add(String(prior));
  if (data.superseded_by) out.add(String(data.superseded_by));
  return [...out].sort();
}

function loadStore(root) {
  const artifacts = new Map();
  const errors = [];
  for (const [dirName, kind] of Object.entries(KIND_DIRS)) {
    const folder = path.join(root, 'artifacts', dirName);
    if (!fs.existsSync(folder)) continue;
    for (const name of fs.readdirSync(folder).sort()) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(folder, name);
      let data;
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        errors.push(dirName + '/' + name + ': parse error: ' + err.message);
        continue;
      }
      const id = String(data.id || path.basename(name, '.json'));
      if (artifacts.has(id)) {
        errors.push('duplicate id ' + id + ' (' + dirName + '/' + name + ')');
        continue;
      }
      artifacts.set(id, { kind, id, file, data });
    }
  }
  return { root, artifacts, errors };
}

function ofKind(store, kind) {
  return [...store.artifacts.values()].filter((a) => a.kind === kind);
}

function getArtifact(store, id) {
  return store.artifacts.get(id) || null;
}

/** source or artifact id -> artifact ids that depend on it. */
function sourceMap(store) {
  const out = new Map();
  for (const artifact of store.artifacts.values()) {
    for (const ref of refsOf(artifact.data)) {
      if (!out.has(ref)) out.set(ref, []);
      out.get(ref).push(artifact.id);
    }
  }
  for (const [key, ids] of out) out.set(key, [...new Set(ids)].sort());
  return out;
}

/** artifact id -> frozen eval cases. */
function loadEvalCases(store) {
  const out = new Map();
  const folder = path.join(store.root, 'evals');
  if (!fs.existsSync(folder)) return out;
  for (const name of fs.readdirSync(folder).sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(folder, name);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      store.errors.push('evals/' + name + ': parse error: ' + err.message);
      continue;
    }
    const id = String(data.artifact || path.basename(name, '.json'));
    out.set(id, Array.isArray(data.cases) ? data.cases : []);
  }
  return out;
}

function writeIndex(store, target) {
  const out = target || path.join(store.root, 'index.json');
  const artifacts = {};
  for (const artifact of [...store.artifacts.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    artifacts[artifact.id] = {
      kind: artifact.kind,
      owner: String(artifact.data.owner || ''),
      refs: refsOf(artifact.data),
      path: path.relative(store.root, artifact.file),
    };
  }
  fs.writeFileSync(out, JSON.stringify({ artifacts, load_errors: store.errors }, null, 2) + '\n');
  return out;
}

module.exports = {
  KIND_DIRS,
  getArtifact,
  isArtifactId,
  loadEvalCases,
  loadStore,
  ofKind,
  refsOf,
  sourceMap,
  writeIndex,
};
