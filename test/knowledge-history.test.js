'use strict';
/**
 * History — supersession keeps both entries, tombstones explain removals, and
 * as-of answers what this store believed on a given day.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const history = require('../src/knowledge/history.js');
const { validate, summarize } = require('../src/knowledge/validate.js');
const { detect } = require('../src/knowledge/detect.js');

function factDisk(id, statement, extra) {
  return Object.assign(
    {
      id,
      owner: 'finance',
      key: 'arr-definition',
      scope: 'enterprise',
      statement,
      valid_from: '2026-01-01',
      recorded_at: '2026-01-02',
      source_refs: ['doc:policy'],
    },
    extra || {},
  );
}

function makeStore(options) {
  const opts = options || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-history-'));
  const files = {
    'artifacts/facts/f1.json': factDisk('f1', 'ARR is MRR times twelve'),
    'artifacts/facts/f2.json': factDisk('f2', 'ARR is MRR times thirteen', { recorded_at: '2026-06-01' }),
    'artifacts/skills/report.json': {
      id: 'report',
      owner: 'finance-ops',
      trigger: 'build the monthly revenue report',
      does_not_apply: ['ad hoc'],
      oracle: 'deterministic',
      definition_of_done: 'total reconciles to the ledger',
      stop_conditions: ['drift'],
      depends_on: ['f1'],
      steps: [{ action: 'build', verify: 'reconciles' }],
      verified_at: '2026-11-20',
    },
  };
  if (opts.third) {
    const extra = opts.third === true ? {} : opts.third;
    files['artifacts/facts/f3.json'] = factDisk(
      'f3',
      'ARR is MRR times fourteen',
      Object.assign({ recorded_at: '2026-09-01' }, extra),
    );
  }
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  if (opts.events) {
    const dir = path.join(root, 'events');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), opts.events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  return loadStore(root);
}

/** Raw bytes of every file under the store, so a refusal can be checked without trusting the cache. */
function snapshotTree(root) {
  const seen = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else seen[path.relative(root, full)] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(root);
  return seen;
}

/** Attempt a mutation and return the error plus the store bytes before and after it. */
function attempt(store, fn) {
  const before = snapshotTree(store.root);
  let error = null;
  try {
    fn();
  } catch (thrown) {
    error = thrown;
  }
  return { before, after: snapshotTree(store.root), error };
}

test('supersession keeps the old entry and links both directions', () => {
  const store = makeStore();
  history.setSupersession(store, 'f1', 'f2', { actor: 'finance', at: '2026-06-01T00:00:00Z' });

  const reloaded = loadStore(store.root);
  const old = reloaded.artifacts.get('f1').data;
  const next = reloaded.artifacts.get('f2').data;
  assert.equal(old.tombstoned, true);
  assert.equal(old.tombstone_reason, 'superseded');
  assert.equal(old.superseded_by, 'f2');
  assert.equal(old.statement, 'ARR is MRR times twelve', 'the old statement stays readable');
  assert.deepEqual(next.supersedes, ['f1']);
});

test('supersession refuses non-facts and self-reference', () => {
  const store = makeStore();
  assert.throws(() => history.setSupersession(store, 'report', 'f2'), /not a fact/);
  assert.throws(() => history.setSupersession(store, 'f1', 'f1'), /cannot supersede itself/);
});

test('supersession refuses to reverse an existing link through a stale store view', (t) => {
  const store = makeStore();
  t.after(() => fs.rmSync(store.root, { recursive: true, force: true }));
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });

  const { before, after, error } = attempt(store, () =>
    history.setSupersession(store, 'f2', 'f1', { at: '2026-06-02T00:00:00Z' }),
  );

  assert.ok(error, 'reversing a supersession must be refused');
  assert.match(error.message, /inactive replacement fact: f1/);
  assert.deepEqual(after, before, 'a refused reversal writes nothing');
});

