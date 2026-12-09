import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import store from '../../src/queue/db.js';
import { runVerify } from '../../src/runners/execute.js';

// The queue result is the publication point. Git only holds immutable content:
// retaining a candidate is not the same as accepting it for a task.
const dir = mkdtempSync(join(tmpdir(), 'agentq-publication-'));
const objects = join(dir, 'objects.git');
const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
const git = (args, opts = {}) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env, ...opts }).trim();
const inStore = (...args) => git(['--git-dir', objects, ...args]);

function verifyCandidate(label, answer) {
  const work = join(dir, label);
  mkdirSync(work);
  writeFileSync(join(work, 'answer'), answer);
  writeFileSync(join(work, 'author'), label);
  const indexed = (...args) => git(['--git-dir', objects, '--work-tree', work, ...args], {
    cwd: work, env: { ...env, GIT_INDEX_FILE: join(dir, `${label}.index`) },
  });
  indexed('add', '--', 'answer', 'author');
  const tree = indexed('write-tree');

  // Deliberately dirty the producer's directory. The verifier must read the
  // captured tree, not the latest files, even for the winning attempt.
  writeFileSync(join(work, 'answer'), 'changed after capture');
  const checkout = join(dir, `${label}-verify`);
  mkdirSync(checkout);
  indexed('read-tree', tree);
  indexed('checkout-index', '--all', `--prefix=${checkout}/`);
  const check = runVerify('test "$(cat answer)" = 42', checkout);
  if (!check.passed) return null;
  // Pin by content, not by task or branch. Stale attempts cannot redirect an
  // accepted result by advancing a mutable name.
  inStore('update-ref', `refs/candidates/${tree}`, tree);
  return Object.freeze({ tree, verified: true, status: 'succeeded' });
}

const path = join(dir, 'queue.sqlite');
let db = store.openDb(path);
try {
  git(['init', '--bare', '--quiet', objects]);
  store.initSchema(db);
  const { id } = store.createTask(db, { kind: 'prompt', prompt: 'produce 42', model: 'faux' });
  function claim() {
    const row = store.claimTaskById(db, id, 'worker');
    assert.ok(row?.claim_token);
    return { claimedBy: row.claimed_by, claimToken: row.claim_token };
  }
  const old = claim();
  assert.equal(verifyCandidate('bad', 'wrong'), null, 'negative verification control');
  const first = verifyCandidate('original', '42');
  assert.ok(first);
  assert.equal(store.getTask(db, id).result, null);

  // Interleave after verification and before completion. Both attempts use
  // the same worker name; the token must be what distinguishes them.
  assert.ok(store.recoverTask(db, id, old));
  const current = claim();
  assert.notEqual(current.claimToken, old.claimToken);
  const stale = () => store.completeTask(db, id, first, old);
  assert.throws(stale, /not running or not claimed/);
  assert.equal(store.getTask(db, id).result, null);
  const second = verifyCandidate('replacement', '42');
  assert.ok(second);
  assert.notEqual(second.tree, first.tree);
  store.completeTask(db, id, second, current);
  assert.throws(stale, /not running or not claimed/);

  db.close();
  db = store.openDb(path);
  const row = store.getTask(db, id);
  assert.equal(row.status, 'succeeded');
  const { tree } = JSON.parse(row.result);
  assert.equal(tree, second.tree);
  assert.equal(inStore('cat-file', '-t', tree), 'tree');
  assert.equal(inStore('show', `${tree}:author`), 'replacement');
  assert.equal(inStore('show', `${tree}:answer`), '42');
  console.log('publication: bad tree failed verification; stale tree refused before and after acceptance; persisted result resolves to verified replacement');
} finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
