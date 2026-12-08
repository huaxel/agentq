'use strict';
/**
 * Retention sweeps — a withdrawn source must not leave knowledge stranded.
 * The sweep classifies, tombstones only the mechanical half, and keeps the record.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const retention = require('../src/knowledge/retention.js');
const history = require('../src/knowledge/history.js');
const events = require('../src/knowledge/events.js');
const { detect } = require('../src/knowledge/detect.js');

const SOURCE = 'doc:policy-v4';

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-retention-'));
  const files = {
    'artifacts/facts/definition.json': {
      id: 'definition',
      owner: 'finance',
      key: 'arr-definition',
      scope: 'enterprise',
      statement: 'ARR is MRR times twelve',
      valid_from: '2026-01-01',
      recorded_at: '2026-01-02',
      source_refs: [SOURCE],
    },
    'artifacts/pointers/ledger.json': {
      id: 'ledger',
      owner: 'data-platform',
      target: 'bigquery.billing.ledger',
      access_method: 'bigquery client',
      semantics: 'daily ledger',
      ttl_days: 7,
      retrieved_at: '2026-11-18',
      source: SOURCE,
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
      trigger: 'build the monthly revenue report',
      does_not_apply: ['ad hoc'],
      oracle: 'deterministic',
      definition_of_done: 'total reconciles to the ledger',
      stop_conditions: ['drift'],
      depends_on: ['override'],
      steps: [{ action: 'build', verify: 'reconciles' }],
      verified_at: '2026-11-20',
    },
  };
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

function byId(plan, id) {
  return plan.entries.find((entry) => entry.id === id);
}

test('a sweep classifies direct facts as mechanical and everything else as human work', () => {
  const store = makeStore();
  const plan = retention.sweep(store, SOURCE);
  assert.equal(byId(plan, 'definition').action, 'tombstone');
  assert.equal(byId(plan, 'ledger').action, 'human');
  assert.equal(byId(plan, 'ledger').relation, 'direct');
  assert.equal(byId(plan, 'override').relation, 'transitive');
  assert.equal(byId(plan, 'override').action, 'human');
  assert.equal(byId(plan, 'report').relation, 'transitive');
});

test('a sweep names the reason a human is needed for each kind', () => {
  const store = makeStore();
  const plan = retention.sweep(store, SOURCE);
  assert.match(byId(plan, 'ledger').why, /re-resolve/);
  assert.match(byId(plan, 'report').why, /justification is now broken/);
});

test('an unknown ref sweeps clean instead of guessing', () => {
  const store = makeStore();
  const plan = retention.sweep(store, 'doc:nothing-references-this');
  assert.equal(plan.clean, true);
  assert.deepEqual(plan.tombstone, []);
});

test('a dry run changes nothing on disk', () => {
  const store = makeStore();
  const file = path.join(store.root, 'artifacts', 'facts', 'definition.json');
  const before = fs.readFileSync(file, 'utf8');
  retention.sweep(store, SOURCE);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('apply tombstones only the direct fact and records why', () => {
  const store = makeStore();
  const outcome = retention.applySweep(store, SOURCE, { note: 'policy withdrawn' });
  assert.deepEqual(outcome.tombstoned, ['definition']);

  const data = loadStore(store.root).artifacts.get('definition').data;
  assert.equal(data.tombstoned, true);
  assert.equal(data.tombstone_reason, 'retention');
  assert.match(data.tombstone_note, /policy withdrawn/);

  const ledger = loadStore(store.root).artifacts.get('ledger').data;
  assert.equal(ledger.tombstoned, undefined, 'a pointer must not be tombstoned by a sweep');
});

test('a second apply does no further damage', () => {
  const store = makeStore();
  retention.applySweep(store, SOURCE);
  const reloaded = loadStore(store.root);
  const second = retention.applySweep(reloaded, SOURCE, {});
  assert.deepEqual(second.tombstoned, []);
  const tombstones = events.read(reloaded.root).filter((event) => event.type === 'tombstone');
  assert.equal(tombstones.length, 1);
});

test('direct dependents of a withdrawn source are reported, and the wider set is on demand', () => {
  const store = makeStore();
  retention.applySweep(store, SOURCE);
  const reloaded = loadStore(store.root);

  // detect stays precise: it flags artifacts whose own reference died, so a
  // single tombstone does not produce a wall of findings.
  const flags = detect(reloaded, { today: '2026-11-23' }).filter((f) => f.code === 'depends_on_dead');
  assert.deepEqual(flags.map((f) => f.id), ['override']);

  // The transitive set is a question, answered by lineage when you ask it.
  const { impact } = require('../src/knowledge/lineage.js');
  assert.deepEqual(impact(reloaded, 'definition'), ['override', 'report']);
});

test('the record survives, so a past decision stays explicable', () => {
  const store = makeStore();
  retention.applySweep(store, SOURCE);
  const reloaded = loadStore(store.root);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-06-01').map((f) => f.id), ['definition']);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-12-31'), []);
});

test('the sweep itself is in the audit log', () => {
  const store = makeStore();
  retention.applySweep(store, SOURCE, { actor: 'compliance' });
  const sweep = events.read(store.root).find((event) => event.type === 'retention_sweep');
  assert.equal(sweep.ref, SOURCE);
  assert.equal(sweep.tombstoned, 1);
  assert.equal(sweep.remaining, 3);
  assert.equal(sweep.actor, 'compliance');
});
