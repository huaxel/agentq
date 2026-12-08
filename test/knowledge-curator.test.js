'use strict';
/**
 * Curator transactions — a proposal is a diff that must be verified before it
 * lands, and autonomy has to be earned by the oracle that checks it.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const curator = require('../src/knowledge/curator.js');

function makeStore(options) {
  const opts = options || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-curator-'));
  const skill = Object.assign(
    {
      id: 'report',
      version: 1,
      owner: 'finance-ops',
      trigger: 'build the monthly report',
      does_not_apply: ['ad hoc questions'],
      oracle: 'deterministic',
      definition_of_done: 'total reconciles to the ledger',
      stop_conditions: ['drift above tolerance'],
      steps: [{ action: 'build', verify: 'reconciles' }],
      verified_at: '2026-01-01',
    },
    opts.skill || {},
  );
  const files = {
    'artifacts/skills/report.json': skill,
  };
  if (opts.case) {
    files['evals/report.json'] = { artifact: 'report', cases: [opts.case] };
  }
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

test('a proposal may not change identity fields', () => {
  const store = makeStore();
  assert.throws(
    () => curator.createProposal(store, { artifact: 'report', patch: { id: 'other' }, reason: 'rename' }),
    /may not change id/,
  );
});

test('a proposal without a reason is refused', () => {
  const store = makeStore();
  assert.throws(
    () => curator.createProposal(store, { artifact: 'report', patch: { trigger: 'x' } }),
    /needs a reason/,
  );
});

test('the diff names exactly the fields that changed', () => {
  const store = makeStore();
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the monthly revenue report' },
    reason: 'trigger was too vague to select reliably',
  });
  assert.deepEqual(curator.touchedFields(proposal), ['trigger']);
});

test('verification fails when the patch introduces a schema error', () => {
  const store = makeStore({ case: { id: 'c', command: 'true' } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { does_not_apply: [] },
    reason: 'attempt to widen scope',
  });
  const result = curator.verifyProposal(store, proposal);
  assert.equal(result.ok, false);
  assert.match(result.introduced_errors.join(' '), /does_not_apply is empty/);
  assert.equal(proposal.status, 'failed');
});

test('verification fails when an affected eval fails', () => {
  const store = makeStore({ case: { id: 'c', command: 'exit 1', expect_exit: 0 } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the report' },
    reason: 'tighten the trigger',
  });
  const result = curator.verifyProposal(store, proposal);
  assert.equal(result.ok, false);
});

test('nothing commits without a passing verification', () => {
  const store = makeStore({ case: { id: 'c', command: 'true' } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the report' },
    reason: 'tighten the trigger',
  });
  assert.throws(() => curator.commitProposal(store, proposal), /without a passing verification/);
});

test('a deterministic oracle may commit autonomously and the version moves', () => {
  const store = makeStore({ case: { id: 'c', command: 'true' } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the monthly revenue report' },
    reason: 'trigger was too vague to select reliably',
  });
  assert.equal(curator.verifyProposal(store, proposal).ok, true);

  const result = curator.commitProposal(store, proposal);
  assert.deepEqual(result.diff.map((change) => change.field).sort(), ['provenance', 'trigger', 'version']);

  const written = JSON.parse(fs.readFileSync(path.join(store.root, 'artifacts', 'skills', 'report.json'), 'utf8'));
  assert.equal(written.version, 2);
  assert.equal(written.trigger, 'build the monthly revenue report');
  assert.equal(written.provenance.verified_by, 'curator');
});

test('an expert oracle needs a named human, and accepts one', () => {
  const store = makeStore({ skill: { oracle: 'expert' }, case: { id: 'c', command: 'true' } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the monthly revenue report' },
    reason: 'trigger was too vague to select reliably',
  });
  curator.verifyProposal(store, proposal);
  assert.throws(() => curator.commitProposal(store, proposal), /autonomous commit is not allowed/);

  const result = curator.commitProposal(store, proposal, { approveBy: 'finance-ops' });
  assert.equal(result.artifact, 'report');
  assert.equal(proposal.approved_by, 'finance-ops');
});

test('a skill with no frozen cases cannot earn autonomous commit', () => {
  const store = makeStore();
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the monthly revenue report' },
    reason: 'trigger was too vague to select reliably',
  });
  curator.verifyProposal(store, proposal);
  assert.throws(() => curator.commitProposal(store, proposal), /no frozen cases/);
});

test('a human edit after the proposal wins, so the commit is refused', () => {
  const store = makeStore({ case: { id: 'c', command: 'true' } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the monthly revenue report' },
    reason: 'trigger was too vague to select reliably',
  });
  curator.verifyProposal(store, proposal);
  const file = path.join(store.root, 'artifacts', 'skills', 'report.json');
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(file, future, future);
  assert.throws(() => curator.commitProposal(store, proposal), /rebase and resubmit/);
});

test('the event log records the proposal lifecycle', () => {
  const store = makeStore({ case: { id: 'c', command: 'true' } });
  const proposal = curator.createProposal(store, {
    artifact: 'report',
    patch: { trigger: 'build the monthly revenue report' },
    reason: 'trigger was too vague to select reliably',
  });
  curator.verifyProposal(store, proposal);
  curator.commitProposal(store, proposal);

  const log = fs
    .readFileSync(path.join(store.root, 'events', 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    log.map((event) => event.type),
    ['proposal_created', 'proposal_verified', 'artifact_write'],
  );
  assert.equal(log[2].actor, 'curator');
});

test('verification commands see the proposed artifact without changing the original', () => {
  const store = makeStore({ case: { id: 'check', command: `node -e "process.exit(require('./artifacts/skills/report.json').trigger === 'wrong' ? 1 : 0)"` } });
  const proposal = curator.createProposal(store, { artifact: 'report', patch: { trigger: 'wrong' }, reason: 'exercise candidate verification' });
  const original = fs.readFileSync(store.artifacts.get('report').file, 'utf8');
  const verification = curator.verifyProposal(store, proposal);
  assert.equal(verification.evals[0].failed, 1);
  assert.equal(fs.readFileSync(store.artifacts.get('report').file, 'utf8'), original);
});

for (const [label, oracle, testCase, patch] of [
  ['policy downgrade', 'expert', { command: 'true' }, { oracle: 'deterministic' }],
  ['manual case', 'deterministic', { manual: true }, {}],
  ['judge case', 'deterministic', { judge: 'reviewer' }, {}],
  ['zero runs', 'deterministic', { command: 'true', runs: 0 }, {}],
]) {
  test('autonomous commit refuses ' + label, () => {
    const store = makeStore({ skill: { oracle }, case: { id: 'check', ...testCase } });
    const proposal = curator.createProposal(store, { artifact: 'report', patch, reason: 'check approval policy' });
    curator.verifyProposal(store, proposal);
    assert.throws(() => curator.commitProposal(store, proposal), /autonomous commit is not allowed|cannot commit/);
  });
}

test('commit rechecks current frozen cases and refuses stale evidence', () => {
  const store = makeStore({ case: { id: 'check', command: 'true' } });
  const proposal = curator.createProposal(store, { artifact: 'report', patch: {}, reason: 'exercise commit gate' });
  assert.equal(curator.verifyProposal(store, proposal).ok, true);
  fs.writeFileSync(path.join(store.root, 'evals/report.json'), JSON.stringify({ cases: [{ command: 'false' }] }));
  assert.throws(() => curator.commitProposal(store, proposal), /no longer passes/);
});

test('dropping a stop condition requires explicit approval', () => {
  const store = makeStore({ skill: { stop_conditions: ['one', 'two'] }, case: { command: 'true' } });
  const proposal = curator.createProposal(store, { artifact: 'report', patch: { stop_conditions: ['two'] }, reason: 'remove condition' });
  assert.equal(curator.verifyProposal(store, proposal).ok, true);
  assert.throws(() => curator.commitProposal(store, proposal), /autonomous commit is not allowed/);
});
