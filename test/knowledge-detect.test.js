'use strict';
/**
 * Detectors — cheap, deterministic, and independent of whether an agent chose
 * to flag anything. These fire the curator; the curator never fires itself.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const { detect, jaccard } = require('../src/knowledge/detect.js');

function makeStore(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-detect-'));
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

const skill = (id, trigger, extra) =>
  Object.assign(
    {
      id,
      owner: 'ops',
      trigger,
      does_not_apply: ['never'],
      oracle: 'deterministic',
      definition_of_done: 'output reconciles',
      stop_conditions: ['drift'],
      steps: [{ action: 'a', verify: 'b' }],
      verified_at: '2026-11-20',
    },
    extra || {},
  );

test('a pointer past its ttl is an error', () => {
  const store = makeStore({
    'artifacts/pointers/p.json': {
      id: 'p',
      owner: 'data',
      access_method: 'bigquery',
      semantics: 'daily table',
      ttl_days: 7,
      retrieved_at: '2026-11-01',
    },
  });
  const findings = detect(store, { today: '2026-11-23' });
  assert.deepEqual(findings.map((f) => f.code), ['stale_pointer']);
  assert.equal(findings[0].severity, 'error');
});

test('a pointer inside its ttl is quiet', () => {
  const store = makeStore({
    'artifacts/pointers/p.json': {
      id: 'p',
      owner: 'data',
      access_method: 'bigquery',
      semantics: 'daily table',
      ttl_days: 7,
      retrieved_at: '2026-11-20',
    },
  });
  assert.deepEqual(detect(store, { today: '2026-11-23' }), []);
});

test('two facts claiming the same key and scope with different statements conflict', () => {
  const fact = (id, statement) => ({
    id,
    owner: 'finance',
    key: 'arr-definition',
    scope: 'enterprise',
    statement,
    valid_from: '2026-01-01',
    recorded_at: '2026-01-02',
    source_refs: ['doc:policy'],
  });
  const store = makeStore({
    'artifacts/facts/a.json': fact('a', 'ARR is MRR times twelve'),
    'artifacts/facts/b.json': fact('b', 'ARR is MRR times thirteen'),
  });
  assert.equal(detect(store, { today: '2026-11-23' })[0].code, 'contradiction');
});

test('identical triggers are ambiguous, which breaks selection before it breaks execution', () => {
  const store = makeStore({
    'artifacts/skills/a.json': skill('a', 'Build the monthly report'),
    'artifacts/skills/b.json': skill('b', 'build the monthly report'),
  });
  const codes = detect(store, { today: '2026-11-23' }).map((f) => f.code);
  assert.ok(codes.includes('ambiguous_trigger'));
});

test('a skill with no retrieval events is reported as never retrieved', () => {
  const store = makeStore({ 'artifacts/skills/a.json': skill('a', 'unique trigger') });
  const codes = detect(store, { today: '2026-11-23' }).map((f) => f.code);
  assert.ok(codes.includes('never_retrieved'));
});

test('a skill retrieved long ago is dead knowledge', () => {
  const store = makeStore({ 'artifacts/skills/a.json': skill('a', 'unique trigger') });
  fs.mkdirSync(path.join(store.root, 'events'), { recursive: true });
  fs.writeFileSync(
    path.join(store.root, 'events', 'events.jsonl'),
    JSON.stringify({ ts: '2026-08-01T10:00:00Z', type: 'retrieval', artifact: 'a' }) + '\n',
  );
  const findings = detect(store, { today: '2026-11-23', deadAfterDays: 30 });
  const dead = findings.find((f) => f.code === 'dead_knowledge');
  assert.ok(dead, 'expected dead_knowledge');
  assert.match(dead.detail, /last retrieved/);
});

test('a skill with no frozen cases is unguarded', () => {
  const store = makeStore({ 'artifacts/skills/a.json': skill('a', 'unique trigger') });
  const findings = detect(store, { today: '2026-11-23' });
  assert.ok(findings.some((f) => f.code === 'unguarded_skill'));
});

test('similarity ignores tokens shorter than three characters', () => {
  assert.equal(jaccard('build monthly revenue report', 'build monthly revenue report'), 1);
  assert.equal(jaccard('build monthly revenue report', 'compose weekly marketing brief'), 0);
});
