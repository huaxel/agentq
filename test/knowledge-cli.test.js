'use strict';
/**
 * `kf` as a process. The interesting contract is not the printed table but
 * what a caller can branch on: `--root` scopes the read to a store the caller
 * names, the exit code says valid/invalid, and the store is left untouched.
 *
 * Each test builds its own temp store and a temp HOME; the CLI is spawned with
 * only HOME, PATH, TMPDIR, USER and LANG in its environment, so it cannot read
 * the operator's config or the repository's `knowledge/` store.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const KF = path.join(__dirname, '..', 'bin', 'kf.js');

/** A temp root with the store files written and an empty HOME for the CLI. */
function store(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-cli-'));
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  }
  return root;
}

/** `env -i`: the CLI may see only these five variables. */
function cliEnv(root) {
  return {
    HOME: path.join(root, 'home'),
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    TMPDIR: path.join(root, 'home'),
    USER: 'agentq-test',
    LANG: 'C.UTF-8',
  };
}

function runKf(root, args) {
  const result = spawnSync(process.execPath, [KF, ...args], {
    encoding: 'utf8',
    env: cliEnv(root),
    timeout: 30_000,
  });
  assert.equal(result.error, undefined, result.error && result.error.message);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Every path and byte under `root`, so a command's writes are visible. */
function fingerprint(root) {
  const out = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full) + '=' + fs.readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return out;
}

const validSkill = {
  id: 'reconcile-revenue',
  owner: 'finance-ops',
  trigger: 'Build the monthly revenue report',
  does_not_apply: ['single-customer questions'],
  oracle: 'deterministic',
  definition_of_done: 'Total reconciles to the ledger within 0.5 percent',
  verified_at: '2026-01-05',
  discriminators: ['ledger export present'],
  stop_conditions: ['ledger total differs by more than 0.5 percent'],
  steps: [{ action: 'fetch the ledger table', verify: 'row count is non-zero' }],
};

test('kf validate --root reports a clean temp store and exits 0', (t) => {
  const root = store(t, { 'artifacts/skills/reconcile-revenue.json': validSkill });
  const before = fingerprint(root);

  const result = runKf(root, ['validate', '--root', root]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  // One artifact, so `--root` reached the temp store and not the checkout.
  assert.match(result.stdout, /0 error\(s\), 0 warning\(s\) across 1 artifacts/);
  assert.deepEqual(fingerprint(root), before, 'validate must not write to the store');
});

test('kf validate --root exits 1 and names the rule when a store is invalid', (t) => {
  const root = store(t, {
    'artifacts/skills/invalid-skill.json': Object.assign({}, validSkill, {
      id: 'invalid-skill',
      does_not_apply: [],
    }),
  });
  const before = fingerprint(root);

  const result = runKf(root, ['validate', '--root', root]);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /ERROR\s+invalid-skill\s+does_not_apply is empty/);
  assert.match(result.stdout, /1 error\(s\), \d+ warning\(s\) across 1 artifacts/);
  // The failure is reported as a finding, not a stack trace.
  assert.doesNotMatch(result.stderr, /\n\s+at /);
  assert.deepEqual(fingerprint(root), before);
});
