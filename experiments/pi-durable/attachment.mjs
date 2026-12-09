import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import jobState from '../../src/queue/job-state.js';

const self = fileURLToPath(import.meta.url);
const lockArgs = mode => ['--nonblock', '--conflict-exit-code', '73', '--no-fork', 'attempt.lock', process.execPath, self, mode];

async function openSession(hold) {
  appendFileSync('opens', 'open\n');
  const h = await Harness.open(await openNodeSqliteStorage('attempt.sqlite'), { models: createModels(), registry: createRegistry() }, ctx);
  try {
    const root = await h.root(ctx);
    if (!hold) { console.log(root.id); return; }
    // Ordinary tool process: same process group, no inherited lock descriptor.
    const child = spawn(process.execPath, [self, 'tool'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const [ready] = await once(child, 'message');
    assert.equal(ready, 'tool-ready');
    process.send({ root: root.id, pid: process.pid });
    await once(child, 'exit');
  } finally { await h.close(ctx); }
}

async function probe() {
  const cwd = mkdtempSync(join(tmpdir(), 'agentq-attachment-'));
  let owner;
  try {
    owner = spawn('flock', lockArgs('hold'), { cwd, detached: true, timeout: 15000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
    // The descendant inherits the stdout pipe: close waits for both writers.
    owner.stdout.resume();
    const closed = once(owner, 'close');
    const [ready] = await Promise.race([once(owner, 'message'), closed.then(() => { throw Error('owner exited before ready'); })]);
    assert.equal(ready.pid, owner.pid);
    assert.ok(ready.root != null);
    const tryOpen = () => spawnSync('flock', lockArgs('reopen'), { cwd, encoding: 'utf8', timeout: 5000 });
    const contender = tryOpen();
    assert.equal(contender.status, 73, contender.stderr);
    assert.equal(readFileSync(join(cwd, 'opens'), 'utf8'), 'open\n');

    const state = join(cwd, 'queue.sqlite');
    jobState.writePidFile(state, 'probe', owner.pid);
    // Like a short-lived cancel CLI: no long-lived timer in the test parent.
    const cancel = spawnSync(process.execPath, [self, 'cancel', String(owner.pid)], { cwd, encoding: 'utf8', timeout: 5000 });
    assert.equal(cancel.status, 0, cancel.stderr);
    const [code, signal] = await closed;
    assert.equal(code, null);
    assert.equal(signal, 'SIGTERM');
    assert.equal(readFileSync(join(cwd, 'tool-exit'), 'utf8'), 'SIGTERM');
    const reopened = tryOpen();
    assert.equal(reopened.status, 0, reopened.stderr);
    assert.equal(reopened.stdout.trim(), String(ready.root));
    assert.equal(readFileSync(join(cwd, 'opens'), 'utf8'), 'open\nopen\n');
    console.log('same claim: contender blocked before open; owner and tool received TERM; original root reopened');
  } finally {
    if (owner?.pid && owner.exitCode === null && owner.signalCode === null) {
      try { process.kill(-owner.pid, 'SIGKILL'); } catch { /* already stopped */ }
    }
    rmSync(cwd, { force: true, recursive: true });
  }
}

switch (process.argv[2]) {
  case 'hold': await openSession(true); break;
  case 'reopen': await openSession(false); break;
  case 'tool':
    process.on('SIGTERM', () => { writeFileSync('tool-exit', 'SIGTERM'); process.exit(0); });
    // Fail rather than hang if group cancellation ever misses this child.
    setTimeout(() => process.exit(2), 10000);
    process.send('tool-ready');
    break;
  case 'cancel': {
    const pid = Number(process.argv[3]);
    assert.equal(jobState.readPidFile('queue.sqlite', 'probe'), pid);
    assert.deepEqual(jobState.cancelJob('queue.sqlite', 'probe'), { cancelled: true, pid });
    break;
  }
  default: await probe();
}