test('supersession refuses an already superseded source and keeps its link', (t) => {
  const store = makeStore({ third: true });
  t.after(() => fs.rmSync(store.root, { recursive: true, force: true }));
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });

  const { before, after, error } = attempt(store, () =>
    history.setSupersession(store, 'f1', 'f3', { at: '2026-06-02T00:00:00Z' }),
  );

  assert.ok(error, 'a retired source must be refused');
  assert.match(error.message, /inactive source fact: f1/);
  assert.deepEqual(after, before, 'a refused source writes nothing');
  const oldData = JSON.parse(fs.readFileSync(path.join(store.root, 'artifacts', 'facts', 'f1.json'), 'utf8'));
  assert.equal(oldData.superseded_by, 'f2', 'the original outgoing link survives');
});

test('supersession refuses a tombstoned replacement that has no link of its own', (t) => {
  const store = makeStore();
  t.after(() => fs.rmSync(store.root, { recursive: true, force: true }));
  history.tombstone(store, 'f2', { reason: 'wrong', at: '2026-05-01T00:00:00Z' });

  const { before, after, error } = attempt(store, () =>
    history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' }),
  );

  assert.ok(error, 'a tombstoned replacement must be refused');
  assert.match(error.message, /inactive replacement fact: f2/);
  assert.deepEqual(after, before);
  const logged = fs.readFileSync(path.join(store.root, 'events', 'events.jsonl'), 'utf8');
  assert.match(logged, /"type":"tombstone"/);
  assert.ok(!logged.includes('"type":"supersede"'), 'no supersede event was appended');
});

test('supersession refuses a replacement with an outgoing link but no tombstone flag', (t) => {
  const store = makeStore({ third: { superseded_by: 'f2' } });
  t.after(() => fs.rmSync(store.root, { recursive: true, force: true }));
  const legacy = JSON.parse(fs.readFileSync(path.join(store.root, 'artifacts', 'facts', 'f3.json'), 'utf8'));
  assert.equal(legacy.tombstoned, undefined, 'the fixture carries only the outgoing link');

  const { before, after, error } = attempt(store, () =>
    history.setSupersession(store, 'f1', 'f3', { at: '2026-06-01T00:00:00Z' }),
  );

  assert.ok(error, 'the outgoing link alone makes a replacement ineligible');
  assert.match(error.message, /inactive replacement fact: f3/);
  assert.deepEqual(after, before);
  assert.ok(!fs.existsSync(path.join(store.root, 'events', 'events.jsonl')), 'no event log was created');
});

test('a chain of supersessions keeps both directions and leaves only the last live', (t) => {
  const store = makeStore({ third: true });
  t.after(() => fs.rmSync(store.root, { recursive: true, force: true }));
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  history.setSupersession(loadStore(store.root), 'f2', 'f3', { at: '2026-09-02T00:00:00Z' });

  const reloaded = loadStore(store.root);
  const f1 = reloaded.artifacts.get('f1').data;
  const f2 = reloaded.artifacts.get('f2').data;
  const f3 = reloaded.artifacts.get('f3').data;
  assert.equal(f1.superseded_by, 'f2');
  assert.equal(f2.superseded_by, 'f3');
  assert.equal(f2.tombstoned, true);
  assert.deepEqual(f2.supersedes, ['f1']);
  assert.deepEqual(f3.supersedes, ['f2']);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-07-01').map((f) => f.id), ['f2']);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-10-01').map((f) => f.id), ['f3']);
});

test('a tombstone needs a known reason and keeps the record', () => {
  const store = makeStore();
  assert.throws(() => history.tombstone(store, 'f1', { reason: 'because' }), /reason must be one of/);
  history.tombstone(store, 'f1', { reason: 'wrong', note: 'used the wrong fiscal basis', at: '2026-03-01T00:00:00Z' });
  const data = loadStore(store.root).artifacts.get('f1').data;
  assert.equal(data.tombstoned, true);
  assert.equal(data.tombstone_reason, 'wrong');
  assert.match(data.tombstone_note, /wrong fiscal basis/);
});

