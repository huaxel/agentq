'use strict';
/**
 * Validation rules — each test corresponds to a field whose absence caused a
 * real failure mode, so these are behavioural tests, not schema cosmetics.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const { summarize, validate } = require('../src/knowledge/validate.js');

function makeStore(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-validate-'));
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

function messages(store) {
  return validate(store)
    .map((f) => f.severity + ' ' + f.id + ': ' + f.message)
    .join('\n');
}

const baseSkill = {
  owner: 'finance-ops',
  trigger: 'Build the monthly revenue report',
  does_not_apply: ['single customer questions'],
  oracle: 'deterministic',
  definition_of_done: 'Total reconciles to the ledger within 0.5 percent',
  stop_conditions: ['ledger total differs by more than 0.5 percent'],
  steps: [{ action: 'fetch the table', verify: 'row count is non-zero' }],
};

test('a well-formed skill validates clean', () => {
  const store = makeStore({ 'artifacts/skills/report.json': Object.assign({ id: 'report' }, baseSkill) });
  assert.equal(summarize(validate(store)).ok, true, messages(store));
});

test('a skill that never says when it does not apply is rejected', () => {
  const skill = Object.assign({ id: 'report' }, baseSkill, { does_not_apply: [] });
  const store = makeStore({ 'artifacts/skills/report.json': skill });
  assert.match(messages(store), /does_not_apply is empty/);
  assert.equal(summarize(validate(store)).ok, false);
});

test('a step without a verification is rejected', () => {
  const skill = Object.assign({ id: 'report' }, baseSkill, { steps: [{ action: 'do the thing' }] });
  const store = makeStore({ 'artifacts/skills/report.json': skill });
  assert.match(messages(store), /step 1 has no verify/);
});

test('an adjective is not a definition of done', () => {
  const skill = Object.assign({ id: 'report' }, baseSkill, { definition_of_done: 'Good and accurate' });
  const store = makeStore({ 'artifacts/skills/report.json': skill });
  assert.match(messages(store), /definition_of_done is an adjective/);
});

test('a pointer that carries data is rejected', () => {
  const store = makeStore({
    'artifacts/pointers/rev.json': {
      id: 'rev',
      owner: 'data-platform',
      access_method: 'bigquery client',
      ttl_days: 7,
      retrieved_at: '2026-11-01',
      rows: [{ mrr: 1000 }],
    },
  });
  assert.match(messages(store), /pointer carries "rows"/);
});

test('a deviation without a reason is rejected', () => {
  const store = makeStore({
    'artifacts/deviations/d.json': {
      id: 'd',
      owner: 'finance',
      scope: 'team',
      overrides: ['rev'],
      reason: '',
    },
  });
  assert.match(messages(store), /missing reason/);
});

test('unresolved artifact references are errors, external sources are not', () => {
  const store = makeStore({
    'artifacts/facts/f.json': {
      id: 'f',
      owner: 'finance',
      key: 'k',
      statement: 'something true',
      valid_from: '2026-01-01',
      recorded_at: '2026-01-02',
      source_refs: ['doc:policy-v4'],
    },
    'artifacts/deviations/d.json': {
      id: 'd',
      owner: 'finance',
      scope: 'team',
      overrides: ['does-not-exist'],
      reason: 'fiscal year offset approved by the controller',
    },
  });
  const text = messages(store);
  assert.match(text, /unresolved artifact reference "does-not-exist"/);
  assert.doesNotMatch(text, /doc:policy-v4/);
});

test('the checked-in worked example validates clean', () => {
  const root = path.join(__dirname, '..', 'knowledge');
  const store = loadStore(root);
  const summary = summarize(validate(store));
  assert.equal(summary.errors, 0, messages(store));
  assert.ok(store.artifacts.size >= 6, 'expected the seeded artifacts to load');
});
