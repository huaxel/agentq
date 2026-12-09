'use strict';
/**
 * `agentq home` and the routing commands against a temp AGENTQ_HOME: the
 * bootstrap command creates the layout, and snapshot/pick/status read only from
 * that home — never from the checkout.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { CHEAP_MODEL, writeRoutingFixture } = require('./helpers/routing-fixture.js');

const AGENTQ = require.resolve('../src/interfaces/cli/agentq.js');
const EXAMPLES = path.join(__dirname, '..', 'examples', 'home', 'config');

function tmpdir(prefix = 'agentq-home-cli-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function run(args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [AGENTQ, ...args], {
      encoding: 'utf8',
      env: { ...process.env, AGENTQ_QUOTA_REFRESH: '0', ...env },
      timeout: 30_000,
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    return { exitCode: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

const REPO = path.join(__dirname, '..');

/** The files `npm run clean` regenerates, in `<home>/data`. */
const GENERATED = ['roi-output.json', 'ccagg-by-model.csv', 'ccagg-by-model-path.csv', 'ccagg-daily.csv', 'roi-dashboard.html'];

/** Deleting any of these would lose data the regenerable files sit beside. */
const SENTINELS = ['orchestrator.sqlite', path.join('usage-imports', 'host.json'), 'quota.json'];

