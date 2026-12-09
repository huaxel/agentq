// Only invoked by pilot.mjs inside its synthetic queue and private namespace.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { decideLaunch } from './entry-gate.mjs';
import inputs from '../../src/core/task-input.js';
import results from '../../src/runners/result-file.js';

const [dir, subject, model, flag] = process.argv.slice(2);
assert.equal(process.pid, 1);
assert.equal(flag, '--agentq-pinned-input');
assert.equal(process.env.AGENTQ_JOB_ID, subject);
assert.equal(model, 'faux/faux-1');
const input = inputs.readPinnedTaskInput();
const b = JSON.parse(readFileSync(join(dir, 'binding.json'), 'utf8'));
assert.equal(input.sha256, b.digest);
assert.equal(b.id, subject);
const db = new DatabaseSync(b.queue, { readOnly: !b.pauseMidWrite });
function requireOwner() {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(subject);
  assert.ok(b.token && row?.status === 'running' && row.claim_token === b.token &&
    row.claimed_by === b.worker && Date.parse(row.lease_expires_at) > Date.now(), 'claim no longer current');
}
try {
  requireOwner();
  if (b.pauseMidWrite) assert.ok(decideLaunch(db, {...b, dir, slot: process.env.AGENTQ_RESULT}, 'entered'), 'executor entry refused');
  const session = join(dir, 'session.sqlite');
  const attempt = { session, requestId: b.requestId, prompt: input.body,
    crashAfterWrite: b.complete, pauseMidWrite: b.pauseMidWrite, pauseForSupervisorLoss: Boolean(b.supervisorLoss) };
  const reattach = process.env.AGENTQ_PILOT_REATTACH === '1';
  const bindingPath = join(dir, 'attempt.json');
  if (reattach) {
    assert.deepEqual(JSON.parse(readFileSync(bindingPath, 'utf8')), attempt);
    assert.ok(statSync(session).size > 0);
    assert.ok(Number.isSafeInteger(JSON.parse(readFileSync(join(dir, 'submission.id'), 'utf8'))));
  } else writeFileSync(bindingPath, JSON.stringify(attempt), { flag: 'wx' });
  const driver = fileURLToPath(new URL('./submission.mjs', import.meta.url));
  for (const phase of reattach ? ['reopen'] : ['start', 'reopen']) {
    requireOwner();
    const child = spawnSync(process.execPath, [driver, phase, 'true'], { cwd: dir, timeout: 10000, encoding: 'utf8',
      stdio: b.supervisorLoss && phase === 'start' ? ['ignore', 'inherit', 'inherit'] : 'pipe' });
    if (child.error) throw child.error;
    if (phase === 'start') assert.equal(child.signal, 'SIGKILL', child.stderr);
    else assert.equal(child.status, 0, child.stderr);
  }
  requireOwner();
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '--bare', '--quiet', 'objects.git');
  const indexed = (...args) => git('--git-dir=objects.git', '--work-tree=.', ...args);
  indexed('add', '--', 'artifact');
  const tree = indexed('write-tree');
  indexed('update-ref', `refs/candidates/${tree}`, tree);
  const view = join(dir, 'trees', tree);
  mkdirSync(view, { recursive: true });
  indexed('checkout-index', '--all', `--prefix=${view}/`);
  results.writeResultFile(process.env.AGENTQ_RESULT, { version: 1, session, worktree: view, stop: false });
} finally { db.close(); }
