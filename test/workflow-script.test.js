'use strict';
/**
 * pi-workflow.sh embeds untrusted issue text into a generated JS workflow.
 * Shell quoting (${var@Q}) is not valid JavaScript and breaks on every
 * apostrophe or newline — issue text must be JSON-encoded instead. These
 * content assertions guard the encoding (the full generation needs gh/pi,
 * so it is verified out-of-band). Run with `npm test`.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'pi-workflow.sh'), 'utf8');

// The wrappers are only standalone when the parent is not running them as a
// queued job: a leaked AGENTQ_PINNED_INPUT/AGENTQ_JOB_ID would take the pinned
// or queued branch and silently skip the standalone issue validation.
const STANDALONE_ENV = { ...process.env };
delete STANDALONE_ENV.AGENTQ_PINNED_INPUT;
delete STANDALONE_ENV.AGENTQ_JOB_ID;

function runWrapper(name, args, options = {}) {
  return spawnSync('bash', [path.join(ROOT, name), ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    ...options,
  });
}

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: Match literal shell expansions in the wrapper source.
test('pi-workflow.sh JSON-encodes issue text for JS embedding, not @Q', () => {
  assert.ok(!SCRIPT.includes('${title@Q}'), 'shell @Q quoting is invalid JavaScript');
  assert.ok(!SCRIPT.includes('${body@Q}'));
  assert.ok(SCRIPT.includes('jq -Rs'), 'issue text must be JSON-encoded via stdin rather than oversized arguments');
});

test('pi-workflow.sh JSON-encodes the stop condition', () => {
  // A raw single-quoted interpolation breaks on apostrophes and allows JS
  // injection into the workflow pi executes.
  assert.ok(!SCRIPT.includes("STOP_CONDITION = '${AGENTQ_STOP_WHEN}'"));
  assert.ok(SCRIPT.includes('const STOP_CONDITION = ${STOP_JS}'));
});

test('pi-workflow.sh JSON-encodes the issue title in the generated meta', () => {
  // The title is untrusted issue text; a raw interpolation into the
  // single-quoted description literal allows a title like
  // `x'); console.log(1); ('` to break out of the string literal. The body
  // and stop condition are jq-encoded; the title must be too (TITLE_JS).
  assert.ok(!SCRIPT.includes("description: 'Implement GitHub issue #${ISSUE}: ${title}'"));
  assert.ok(SCRIPT.includes("'Implement GitHub issue #${ISSUE}: ' + ${TITLE_JS}"));
});

// biome-ignore-end lint/suspicious/noTemplateCurlyInString: End of literal shell source checks.

// Variables through which a caller (or CI) hands a checkout to git. Scrubbed so
// the fixture below decides whether there is a repository, not the ambient one.
const GIT_REPO_DISCOVERY_ENV = [
  'BASE_BRANCH',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

for (const wrapper of ['pi-task.sh', 'claude-task.sh', 'pi-workflow.sh']) {
  test(`${wrapper} validates the standalone issue number before calling gh`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-standalone-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const called = path.join(dir, 'gh-called');
    // Any gh invocation proves the validation ran too late.
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ntouch ${JSON.stringify(called)}\nexit 99\n`, { mode: 0o755 });

    // A rejected subject must be refused on its own: before BASE or the repo
    // root are resolved, so neither an ambient BASE_BRANCH nor a detached HEAD
    // (the CI checkout) decides the outcome. Run from a directory that is not a
    // repository with repo discovery removed, so a partial git preflight would
    // fail with git's own error instead of exit 2.
    const cwd = path.join(dir, 'cwd');
    fs.mkdirSync(cwd);
    const env = { ...STANDALONE_ENV, PATH: `${bin}${path.delimiter}${STANDALONE_ENV.PATH}` };
    for (const name of GIT_REPO_DISCOVERY_ENV) delete env[name];
    // Keeps git from walking above the fixture when TMPDIR is itself inside a
    // repository.
    env.GIT_CEILING_DIRECTORIES = dir;

    for (const subject of ['not-a-number', '0', '-5', '12abc']) {
      const result = runWrapper(wrapper, [subject, 'test/model'], { cwd, env });
      assert.equal(result.status, 2, `${wrapper} ${subject}: ${result.stderr}`);
      assert.match(result.stderr, /standalone mode needs a positive issue number/);
      // A git refusal (fatal: ...) is not the validation refusal.
      assert.doesNotMatch(result.stderr, /fatal:/, `${wrapper} ${subject}: ${result.stderr}`);
      assert.equal(fs.existsSync(called), false, `${wrapper} must not call gh for ${subject}`);
    }
  });
}

test('pi-workflow.sh passes a valid standalone issue number through to gh', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-workflow-standalone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const called = path.join(dir, 'gh-called');
  // 99 is distinguishable from the validation's 2.
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ntouch ${JSON.stringify(called)}\nexit 99\n`, { mode: 0o755 });

  // gh is reached only after BASE/root are computed (a repo is required), and
  // the worktree is created afterwards, so a throwaway repo keeps the real
  // checkout untouched.
  const repo = path.join(dir, 'repo');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(repo);
  fs.mkdirSync(tmp);
  const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);

  const result = runWrapper('pi-workflow.sh', ['42', 'test/model'], {
    cwd: repo,
    env: {
      ...STANDALONE_ENV,
      PATH: `${bin}${path.delimiter}${STANDALONE_ENV.PATH}`,
      TMPDIR: tmp,
    },
  });
  assert.equal(fs.existsSync(called), true, `gh was never called: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /standalone mode needs a positive issue number/);
  // It is the gh failure (99) that ended the run, not a validation refusal.
  assert.equal(result.status, 99, `expected the gh failure to be the exit status: ${result.stderr}`);
});

for (const [wrapper, usage] of [
  ['pi-task.sh', /usage: pi-task\.sh <issue-number\|task-id> <provider\/model>/],
  ['claude-task.sh', /usage: claude-task\.sh <issue-number\|task-id> <provider\/model>/],
  ['pi-workflow.sh', /usage: pi-workflow\.sh <issue-number> <provider\/model>/],
]) {
  test(`${wrapper} requires an explicit model instead of defaulting to a dropped subscription`, () => {
    const source = fs.readFileSync(path.join(ROOT, wrapper), 'utf8');
    assert.doesNotMatch(source, /MODEL="\$\{2:-[^}]+\}"/, 'a silent model default spends a subscription the caller may have dropped');

    // A missing model is a usage error, not a fallback. agentq always passes
    // the resolved model as the second argument.
    const missing = runWrapper(wrapper, ['42']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, usage);

    // A flag in the model position must not be mistaken for a model id.
    const flag = runWrapper(wrapper, ['42', '--agentq-pinned-input']);
    assert.equal(flag.status, 2);
    assert.match(flag.stderr, usage);

    const none = runWrapper(wrapper, []);
    assert.equal(none.status, 2);
    assert.match(none.stderr, usage);
  });
}