function escaped(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A temp home holding the regenerable files next to sentinels, plus a temp
 * `HOME` for the spawned clean: even a script that ignored AGENTQ_HOME could
 * not reach the real home.
 */
function writeCleanFixture() {
  const home = tmpdir('agentq-clean-home-');
  const scratch = tmpdir('agentq-clean-scratch-');
  fs.mkdirSync(path.join(home, 'data', 'usage-imports'), { recursive: true });
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  for (const name of GENERATED) fs.writeFileSync(path.join(home, 'data', name), `generated:${name}\n`);
  for (const name of SENTINELS) fs.writeFileSync(path.join(home, 'data', name), `sentinel:${name}\n`);
  fs.writeFileSync(path.join(home, 'config', 'roi.config.json'), 'sentinel:config/roi.config.json\n');
  return { home, scratch };
}

/**
 * Run the `clean` script from package.json the way `npm run clean` does: repo
 * cwd, and only the variables a clean needs (no parent environment).
 */
function runClean(fixture, args = []) {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const command = [pkg.scripts.clean, ...args].join(' ');
  const env = {
    HOME: fixture.scratch,
    PATH: process.env.PATH || '',
    TMPDIR: os.tmpdir(),
    LANG: process.env.LANG || 'C',
    AGENTQ_HOME: fixture.home,
  };
  try {
    const stdout = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', cwd: REPO, env, timeout: 30_000 });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    return { exitCode: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

/** Every file a clean must leave alone, absolute. */
function sentinelPaths(home) {
  return [...SENTINELS.map((name) => path.join(home, 'data', name)), path.join(home, 'config', 'roi.config.json')];
}

test('agentq home init creates the layout and prints the home path', () => {
  const home = tmpdir();
  const result = run(['home', 'init'], { AGENTQ_HOME: home });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`home: ${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  for (const name of fs.readdirSync(EXAMPLES)) {
    assert.ok(fs.existsSync(path.join(home, 'config', name)), `${name} should be seeded`);
    assert.match(result.stdout, new RegExp(`wrote\\s+config/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
  assert.ok(fs.statSync(path.join(home, 'data')).isDirectory());
});

test('a second init keeps the existing files and --force overwrites them', () => {
  const home = tmpdir();
  assert.equal(run(['home', 'init'], { AGENTQ_HOME: home }).exitCode, 0);
  const target = path.join(home, 'config', 'roi.config.json');
  fs.writeFileSync(target, '{"paths":[]}');

  const second = run(['home', 'init'], { AGENTQ_HOME: home });
  assert.equal(second.exitCode, 0, second.stderr);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"paths":[]}');
  assert.match(second.stdout, /kept\s+config\/roi\.config\.json/);

  const forced = run(['home', 'init', '--force'], { AGENTQ_HOME: home });
  assert.equal(forced.exitCode, 0, forced.stderr);
  assert.notEqual(fs.readFileSync(target, 'utf8'), '{"paths":[]}');
  assert.match(forced.stdout, /wrote\s+config\/roi\.config\.json/);
});

test('agentq home prints the resolved path and which config files exist', () => {
  const home = tmpdir();
  const before = run(['home'], { AGENTQ_HOME: home });
  assert.equal(before.exitCode, 0, before.stderr);
  assert.match(before.stdout, new RegExp(`home: ${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(before.stdout, /missing config\/roi\.config\.json/);

  assert.equal(run(['home', 'init'], { AGENTQ_HOME: home }).exitCode, 0);
  const after = run(['home'], { AGENTQ_HOME: home });
  assert.match(after.stdout, /ok\s+config\/roi\.config\.json/);
  assert.doesNotMatch(after.stdout, /missing/);
});

test('agentq home rejects an unknown subcommand', () => {
  const home = tmpdir();
  const result = run(['home', 'nope'], { AGENTQ_HOME: home });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /unknown home command: nope/);
});

test('pick reads runnables, scores, quota and subscriptions from the temp home', () => {
  const fixture = writeRoutingFixture();
  const result = run(['pick', '--json'], fixture.env());
  assert.equal(result.exitCode, 0, result.stderr);
  const picked = JSON.parse(result.stdout);
  assert.equal(picked.default.id, CHEAP_MODEL);
  assert.equal(picked.default.path, 'mistral');
  assert.equal(picked.default.subscriptionState, 'active');
});

test('status opens the queue inside the temp home', () => {
  const fixture = writeRoutingFixture();
  const result = run(['status', '--json'], fixture.env());
  assert.equal(result.exitCode, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.ok(Array.isArray(status), 'an empty queue is an empty task list');
  assert.ok(fs.existsSync(path.join(fixture.home, 'data', 'orchestrator.sqlite')), 'the queue lives in the home');
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'data', 'orchestrator.sqlite')), 'never the checkout');
});

test('npm run clean previews the home files and deletes nothing', () => {
  const fixture = writeCleanFixture();
  const result = runClean(fixture);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`home: ${escaped(fixture.home)}`));
  for (const name of GENERATED) {
    assert.match(result.stdout, new RegExp(`present\\s+data/${escaped(name)}`), `${name} should be listed`);
    assert.ok(fs.existsSync(path.join(fixture.home, 'data', name)), `${name} survives a preview`);
  }
  for (const sentinel of sentinelPaths(fixture.home)) {
    assert.ok(fs.existsSync(sentinel), `${sentinel} is not a clean target`);
  }
  assert.match(result.stdout, /preview only/);
});

test('npm run clean --yes removes the generated files and leaves every sentinel', () => {
  const fixture = writeCleanFixture();
  const result = runClean(fixture, ['--yes']);
  assert.equal(result.exitCode, 0, result.stderr);
  for (const name of GENERATED) {
    assert.match(result.stdout, new RegExp(`deleted\\s+data/${escaped(name)}`), `${name} should be reported`);
    assert.ok(!fs.existsSync(path.join(fixture.home, 'data', name)), `${name} is regenerable`);
  }
  for (const sentinel of sentinelPaths(fixture.home)) {
    assert.ok(fs.existsSync(sentinel), `${sentinel} must survive`);
  }
});

test('npm run clean skips a symlink instead of following it out of data/', () => {
  const fixture = writeCleanFixture();
  const target = path.join(fixture.home, 'outside', 'keep.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'sentinel:outside/keep.json\n');
  const link = path.join(fixture.home, 'data', 'roi-output.json');
  fs.rmSync(link);
  fs.symlinkSync(target, link);

  const preview = runClean(fixture);
  assert.equal(preview.exitCode, 0, preview.stderr);
  assert.match(preview.stdout, /skipped\s+data\/roi-output\.json/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'sentinel:outside/keep.json\n');

  const applied = runClean(fixture, ['--yes']);
  assert.equal(applied.exitCode, 0, applied.stderr);
  assert.match(applied.stdout, /skipped\s+data\/roi-output\.json/);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself stays');
  assert.equal(fs.readFileSync(target, 'utf8'), 'sentinel:outside/keep.json\n');
  assert.ok(!fs.existsSync(path.join(fixture.home, 'data', 'ccagg-daily.csv')), 'regular files still go');
});

test('npm run clean treats a home without data/ as nothing to do', () => {
  const fixture = writeCleanFixture();
  fs.rmSync(path.join(fixture.home, 'data'), { recursive: true });
  const result = runClean(fixture, ['--yes']);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /missing\s+data\/roi-output\.json/);
});
