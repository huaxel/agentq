'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  syncToGit,
  freshEnough,
  reuseFreshBundle,
  shouldSyncGit,
  hasUsableTokscaleResult,
  assignRecordIds,
} = require('../src/roi-tracker/collect/machine.js');
const { writeUsageBundle, readUsageBundle } = require('../src/roi-tracker/usage-bundle.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'collect-machine-'));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

test('collect --help documents the local-only default without scanning', () => {
  const script = require.resolve('../src/roi-tracker/collect/machine.js');
  const output = execFileSync(process.execPath, [script, '--help'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.match(output, /Usage: npm run collect/);
  assert.match(output, /Git synchronization is off by default/);
});

function initRepo(cwd) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ['init', '-q', '-b', 'main']);
  git(cwd, ['config', 'user.email', 'test@example.test']);
  git(cwd, ['config', 'user.name', 'Test']);
}

// Two "machines" cloned from the same bare remote, both about to sync a
// conflicting change to the exact same file — the scenario that leaves
// .git/rebase-merge behind if the rebase-abort recovery isn't in place.
function makeConflictingMachines(root) {
  const bare = path.join(root, 'remote.git');
  fs.mkdirSync(bare, { recursive: true });
  git(bare, ['init', '-q', '--bare', '-b', 'main']);

  const seed = path.join(root, 'seed');
  initRepo(seed);
  fs.mkdirSync(path.join(seed, 'data', 'usage-imports'), { recursive: true });
  const relFile = 'data/usage-imports/shared.json';
  fs.writeFileSync(path.join(seed, relFile), '{"line": "base"}\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-q', '-m', 'seed']);
  git(seed, ['remote', 'add', 'origin', bare]);
  git(seed, ['push', '-q', 'origin', 'main']);

  const machineA = path.join(root, 'machineA');
  const machineB = path.join(root, 'machineB');
  git(root, ['clone', '-q', bare, machineA]);
  git(root, ['clone', '-q', bare, machineB]);
  for (const m of [machineA, machineB]) {
    git(m, ['config', 'user.email', 'test@example.test']);
    git(m, ['config', 'user.name', 'Test']);
  }
  return { machineA, machineB, relFile };
}

test('usage record IDs are deterministic and distinguish repeated equal rows', () => {
  const rows = [
    { date: '2026-08-09', model: 'same', inputTokens: 1, cost: 0.5 },
    { date: '2026-08-09', model: 'same', inputTokens: 1, cost: 0.5 },
  ];
  const first = assignRecordIds('host-a', rows, () => 'usage');
  const second = assignRecordIds('host-a', rows, () => 'usage');

  assert.deepEqual(first, second);
  assert.notEqual(first[0].recordId, first[1].recordId);
  assert.match(first[0].recordId, /^[a-f0-9]{24}$/);
  const repaired = assignRecordIds('host-a', [{ ...rows[0], recordId: 123 }], () => 'usage');
  assert.match(repaired[0].recordId, /^[a-f0-9]{24}$/);
});

test('both Tokscale modes need model data, but only graph needs dates', () => {
  for (const source of ['tokscale', 'tokscale-graph']) {
    assert.equal(hasUsableTokscaleResult(null, source), false);
    assert.equal(hasUsableTokscaleResult({ models: {}, records: [] }, source), false);
  }
  const undated = { models: { m: {} }, records: [{ date: null }] };
  assert.equal(hasUsableTokscaleResult(undated, 'tokscale'), true);
  assert.equal(hasUsableTokscaleResult(undated, 'tokscale-graph'), false);
  assert.equal(hasUsableTokscaleResult({ ...undated, records: [{ date: '2026-08-01' }] }, 'tokscale-graph'), true);
});

test('git synchronization is off by default and requires an explicit flag', () => {
  assert.equal(shouldSyncGit([]), false);
  assert.equal(shouldSyncGit(['--tokscale', '--daily']), false);
  assert.equal(shouldSyncGit(['--sync-git']), true);
  assert.equal(shouldSyncGit(['--sync-git', '--no-git']), false);
});

