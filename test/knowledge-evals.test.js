'use strict';
/**
 * Eval runner — pass-k semantics, expected-failure cases, and the rule that a
 * manual case is skipped rather than silently passed.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCase, runEvals, summarize } = require('../src/knowledge/evals.js');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kf-evals-'));
}

test('a passing case runs every repetition and passes', () => {
  const root = tmpRoot();
  const result = runCase({ id: 'c', command: 'echo OK', runs: 3, contains: ['OK'] }, root);
  assert.equal(result.ok, true);
  assert.equal(result.runs, 3);
});

test('a case fails when the output is missing an expected marker', () => {
  const root = tmpRoot();
  const result = runCase({ id: 'c', command: 'echo nope', contains: ['OK'] }, root);
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /missing "OK"/);
});

test('a case can require failure, which is how discriminators are pinned', () => {
  const root = tmpRoot();
  const result = runCase(
    { id: 'c', command: 'echo MISMATCH; exit 1', expect_exit: 1, contains: ['MISMATCH'], not_contains: ['OK'] },
    root,
  );
  assert.equal(result.ok, true);
});

test('pass-k fails the case when any repetition fails', () => {
  const root = tmpRoot();
  const flaky = 'if [ -f flag ]; then echo BAD; else touch flag; echo OK; fi';
  const result = runCase({ id: 'flaky', command: flaky, runs: 2, contains: ['OK'], not_contains: ['BAD'] }, root);
  assert.equal(result.ok, false);
  assert.equal(result.failedRun, 2);
});

test('a manual case is skipped, never silently passed', () => {
  const root = tmpRoot();
  const result = runCase({ id: 'expert', manual: true }, root);
  assert.equal(result.ok, null);
  assert.match(result.skipped, /expert verdict/);
});

test('runEvals reports unguarded artifacts distinctly from passing ones', () => {
  const root = tmpRoot();
  const store = {
    root,
    artifacts: new Map([
      ['a', { kind: 'skill', id: 'a' }],
      ['b', { kind: 'skill', id: 'b' }],
    ]),
  };
  const cases = new Map([['a', [{ id: 'c', command: 'echo OK', contains: ['OK'] }]]]);
  const results = runEvals(store, cases);
  const summary = summarize(results);
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.unguarded, ['b']);
  const unguarded = results.find((r) => r.artifact === 'b');
  assert.equal(unguarded.ok, null);
  assert.equal(unguarded.reason, 'no frozen cases');
});

test('runEvals fails when a case for one artifact fails', () => {
  const root = tmpRoot();
  const store = { root, artifacts: new Map([['a', { kind: 'skill', id: 'a' }]]) };
  const cases = new Map([['a', [{ id: 'c', command: 'exit 3' }]]]);
  const summary = summarize(runEvals(store, cases));
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.failed, ['a']);
});
