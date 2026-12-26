'use strict';

/**
 * The task runner contract: package.json scripts are the source of truth, and
 * the justfile is only a thin alias layer over them. A Makefile is gone on
 * purpose (one runner, one lockfile), so this test fails if either drifts back.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');

/** Parse the justfile into { recipe: [command lines] }. */
function readJustfile() {
  const source = fs.readFileSync(path.join(ROOT, 'justfile'), 'utf8');
  /** @type {Map<string, string[]>} */
  const recipes = new Map();
  let current = null;
  for (const line of source.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      const match = line.match(/^([A-Za-z0-9_-]+)(?:\s+\*?[A-Z_]+)?\s*:/);
      current = match ? match[1] : null;
      if (current) recipes.set(current, []);
      continue;
    }
    if (current) recipes.get(current).push(line.trim());
  }
  return recipes;
}

test('there is exactly one task runner: npm scripts', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'Makefile')), false, 'the Makefile is deleted; use npm run');
  assert.equal(fs.existsSync(path.join(ROOT, 'makefile')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'GNUmakefile')), false);
});

test('package.json owns the gate and hands ROI commands to the ROI package', () => {
  assert.equal(pkg.scripts.ci, 'npm run check');
  assert.equal(pkg.scripts.refresh, 'roi-refresh');
  assert.equal(pkg.scripts.tracker, 'roi-tracker');
});

test('every justfile recipe is a thin alias for an npm command', () => {
  const recipes = readJustfile();
  assert.ok(recipes.size >= 7, `expected the alias recipes, saw ${recipes.size}`);
  for (const [name, body] of recipes) {
    assert.ok(body.length > 0, `${name} has no command`);
    for (const command of body) {
      assert.match(
        command,
        /^npm (run [a-z:*-]+( --)?|ci|test)/,
        `${name}: "${command}" must call an npm script, not do work of its own`,
      );
    }
  }
});

test('the justfile aliases the documented workflows', () => {
  const recipes = readJustfile();
  for (const name of ['ci', 'check', 'lint', 'typecheck', 'test', 'knowledge', 'install']) {
    assert.ok(recipes.has(name), `missing justfile recipe: ${name}`);
  }
});

test('the package bin map points at real entry points', () => {
  for (const [name, target] of Object.entries(pkg.bin)) {
    assert.ok(fs.existsSync(path.join(ROOT, target)), `bin ${name} points at a missing file: ${target}`);
  }
  assert.equal(pkg.bin.agentq, 'bin/agentq.js');
  assert.equal(pkg.bin['agentq-mcp'], 'bin/agentq-mcp.js');
});