test('as-of sees the old definition before the supersession and the new one after', () => {
  const store = makeStore();
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const reloaded = loadStore(store.root);

  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-03-01').map((f) => f.id), ['f1']);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-07-01').map((f) => f.id), ['f2']);
});

test('as-of respects valid_from, so a future-dated fact is not live yet', () => {
  const store = makeStore();
  const file = path.join(store.root, 'artifacts', 'facts', 'f2.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.valid_from = '2027-01-01';
  fs.writeFileSync(file, JSON.stringify(data));
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });

  const reloaded = loadStore(store.root);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2026-12-01'), []);
  assert.deepEqual(history.asOf(reloaded, 'arr-definition', '2027-06-01').map((f) => f.id), ['f2']);
});

test('a wrong tombstone removes authority from that date onward', () => {
  const store = makeStore({ events: [{ ts: '2026-04-01T00:00:00Z', type: 'tombstone', artifact: 'f1', reason: 'wrong' }] });
  assert.equal(history.asOf(store, 'arr-definition', '2026-03-01').length, 1);
  assert.equal(history.asOf(store, 'arr-definition', '2026-05-01').length, 0);
});

test('history lists every version with how each stopped applying', () => {
  const store = makeStore();
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const record = history.history(loadStore(store.root), 'arr-definition');
  assert.deepEqual(record.entries.map((entry) => entry.id), ['f1', 'f2']);
  assert.equal(record.entries[0].tombstoned, true);
  assert.equal(record.entries[0].superseded_by, 'f2');
  assert.equal(record.entries[1].tombstoned, false);
  assert.ok(record.events.some((event) => event.type === 'supersede'));
});

test('validation rejects an authoritative fact that points at its replacement', () => {
  const store = makeStore();
  const file = path.join(store.root, 'artifacts', 'facts', 'f1.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.superseded_by = 'f2';
  fs.writeFileSync(file, JSON.stringify(data));

  const findings = validate(loadStore(store.root)).filter((f) => f.id === 'f1');
  assert.equal(summarize(findings).ok, false);
  assert.match(findings.map((f) => f.message).join(' '), /still authoritative/);
});

test('a superseded pair stops being reported as a contradiction', () => {
  const store = makeStore();
  const before = detect(store, { today: '2026-11-23' }).filter((f) => f.code === 'contradiction');
  assert.equal(before.length, 1);

  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const after = detect(loadStore(store.root), { today: '2026-11-23' }).filter((f) => f.code === 'contradiction');
  assert.equal(after.length, 0);
});

test('the replacement is not treated as depending on the fact it supersedes', () => {
  const store = makeStore();
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const codes = detect(loadStore(store.root), { today: '2026-11-23' })
    .filter((f) => f.code === 'depends_on_dead')
    .map((f) => f.id);
  assert.ok(!codes.includes('f2'), 'the superseding entry was reported as a dependent');
});

test('a supersession pair is not a near duplicate once linked', () => {
  const store = makeStore();
  const before = detect(store, { today: '2026-11-23', duplicateThreshold: 0.5 }).filter((f) => f.code === 'near_duplicate');
  assert.equal(before.length, 1);
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const after = detect(loadStore(store.root), { today: '2026-11-23', duplicateThreshold: 0.5 }).filter((f) => f.code === 'near_duplicate');
  assert.equal(after.length, 0);
});

test('a dependent still pointing at a superseded fact is an error', () => {
  const store = makeStore();
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const findings = detect(loadStore(store.root), { today: '2026-11-23' }).filter((f) => f.code === 'depends_on_dead');
  assert.deepEqual(findings.map((f) => f.id), ['report']);
  assert.match(findings[0].detail, /depends on superseded fact: f1/);
});

test('supersession shows up in lineage, so dependents can be re-verified', () => {
  const store = makeStore();
  history.setSupersession(store, 'f1', 'f2', { at: '2026-06-01T00:00:00Z' });
  const { impact } = require('../src/knowledge/lineage.js');
  assert.ok(impact(loadStore(store.root), 'f1').includes('report'));
});
