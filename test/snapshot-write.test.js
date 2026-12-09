'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { snapshotWriteDecision } = require('../src/roi-tracker/collect/snapshot-write.js');

test('snapshotWriteDecision writes when the scan returned data', () => {
  assert.equal(snapshotWriteDecision({ a: {} }, { a: {}, b: {} }), 'write');
  assert.equal(snapshotWriteDecision(null, { a: {} }), 'write');
});

test('snapshotWriteDecision keeps last good data on an empty result', () => {
  assert.equal(snapshotWriteDecision({ a: {} }, {}), 'keep');
  assert.equal(snapshotWriteDecision({ a: {} }, null), 'keep');
});

test('snapshotWriteDecision flags first-run emptiness instead of silently stubbing', () => {
  assert.equal(snapshotWriteDecision(null, {}), 'empty');
  assert.equal(snapshotWriteDecision(null, null), 'empty');
});