test('syncToGit recovers from a conflicting rebase instead of leaving the repo wedged', () => {
  const root = tmpdir();
  const { machineA, machineB, relFile } = makeConflictingMachines(root);

  // machineA changes the shared file and syncs first — clean push, no rebase needed.
  fs.writeFileSync(path.join(machineA, relFile), '{"line": "from-A"}\n');
  syncToGit(relFile, machineA);
  assert.equal(git(machineA, ['status', '--porcelain']), '', 'machineA should be clean after sync');

  // machineB, unaware of A's push, changes the SAME line differently and syncs —
  // this creates a real rebase conflict when it pulls A's commit.
  fs.writeFileSync(path.join(machineB, relFile), '{"line": "from-B"}\n');
  syncToGit(relFile, machineB);

  // The repo must not be left mid-rebase.
  assert.equal(fs.existsSync(path.join(machineB, '.git', 'rebase-merge')), false,
    'machineB should not be stuck in an in-progress rebase');
  assert.equal(fs.existsSync(path.join(machineB, '.git', 'rebase-apply')), false,
    'machineB should not be stuck in an in-progress rebase (apply variant)');

  // machineB's own git commands must work normally afterward (proving it's
  // not wedged) — status should report a clean tree with its local commit intact.
  assert.equal(git(machineB, ['status', '--porcelain']), '', 'machineB should be usable after the aborted rebase');
  const log = git(machineB, ['log', '--oneline', '-1']);
  assert.match(log, /usage: /, 'machineB\'s local commit should still exist (not lost by the abort)');
});

test('freshEnough ignores a bundle collected for a different --since window', () => {
  const root = tmpdir();
  const bundlePath = path.join(root, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ generatedAt: new Date().toISOString(), since: '20260501', valueRunSource: 'ccusage', usageRecords: [{ model: 'test-model', cost: 0 }] }));

  assert.equal(freshEnough(bundlePath, 15, '20260501', 'ccusage'), true, 'same since window should be reusable');
  assert.equal(freshEnough(bundlePath, 15, '20260701', 'ccusage'), false, 'a different since window must not be reused');
});

test('fresh bundle reuse rejects empty or invalid data before considering sync', (t) => {
  const root = tmpdir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundlePath = path.join(root, 'bundle.json');
  const since = '20260501';
  const options = {
    bundlePath, maxAgeMin: 15, since, source: 'ccusage',
    sync: () => assert.fail('must not sync an invalid bundle'),
  };
  const metadata = { generatedAt: new Date().toISOString(), since, valueRunSource: 'ccusage' };
  for (const data of [null, metadata, {
    ...metadata, usageRecords: [{ model: 'test-model', cost: 'not a number' }],
  }]) {
    fs.writeFileSync(bundlePath, JSON.stringify(data));
    assert.equal(reuseFreshBundle(['--sync-git'], options), false);
  }
});

test('an explicit sync is honored when a fresh bundle skips collection', () => {
  const root = tmpdir();
  const bundlePath = path.join(root, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    since: '20260501',
    valueRunSource: 'ccusage',
    valueRun: { go: 1 },
  }));
  const synced = [];
  const options = {
    bundlePath,
    maxAgeMin: 15,
    since: '20260501',
    source: 'ccusage',
    rel: 'data/usage-imports/test.json',
    sync: rel => synced.push(rel),
  };

  assert.equal(reuseFreshBundle([], options), true);
  assert.deepEqual(synced, []);
  assert.equal(reuseFreshBundle(['--sync-git'], options), true);
  assert.deepEqual(synced, ['data/usage-imports/test.json']);
});

