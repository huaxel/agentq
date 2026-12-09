'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const home = join(__dirname, '../testdata/home');
const script = join(__dirname, '../src/roi-tracker/verify.js');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agentq-golden-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const golden = join(dir, 'golden.json');
  const run = (...args) => spawnSync(process.execPath, [script, '--home', home, '--golden', golden, ...args], {
    env: {}, encoding: 'utf8', timeout: 5000,
  });
  return { dir, golden, run };
}

test('golden verification rejects a missing computed numeric cell', (t) => {
  const { golden, run } = fixture(t);
  const expected = JSON.parse(readFileSync(join(home, 'data/golden.json'), 'utf8'));
  expected.score.find(row => row.model === 'local/tiny-7b').capTax = 1;
  writeFileSync(golden, JSON.stringify(expected));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /local\/tiny-7b\.capTax: got (null|undefined) want 1/);
});

test('refreshed golden files pass a separate verification run', (t) => {
  const { run } = fixture(t);
  const refresh = run('--refresh');
  assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr);
  assert.match(refresh.stdout, /golden refreshed:/);
  const verify = run();
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  assert.match(verify.stdout, /Score v2: verified [1-9]\d* cells/);
});

test('empty refresh leaves the previous golden snapshot intact', (t) => {
  const { dir, golden, run } = fixture(t);
  const registry = join(dir, 'registry.json');
  const values = join(dir, 'values.json');
  writeFileSync(registry, '{"models":[]}');
  writeFileSync(values, '[]');
  const previous = readFileSync(join(home, 'data/golden.json'), 'utf8');
  writeFileSync(golden, previous);
  const result = run('--refresh', '--registry', registry, '--values', values);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no results to freeze/);
  assert.equal(readFileSync(golden, 'utf8'), previous);
});
