// Same-host process loss only. Everything lives under a private temporary queue.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import store from '../../src/queue/db.js';
import { decideLaunch } from './entry-gate.mjs';
import { pilot } from './pilot.mjs';

const childDir = (root, prefix) => readdirSync(root).find(name => name.startsWith(prefix));
async function until(get) {
  const end = Date.now() + 12000;
  for (;;) {
    const value = get();
    if (value) return value;
    assert.ok(Date.now() < end, 'timed out waiting for fixture');
    await delay(15);
  }
}
function lockStatus(dir) {
  const p = spawnSync('flock', ['-n', '-E', '73', join(dir, 'driver.lock'), '/bin/sh', '-c', ':'], {timeout: 2000});
  if (p.error) throw p.error;
  assert.ok([0, 73].includes(p.status));
  return p.status;
}
function adopt(dir, b) {
  const child = spawnSync('flock', ['-n', '-E', '73', '--no-fork', join(dir, 'driver.lock'), process.execPath,
    fileURLToPath(new URL('./adopt.mjs', import.meta.url)), b.queue, b.id, dir], { encoding: 'utf8', timeout: 8000 });
  if (child.error) throw child.error;
  if (child.status === 73) return 'busy';
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}
async function probe(reassign, adoption = null) {
  const parent = mkdtempSync(join(tmpdir(), 'agentq-orphan-'));
  const runner = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run', parent], {stdio: 'inherit'});
  const closed = once(runner, 'exit');
  let db, dir;
  try {
    dir = await until(() => {
      const root = childDir(parent, 'agentq-pilot-');
      if (!root) return;
      const claim = childDir(join(parent, root), 'claim-');
      if (claim && existsSync(join(parent, root, claim, 'mid-write'))) return join(parent, root, claim);
    });
    assert.ok(runner.kill('SIGKILL'));
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    assert.equal(lockStatus(dir), 73, 'dead runner does not imply free executor');
    const b = JSON.parse(readFileSync(join(dir, 'binding.json')));
    if (adoption) assert.equal(adopt(dir, b), 'busy');
    db = store.openDb(b.queue);
    assert.equal(store.getTask(db, b.id).claim_token, b.token);
    const launch = db.prepare('SELECT * FROM pilot_claim WHERE id=? AND token=?').get(b.id, b.token);
    assert.equal(launch.dir, dir);
    assert.equal(launch.phase, 'entered');
    assert.equal(decideLaunch(db, launch, 'withdrawn'), false, 'entered work cannot be withdrawn as unused');
    assert.ok(!existsSync(launch.slot), 'binding exists before the executor writes a result');
    let token = b.token;
    if (reassign) {
      assert.ok(store.recoverTask(db, b.id, {claimedBy: b.worker, claimToken: b.token}));
      token = store.claimTaskById(db, b.id, b.worker).claim_token;
      assert.ok(token && token !== b.token);
    }
    assert.equal(readFileSync(join(dir, 'artifact'), 'utf8'), 'begin\n');
    writeFileSync(join(dir, 'release-tool'), '');
    await until(() => lockStatus(dir) === 0);
    assert.equal(readFileSync(join(dir, 'artifact'), 'utf8'), 'begin\nend\n');
    assert.equal(existsSync(join(dir, 'observations')), !reassign);
    const trees = join(dir, 'trees');
    if (reassign) assert.equal(existsSync(trees), false);
    else {
      const names = readdirSync(trees);
      assert.equal(names.length, 1);
      assert.equal(readFileSync(join(trees, names[0], 'artifact'), 'utf8'), 'begin\nend\n');
    }
    const row = store.getTask(db, b.id);
    assert.equal(row.claim_token, token);
    assert.equal(row.status, 'running');
    assert.equal(row.result, null);
    if (adoption) {
      // Leave a newer, valid result from a different slot for the same task.
      const sibling = mkdtempSync(join(dirname(dirname(launch.slot)), `agentq-result-${b.id}-00000000-0000-4000-8000-000000000000-`));
      copyFileSync(launch.slot, join(sibling, 'result.json'));
      if (adoption === 'missing') rmSync(launch.slot);
      if (adoption === 'damaged') writeFileSync(join(trees, readdirSync(trees)[0], 'artifact'), 'wrong');
      if (adoption === 'stale') {
        assert.ok(store.recoverTask(db, b.id, {claimedBy: b.worker, claimToken: b.token}));
        assert.notEqual(store.claimTaskById(db, b.id, b.worker).claim_token, b.token);
      }
      const expected = {missing: 'missing or invalid result', current: 'accepted', damaged: 'verification failed', stale: 'stale'}[adoption];
      assert.equal(adopt(dir, b), expected);
      const receipt = store.getTask(db, b.id).result;
      assert.equal(adopt(dir, b), adoption === 'current' ? 'already accepted' : expected);
      const final = store.getTask(db, b.id);
      assert.equal(final.result, receipt);
      assert.equal(final.status, adoption === 'current' ? 'succeeded' : 'running');
      if (adoption === 'current') {
        assert.equal(final.attempts, 1);
        assert.equal(JSON.parse(receipt).attempt_id, launch.attempt);
        assert.equal(JSON.parse(receipt).verification.exit_code, 0);
      } else assert.equal(receipt, null);
      const events = db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND event='completed'").get(b.id);
      assert.equal(events.n, adoption === 'current' ? 1 : 0);
      console.log(`orphan adoption (${adoption}): ${expected}; ${events.n} completion event(s)`);
      return;
    }
    console.log(`mid-tool runner loss (${reassign ? 'reassigned' : 'current'}): lock busy, orphan finished write; ${reassign ? 'no candidate' : 'candidate left unverified'}, no queue result`);
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) { runner.kill('SIGKILL'); await closed; }
    if (dir && existsSync(dir)) {
      writeFileSync(join(dir, 'release-tool'), '');
      await until(() => lockStatus(dir) === 0);
    }
    db?.close();
    rmSync(parent, {recursive: true, force: true});
  }
}
if (process.argv[2] === 'run') await pilot(true, null, {parent: process.argv[3], pauseMidWrite: true});
else if (process.argv[2] === 'adopt') { for (const mode of ['current', 'damaged', 'stale', 'missing']) await probe(false, mode); }
else { await probe(false); await probe(true); }
