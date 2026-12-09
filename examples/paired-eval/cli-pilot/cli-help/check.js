'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

function cli(...args) {
  const result = spawnSync(process.execPath, ['bin/agentq.js', ...args], { encoding: 'utf8', timeout: 5000 });
  if (result.error) throw result.error;
  return result;
}

// Prove the CLI starts, before testing new behavior.
assert.equal(cli('--help').status, 0);
for (const args of [['review', 'add', '--help'], ['enqueue', '-h'], ['paths', 'gaps', '--help']]) {
  const result = cli(...args);
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  assert.match(result.stdout, /Usage:/);
}
const bad = cli('review', '--no-such-option');
assert.notEqual(bad.status, 0);
assert.match(bad.stderr, /Unknown option for review/);
