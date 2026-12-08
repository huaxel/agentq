'use strict';
/**
 * Event log — the four-way triage, the gap queue, and correction counts.
 * These are the only durable record of why the knowledge changed.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const events = require('../src/knowledge/events.js');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kf-events-'));
}

test('an unknown cause is rejected rather than silently recorded', () => {
  const root = tmpRoot();
  assert.throws(() => events.recordTriage(root, 'a', 'vibes'), /unknown cause/);
});

test('triage records the cause and the prescribed fix is available to the caller', () => {
  const root = tmpRoot();
  events.recordTriage(root, 'a', 'misapplied', { run: 'r1' });
  const [record] = events.triages(root);
  assert.equal(record.artifact, 'a');
  assert.equal(record.cause, 'misapplied');
  assert.match(events.CAUSES.misapplied.fix, /discriminator or a stop condition/);
  assert.match(events.CAUSES.misapplied.wrong_fix, /adding more knowledge/);
});

test('a gap is open until it is resolved, and resolution points at the artifact that answered it', () => {
  const root = tmpRoot();
  const gap = events.recordGap(root, { missing: 'which fiscal basis applies', addressed_to: 'controller' });
  assert.equal(gap.gap_id, 'gap-001');
  assert.equal(events.gaps(root).length, 1);

  events.resolveGap(root, gap.gap_id, 'emea-arr-override');
  assert.equal(events.gaps(root).length, 0);
  const all = events.gaps(root, true);
  assert.equal(all.length, 1);
  assert.equal(all[0].resolved, true);
});

test('corrections are appended, never overwritten, and counts keep recurrence visible', () => {
  const root = tmpRoot();
  events.recordCorrection(root, 'a', { note: 'wrong header' });
  events.recordCorrection(root, 'a', { note: 'wrong header again' });
  events.recordCorrection(root, 'b', { note: 'other' });
  assert.equal(events.corrections(root).length, 3);
  const counts = events.correctionCounts(root);
  assert.equal(counts.get('a'), 2);
  assert.equal(counts.get('b'), 1);
});

test('a corrupt log line does not take down the read', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'events'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'events', 'events.jsonl'),
    '{not json}\n' + JSON.stringify({ ts: '2026-11-01T00:00:00Z', type: 'retrieval', artifact: 'a' }) + '\n',
  );
  assert.equal(events.read(root).length, 1);
});

test('retrieval events expose the most recent load per artifact', () => {
  const root = tmpRoot();
  events.recordRetrieval(root, 'a', { run: 'r1' });
  events.recordRetrieval(root, 'a', { run: 'r2' });
  const last = events.lastRetrieval(root);
  assert.equal(last.get('a'), events.read(root)[1].ts);
});
