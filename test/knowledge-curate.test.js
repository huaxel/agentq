'use strict';
/**
 * Curator planning — routing, dedupe against open work, and the watermark that
 * stops a background agent from recomputing when nothing new arrived.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const curate = require('../src/knowledge/curate.js');
const curator = require('../src/knowledge/curator.js');
const events = require('../src/knowledge/events.js');

function makeStore(options) {
  const opts = options || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-curate-'));
  const files = {};

  if (opts.pointer) {
    files['artifacts/pointers/rev.json'] = {
      id: 'rev',
      owner: 'data-platform',
      access_method: 'bigquery client',
      semantics: 'daily revenue table',
      ttl_days: 7,
      retrieved_at: '2026-11-01',
    };
  }

  if (opts.skill) {
    files['artifacts/skills/report.json'] = Object.assign(
      {
        id: 'report',
        version: 1,
        owner: 'finance-ops',
        trigger: 'build the monthly revenue report',
        does_not_apply: ['ad hoc questions'],
        oracle: 'deterministic',
        definition_of_done: 'total reconciles to the ledger',
        stop_conditions: ['drift above tolerance'],
        steps: [{ action: 'build', verify: 'reconciles' }],
        verified_at: '2026-01-01',
      },
      opts.skill,
    );
    if (opts.case) files['evals/report.json'] = { artifact: 'report', cases: [opts.case] };
  }

  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

test('a stale pointer is routed to its owner and needs live data', () => {
  const store = makeStore({ pointer: true });
  const result = curate.plan(store, { today: '2026-12-01' });
  assert.equal(result.items.length, 1);
  const [item] = result.items;
  assert.equal(item.code, 'stale_pointer');
  assert.equal(item.needs, 'live-data');
  assert.equal(item.owner, 'data-platform');
  assert.equal(item.cause, 'wrong');
});

test('a clean store plans nothing and says so with a stable fingerprint', () => {
  const store = makeStore({ pointer: true });
  const result = curate.plan(store, { today: '2026-11-05' });
  assert.deepEqual(result.items, []);
  assert.equal(result.fingerprint, curate.fingerprint([]));
});

test('opening a gap suppresses the item but keeps the watermark stable', () => {
  const store = makeStore({ pointer: true });
  const first = curate.plan(store, { today: '2026-12-01' });
  assert.equal(first.items.length, 1);
  curate.openGaps(store, first.items);
  curate.recordPlan(store, first, 1);

  const second = curate.plan(store, { today: '2026-12-01' });
  assert.deepEqual(second.items, []);
  assert.equal(second.suppressed.length, 1);
  assert.equal(second.fingerprint, first.fingerprint);
  assert.equal(second.unchanged, true);
  assert.equal(second.gated, true);
});

test('an explicit action flag overrides the watermark gate', () => {
  const store = makeStore({ pointer: true });
  const first = curate.plan(store, { today: '2026-12-01' });
  curate.recordPlan(store, first, 0);
  const second = curate.plan(store, { today: '2026-12-01', action: true });
  assert.equal(second.unchanged, true);
  assert.equal(second.gated, false);
});

test('gaps are addressed to a person and skip mechanical items', () => {
  const store = makeStore({ pointer: true, skill: true, case: { id: 'c', command: 'true' } });
  const result = curate.plan(store, { today: '2026-12-01' });
  const opened = curate.openGaps(store, result.items);
  const queue = events.gaps(store.root);
  assert.equal(queue.length, opened.length);
  for (const gap of queue) assert.notEqual(gap.addressed_to, 'unassigned');
  assert.ok(!queue.some((gap) => gap.key.startsWith('unverified_skill')));
});

test('a passing verification refreshes provenance and nothing else', () => {
  const store = makeStore({ skill: {}, case: { id: 'c', command: 'true' } });
  const result = curate.plan(store, { today: '2026-11-23' });
  assert.ok(result.items.some((item) => item.needs === 'mechanical'));

  const outcome = curate.proposeMechanical(store, result.items, { today: '2026-11-23' });
  assert.equal(outcome.created.length, 1);
  const [proposal] = curator.listProposals(store);
  assert.deepEqual(curator.touchedFields(proposal), ['provenance']);
  assert.equal(proposal.patch.provenance.verified_at, '2026-11-23');
});

test('a failing verification is not refreshed mechanically', () => {
  const store = makeStore({ skill: {}, case: { id: 'c', command: 'exit 1', expect_exit: 0 } });
  const result = curate.plan(store, { today: '2026-11-23' });
  const outcome = curate.proposeMechanical(store, result.items, { today: '2026-11-23' });
  assert.equal(outcome.created.length, 0);
  assert.match(outcome.refused[0].reason, /frozen cases fail/);
});

test('a skill with no cases cannot justify a verification refresh', () => {
  const store = makeStore({ skill: {} });
  const result = curate.plan(store, { today: '2026-11-23' });
  const outcome = curate.proposeMechanical(store, result.items, { today: '2026-11-23' });
  assert.equal(outcome.created.length, 0);
  assert.match(outcome.refused[0].reason, /no frozen cases/);
});

test('every detector code has a playbook entry, so no finding is silently dropped', () => {
  const store = makeStore({ pointer: true, skill: {} });
  const extra = {
    'artifacts/skills/twin.json': {
      id: 'twin',
      owner: 'finance-ops',
      trigger: 'build the monthly revenue report',
      does_not_apply: ['ad hoc questions'],
      oracle: 'deterministic',
      definition_of_done: 'total reconciles to the ledger',
      stop_conditions: ['drift above tolerance'],
      steps: [{ action: 'build', verify: 'reconciles' }],
      verified_at: '2026-01-01',
    },
  };
  for (const [rel, data] of Object.entries(extra)) {
    const file = path.join(store.root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  const reloaded = loadStore(store.root);
  const { detect } = require('../src/knowledge/detect.js');
  const findings = detect(reloaded, { today: '2026-12-01' });
  assert.ok(findings.length > 0);
  for (const finding of findings) {
    assert.ok(curate.PLAYBOOK[finding.code], 'no playbook entry for ' + finding.code);
  }
});
