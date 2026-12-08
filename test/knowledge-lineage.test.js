'use strict';
/**
 * Lineage — the change-impact question: if a source changes, what breaks and
 * which evals must run before the change lands.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadEvalCases, loadStore } = require('../src/knowledge/store.js');
const { dependencies, impact, impactReport, sources } = require('../src/knowledge/lineage.js');

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-lineage-'));
  const files = {
    'artifacts/facts/definition.json': {
      id: 'definition',
      owner: 'finance',
      key: 'k',
      statement: 'the definition',
      valid_from: '2026-01-01',
      recorded_at: '2026-01-02',
      source_refs: ['doc:policy'],
    },
    'artifacts/deviations/override.json': {
      id: 'override',
      owner: 'finance-emea',
      scope: 'team',
      overrides: ['definition'],
      reason: 'fiscal offset approved by the controller',
    },
    'artifacts/skills/report.json': {
      id: 'report',
      owner: 'finance-ops',
      trigger: 'monthly report',
      does_not_apply: ['ad hoc'],
      oracle: 'deterministic',
      definition_of_done: 'reconciles to the ledger within 0.5 percent',
      stop_conditions: ['drift above tolerance'],
      depends_on: ['override'],
      steps: [{ action: 'build', verify: 'reconciles' }],
    },
    'evals/report.json': { artifact: 'report', cases: [{ id: 'c', command: 'true' }] },
  };
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

test('impact walks through a deviation to the skill that consumes it', () => {
  const store = makeStore();
  assert.deepEqual(impact(store, 'definition'), ['override', 'report']);
});

test('impact reports an unguarded dependent when the affected skill has no cases', () => {
  const store = makeStore();
  const cases = new Map();
  const report = impactReport(store, 'definition', cases);
  assert.deepEqual(report.evals, []);
  assert.deepEqual(report.unguarded, ['report']);
});

test('impact names the evals that must run when cases exist', () => {
  const store = makeStore();
  const report = impactReport(store, 'definition', loadEvalCases(store));
  assert.deepEqual(report.evals, ['report']);
  assert.deepEqual(report.unguarded, []);
});

test('unknown references have no dependents rather than throwing', () => {
  const store = makeStore();
  assert.deepEqual(impact(store, 'nobody-uses-this'), []);
});

test('sources lists external refs only, with their dependents', () => {
  const store = makeStore();
  const listed = sources(store);
  const refs = listed.map((entry) => entry.ref);
  assert.ok(refs.includes('doc:policy'));
  assert.ok(!refs.includes('definition'));
});

test('dependencies distinguishes artifact kinds from external sources', () => {
  const store = makeStore();
  const deps = dependencies(store, 'report');
  assert.deepEqual(deps, [{ ref: 'override', kind: 'deviation' }]);
});
