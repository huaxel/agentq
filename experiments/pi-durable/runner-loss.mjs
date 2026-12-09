// Offline success-publication experiment. No live queue, callbacks or billing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import store from '../../src/queue/db.js';
import { SqliteSource, taskToJob } from '../../src/queue/sources.js';
import { runVerify } from '../../src/runners/execute.js';
import { pilot, verify } from './pilot.mjs';

// Journal only verified finish intents, in the trusted runner's disposable DB.
// This experiment has exactly one task per queue. The production schema is unchanged.
function interrupt(source, cut) {
  const finish = source.sink.finish.bind(source.sink);
  source.sink.finish = async (job, result) => {
    assert.equal(result.verified, 1);
    assert.equal(result.status, 'succeeded');
    const db = source.db;
    db.exec('CREATE TABLE pilot_finish(id TEXT PRIMARY KEY, worker TEXT NOT NULL, token TEXT NOT NULL, payload TEXT NOT NULL)');
    const insert = db.prepare(`INSERT INTO pilot_finish SELECT id, claimed_by, claim_token, ? FROM tasks
      WHERE id=? AND status='running' AND claimed_by=? AND claim_token=? AND lease_expires_at>?`);
    assert.equal(insert.run(JSON.stringify(result), job.id, job.claimed_by, job.claim_token, new Date().toISOString()).changes, 1);
    if (cut === 'after') await finish(job, result);
    // Kill the actual process executing executeJob. No finally or simulated exception.
    process.kill(process.pid, 'SIGKILL');
  };
}

function state(db) {
  const intent = db.prepare('SELECT * FROM pilot_finish').get();
  assert.ok(intent?.token);
  return { intent, result: JSON.parse(intent.payload), row: store.getTask(db, intent.id) };
}

async function recover(queue) {
  const source = new SqliteSource(queue);
  try {
    const { intent, result, row } = state(source.db);
    const accepted = JSON.parse(row.result);
    if (row.status === 'succeeded' && accepted?.attempt_id === result.attemptId && accepted.worktree === result.worktree
      && accepted.input_sha256 === result.inputSha256 && accepted.verified === 1) return 'already accepted';
    if (row.status !== 'running' || row.claimed_by !== intent.worker || row.claim_token !== intent.token ||
      !(Date.parse(row.lease_expires_at) > Date.now())) return 'stale';
    // Never replay a command from a saved payload. Check the git blob and the
    // delivered bytes with the same fixed fixture verifier before publishing.
    if (!runVerify(verify, result.worktree).passed) return 'artifact changed';
    const job = { ...taskToJob(row), claimed_by: intent.worker, claim_token: intent.token };
    // finish checks this original token again inside the completion transaction.
    const receipt = await source.sink.finish(job, result);
    assert.equal(receipt.status, 'succeeded');
    return 'accepted';
  } finally { await source.stop(); }
}

const self = fileURLToPath(import.meta.url);
function probe(cut, condition = 'current') {
  const parent = mkdtempSync(join(tmpdir(), 'agentq-runner-loss-'));
  try {
    const start = spawnSync(process.execPath, [self, 'start', parent, cut], { encoding: 'utf8', timeout: 45000 });
    if (start.error) throw start.error;
    assert.equal(start.signal, 'SIGKILL', start.stderr);
    const dirs = readdirSync(parent);
    assert.equal(dirs.length, 1);
    const queue = join(parent, dirs[0], 'queue.sqlite');
    const db = store.openDb(queue);
    try {
      const { intent, result, row } = state(db);
      assert.equal(row.status, cut === 'after' ? 'succeeded' : 'running');
      const before = row.result;
      if (condition === 'reassigned') {
        assert.ok(store.failTask(db, intent.id, 'operator cancelled', { claimToken: intent.token }));
        store.requeueTask(db, intent.id);
        const next = store.claimTaskById(db, intent.id, intent.worker);
        assert.ok(next?.claim_token && next.claim_token !== intent.token);
      } else if (condition === 'damaged') writeFileSync(join(result.worktree, 'artifact'), 'wrong');
      const restart = () => {
        const p = spawnSync(process.execPath, [self, 'recover', queue], { encoding: 'utf8', timeout: 10000 });
        if (p.error) throw p.error;
        assert.equal(p.status, 0, p.stderr);
        return p.stdout.trim();
      };
      const expected = condition === 'reassigned' ? 'stale' : condition === 'damaged' ? 'artifact changed'
        : cut === 'before' ? 'accepted' : 'already accepted';
      assert.equal(restart(), expected);
      const firstReceipt = store.getTask(db, intent.id).result;
      assert.equal(restart(), expected === 'accepted' ? 'already accepted' : expected);
      const final = store.getTask(db, intent.id);
      assert.equal(final.result, firstReceipt, 'repeat recovery must not replace the receipt');
      const count = db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND event='completed'").get(intent.id).n;
      assert.equal(count, condition === 'current' ? 1 : 0);
      if (condition === 'current') {
        assert.equal(final.status, 'succeeded');
        assert.equal(final.attempts, 1);
        assert.equal(JSON.parse(final.result).attempt_id, result.attemptId);
        if (cut === 'after') assert.equal(final.result, before);
      } else {
        assert.equal(final.status, 'running');
        assert.equal(final.result, null);
      }
      assert.equal(readFileSync(join(dirname(result.session), 'observations'), 'utf8'), 'interrupted\n');
      console.log(`runner loss ${cut} commit (${condition}): ${expected}; ${count} completion event(s)`);
    } finally { db.close(); }
  } finally { rmSync(parent, { force: true, recursive: true }); }
}

switch (process.argv[2]) {
  case 'start': await pilot(true, null, { parent: process.argv[3], configureSink: source => interrupt(source, process.argv[4]) }); break;
  case 'recover': console.log(await recover(process.argv[3])); break;
  default: probe('before'); probe('after'); probe('before', 'reassigned'); probe('before', 'damaged');
}
