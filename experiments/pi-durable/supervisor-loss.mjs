// Fault injector outside the attempt's PID namespace. Never run on a live job.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import store from '../../src/queue/db.js';

const [dir, ...args] = process.argv.slice(2);
const launch = join(dir, 'launch');
const b = JSON.parse(readFileSync(join(dir, 'binding.json'), 'utf8'));
assert.equal(b.id, process.env.AGENTQ_JOB_ID);
assert.ok(['resume', 'reassign'].includes(b.supervisorLoss));
const input = readFileSync(0);
const first = spawn(launch, args, { stdio: ['pipe', 'pipe', 'inherit'], timeout: 15000, killSignal: 'SIGKILL' });
const closed = once(first, 'close');
first.stdin.end(input);
let cut = false;
for await (const line of createInterface({ input: first.stdout })) {
  if (line !== 'pilot: unsafe tool awaiting supervisor loss') continue;
  // The tool itself announces this point. SIGKILL the unshare launcher we
  // spawned: --kill-child takes down PID 1 (the supervisor) and its live tool.
  assert.equal(cut, false);
  assert.equal(first.kill('SIGKILL'), true);
  cut = true;
}
assert.ok(cut, 'supervisor exited before reaching the intended interruption');
assert.deepEqual(await closed, [null, 'SIGKILL']);
assert.equal(readFileSync(join(dir, 'artifact'), 'utf8'), 'begin\nend\n');
if (b.supervisorLoss === 'reassign') {
  const db = store.openDb(b.queue);
  try {
    assert.ok(store.recoverTask(db, b.id, { claimedBy: b.worker, claimToken: b.token }));
    const next = store.claimTaskById(db, b.id, b.worker);
    assert.ok(next?.claim_token && next.claim_token !== b.token);
  } finally { db.close(); }
}
// Start a fresh namespace under the same lock. No tool output, task graph or
// submission handle is passed in memory; the new supervisor must reopen it.
const second = spawnSync(launch, args, { input, stdio: ['pipe', 'inherit', 'inherit'], timeout: 15000,
  env: { ...process.env, AGENTQ_PILOT_REATTACH: '1' } });
if (second.error) throw second.error;
process.exitCode = second.status ?? 1;
