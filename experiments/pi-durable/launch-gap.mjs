import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import store from '../../src/queue/db.js';
import { decideLaunch } from './entry-gate.mjs';
import { pilot } from './pilot.mjs';

if (process.argv[2] === 'cut') {
  await pilot(true, null, { parent: process.argv[3], pauseMidWrite: true, configureSink(source) {
    const record = source.sink.recordExecutorLaunch;
    source.sink.recordExecutorLaunch = async (...args) => {
      await record(...args);
      process.kill(process.pid, 'SIGKILL'); // after commit, before runAsync spawns
    };
  } });
} else {
  const parent = mkdtempSync(join(tmpdir(), 'agentq-launch-gap-'));
  let db;
  try {
    const cut = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'cut', parent], {encoding: 'utf8', timeout: 10000});
    if (cut.error) throw cut.error;
    assert.equal(cut.signal, 'SIGKILL', cut.stderr);
    const roots = readdirSync(parent);
    assert.equal(roots.length, 1);
    db = store.openDb(join(parent, roots[0], 'queue.sqlite'));
    const launch = db.prepare('SELECT * FROM pilot_claim').get();
    assert.equal(launch.phase, 'prepared');
    const row = store.getTask(db, launch.id);
    assert.equal(row.claim_token, launch.token);
    assert.ok(decideLaunch(db, launch, 'withdrawn'));
    assert.equal(decideLaunch(db, launch, 'withdrawn'), false);
    // Deliberately deliver the original launch late, with the correct claim,
    // result slot and pinned input. Only the withdrawal should keep it out.
    const late = spawnSync(join(launch.dir, 'launch'), [launch.id, row.model, '--agentq-pinned-input'], {
      input: row.prompt, encoding: 'utf8', timeout: 8000,
      env: {...process.env, AGENTQ_JOB_ID: launch.id, AGENTQ_INPUT_SHA256: launch.digest, AGENTQ_RESULT: launch.slot},
    });
    if (late.error) throw late.error;
    assert.equal(late.status, 1, late.stderr);
    assert.match(late.stderr, /AssertionError.*executor entry refused/);
    for (const name of ['attempt.json', 'session.sqlite', 'artifact']) assert.equal(existsSync(join(launch.dir, name)), false);
    assert.equal(existsSync(launch.slot), false);
    const after = store.getTask(db, row.id);
    assert.equal(after.status, 'running');
    assert.equal(after.claim_token, launch.token);
    assert.equal(after.result, null);
    console.log('pre-spawn runner loss: launch withdrawn; delayed executor refused before Durable, claim unchanged');
  } finally { db?.close(); rmSync(parent, {recursive: true, force: true}); }
}
