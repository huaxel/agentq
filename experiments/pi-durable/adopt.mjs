// Called under the original flock, only for the trusted, single-attempt fixture.
import { realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import store from '../../src/queue/db.js';
import { SqliteSource, taskToJob } from '../../src/queue/sources.js';
import results from '../../src/runners/result-file.js';
import { runVerify } from '../../src/runners/execute.js';
import { verify } from './pilot.mjs';

async function adopt(queue, id, dir) {
  const source = new SqliteSource(queue);
  try {
    const binding = source.db.prepare('SELECT * FROM pilot_claim WHERE id=? AND dir=?').get(id, dir);
    const row = store.getTask(source.db, id);
    if (!binding?.token || !row) return 'unknown';
    const log = source.sink.jobLogPath(id);
    const attemptId = binding.attempt;
    if (row.status === 'succeeded' && JSON.parse(row.result)?.attempt_id === attemptId) return 'already accepted';
    const owns = r => r.status === 'running' && r.claim_token === binding.token && r.claimed_by === binding.worker && Date.parse(r.lease_expires_at) > Date.now();
    if (!owns(row)) return 'stale';
    const result = results.readResultFile(binding.slot, {uid: process.getuid(), notBefore: binding.started});
    if (!result.ok) return 'missing or invalid result';
    const {worktree, session} = result.value;
    const tree = basename(worktree ?? '');
    if (!/^[a-f0-9]{40}$/.test(tree) || worktree !== join(binding.dir, 'trees', tree) || realpathSync(worktree) !== worktree || session !== join(binding.dir, 'session.sqlite')) return 'wrong candidate';
    const started = new Date().toISOString();
    const check = runVerify(verify, worktree);
    if (!check.passed) return 'verification failed';
    if (!owns(store.getTask(source.db, id))) return 'stale';
    // No executor exit was observed by recovery. Do not invent one.
    await source.sink.finish(taskToJob(row), { attemptId, inputSha256: binding.digest, status: 'succeeded',
      exit: null, worktree, session, log, verified: 1, verification: {command: verify, exit_code: check.exitCode,
        started_at: started, finished_at: new Date().toISOString(), candidate_tree: tree, recovered: true} });
    return 'accepted';
  } finally { await source.stop(); }
}
console.log(await adopt(...process.argv.slice(2)));