test('freshEnough still honors max-age for a matching since window', () => {
  const root = tmpdir();
  const bundlePath = path.join(root, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({
    generatedAt: new Date(Date.now() - 60 * 60_000).toISOString(), // 1h old
    since: '20260501',
    valueRunSource: 'ccusage',
    valueRun: { go: 1 },
  }));

  assert.equal(freshEnough(bundlePath, 15, '20260501', 'ccusage'), false, 'stale by age even with a matching window');
  assert.equal(freshEnough(bundlePath, 120, '20260501', 'ccusage'), true, 'fresh enough within a longer max-age');
});

// A zero-cost bundle is still real usage, so publication must accept it.
function fixtureBundle(overrides = {}) {
  return {
    usageSchemaVersion: 1,
    hostname: 'fixture-host',
    generatedAt: '2026-01-01T00:00:00.000Z',
    since: '20260101',
    valueRunSource: 'ccusage',
    valueRun: { '/work/alpha': 0 },
    usageByModel: { 'claude-sonnet-4': { cost: 0, tokens: 0 } },
    usageRecords: [{ date: '2026-01-01', model: 'claude-sonnet-4', agent: 'claude', cost: 0 }],
    providerUsageRecords: [],
    ...overrides,
  };
}

test('writeUsageBundle publishes a complete bundle and preserves the previous mode', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'fixture-host.json');
  fs.writeFileSync(target, '{"valueRun": {"stale": 1}}\n');
  fs.chmodSync(target, 0o600);

  const bundle = fixtureBundle();
  writeUsageBundle(target, bundle);

  assert.deepEqual(readUsageBundle(target), bundle, 'published bundle round-trips through the reader');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600, 'existing permission bits survive replacement');
  assert.deepEqual(fs.readdirSync(dir), ['fixture-host.json'], 'no staging entry remains');

  const fresh = path.join(dir, 'fresh-host.json');
  writeUsageBundle(fresh, bundle);
  assert.deepEqual(readUsageBundle(fresh), bundle, 'a missing target is created');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['fixture-host.json', 'fresh-host.json']);
});

test('writeUsageBundle rejects invalid and empty candidates without touching the previous bytes', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'fixture-host.json');
  const original = '{"valueRun": {"stale": 1}}\n';
  fs.writeFileSync(target, original);

  const invalid = fixtureBundle({ usageRecords: [{ date: '2026-01-01' }] }); // no model
  assert.throws(() => writeUsageBundle(target, invalid), /invalid usage bundle/);
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'invalid shape leaves the old bundle intact');
  assert.deepEqual(fs.readdirSync(dir), ['fixture-host.json']);

  const empty = fixtureBundle({ valueRun: {}, usageByModel: {}, usageRecords: [], providerUsageRecords: [] });
  assert.throws(() => writeUsageBundle(target, empty), /empty usage bundle/);
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'empty candidate leaves the old bundle intact');
  assert.deepEqual(fs.readdirSync(dir), ['fixture-host.json']);
});

test('writeUsageBundle keeps the previous bundle and clears staging when the rename fails', t => {
  const dir = tmpdir();
  const target = path.join(dir, 'fixture-host.json');
  const original = '{"valueRun": {"stale": 1}}\n';
  fs.writeFileSync(target, original);

  const bundle = fixtureBundle();
  let staged = null;
  t.mock.method(fs, 'renameSync', () => {
    // Pre-publication state: old bytes still in place, candidate fully staged.
    assert.equal(fs.readFileSync(target, 'utf8'), original);
    const staging = fs.readdirSync(dir).filter(name => name !== 'fixture-host.json');
    assert.equal(staging.length, 1, 'exactly one staging directory exists before publication');
    staged = JSON.parse(fs.readFileSync(path.join(dir, staging[0], 'bundle'), 'utf8'));
    throw Object.assign(new Error('rename blocked'), { code: 'EIO' });
  });

  assert.throws(() => writeUsageBundle(target, bundle), /rename blocked/);
  assert.deepEqual(staged, bundle, 'the staged file parsed to the candidate');
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'failed publication leaves the old bundle intact');
  assert.deepEqual(fs.readdirSync(dir), ['fixture-host.json'], 'staging is cleaned up');
});
