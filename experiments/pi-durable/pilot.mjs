import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteSource } from '../../src/queue/sources.js';
import store from '../../src/queue/db.js';
import inputs from '../../src/core/task-input.js';
import { executeJob } from '../../src/runners/execute.js';

// Verify the immutable Git object as well as the supplied checkout, not just
// the executor's 'done' answer. No commands or paths come from the spec.
export const verify = `set -eu
objects=../../objects.git
tree=$(basename "$PWD")
expected=$(printf 'begin\\nend\\n' | git --git-dir="$objects" hash-object --stdin)
actual=$(git --git-dir="$objects" rev-parse "$tree:artifact")
checked=$(git --git-dir="$objects" hash-object artifact)
test "$actual" = "$expected" && test "$checked" = "$expected"`;

export async function pilot(complete, supervisorLoss = null, { parent = tmpdir(), configureSink, pauseMidWrite = false } = {}) {
  const root = mkdtempSync(join(parent, 'agentq-pilot-'));
  const queue = join(root, 'queue.sqlite');
  const source = new SqliteSource(queue);
  try {
    const repo = join(root, 'workspace');
    mkdirSync(repo);
    const spec = inputs.createInlineTaskInput('Artifact fixture', 'Write the two lines begin and end.');
    const { id } = store.createTask(source.db, { kind: 'spec', repo, prompt: JSON.stringify(spec),
      model: 'faux/faux-1', max_attempts: supervisorLoss === 'reassign' || pauseMidWrite ? 2 : 1, trust_level: 'trusted_agent' });
    const job = await source.claimById({ id });
    assert.ok(job?.claim_token);
    const dir = mkdtempSync(join(root, 'claim-'));
    if (pauseMidWrite) {
      source.db.exec(`CREATE TABLE pilot_claim(id TEXT NOT NULL, token TEXT NOT NULL, worker TEXT NOT NULL,
        dir TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, attempt TEXT UNIQUE NOT NULL, slot TEXT UNIQUE NOT NULL,
        started INTEGER NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('prepared','entered','withdrawn')), PRIMARY KEY(id, token))`);
      source.sink.recordExecutorLaunch = (launchJob, {attemptId, resultPath, executorStartedAt}) => {
        const insert = source.db.prepare(`INSERT INTO pilot_claim SELECT id, claim_token, claimed_by, ?, ?, ?, ?, ?, 'prepared' FROM tasks
          WHERE id=? AND status='running' AND claim_token=? AND claimed_by=? AND lease_expires_at>?`);
        assert.equal(insert.run(dir, spec.sha256, attemptId, resultPath, executorStartedAt, launchJob.id,
          launchJob.claim_token, launchJob.claimed_by, new Date().toISOString()).changes, 1);
      };
    }
    writeFileSync(join(dir, 'binding.json'), JSON.stringify({ queue, id, digest: spec.sha256,
      worker: job.claimed_by, token: job.claim_token, requestId: randomUUID(), complete, supervisorLoss, pauseMidWrite }), { mode: 0o600 });
    symlinkSync(fileURLToPath(new URL('./pilot-executor.mjs', import.meta.url)), join(dir, 'executor.mjs'));
    const executor = join(dir, 'launch');
    writeFileSync(executor, `#!/bin/sh
set -eu
dir=$(dirname "$0")
exec flock -n --no-fork "$dir/driver.lock" unshare --user --map-root-user --pid --fork --kill-child -- node "$dir/executor.mjs" "$dir" "$@"
`, { mode: 0o700 });
    let command = executor;
    if (supervisorLoss) {
      command = join(dir, 'fault-injector');
      symlinkSync(fileURLToPath(new URL('./supervisor-loss.mjs', import.meta.url)), join(dir, 'fault.mjs'));
      writeFileSync(command, '#!/bin/sh\nset -eu\ndir=$(dirname "$0")\nexec node "$dir/fault.mjs" "$dir" "$@"\n', { mode: 0o700 });
    }
    configureSink?.(source);
    const running = executeJob(job, { executor: command, verify, timeout: 30000, runnables: [] }, source, { preclaimedModel: job.model });
    if (supervisorLoss === 'reassign') {
      await assert.rejects(running, /not running or not claimed/);
      assert.match(readFileSync(source.sink.jobLogPath(id), 'utf8'), /claim no longer current/);
      const row = store.getTask(source.db, id);
      assert.equal(row.status, 'running');
      assert.equal(row.claimed_by, job.claimed_by);
      assert.notEqual(row.claim_token, job.claim_token);
      assert.equal(row.attempts, 2);
      assert.equal(row.result, null);
      assert.equal(existsSync(join(dir, 'observations')), false);
      assert.equal(existsSync(join(dir, 'objects.git')), false);
      console.log('supervisor loss: stale restart refused; replacement claim still running, no accepted artifact');
      return;
    }
    const result = await running;
    const expected = complete ? 'succeeded' : 'unverified';
    assert.equal(result.status, expected, readFileSync(source.sink.jobLogPath(id), 'utf8'));
    await source.stop();
    const db = store.openDb(queue);
    try {
      const row = store.getTask(db, id);
      const receipt = JSON.parse(row.result);
      assert.equal(row.status, expected);
      assert.equal(row.attempts, 1, 'driver crash must not consume another queue claim');
      assert.equal(receipt.input_sha256, spec.sha256);
      assert.equal(receipt.verified, Number(complete));
      assert.equal(receipt.verification.exit_code, complete ? 0 : 1);
      assert.equal(receipt.result_file, null);
      assert.equal(receipt.session, join(dir, 'session.sqlite'));
      assert.equal(readFileSync(join(dir, 'observations'), 'utf8'), 'interrupted\n');
      const tree = basename(receipt.worktree);
      assert.equal(receipt.worktree, join(dir, 'trees', tree));
      const bytes = execFileSync('git', ['--git-dir', join(dir, 'objects.git'), 'show', `${tree}:artifact`], { encoding: 'utf8' });
      assert.equal(bytes, complete ? 'begin\nend\n' : 'begin\n');
      console.log(`${supervisorLoss ? 'supervisor loss' : 'driver loss'}: one claim, same submission resumed after SIGKILL, ${bytes.length} artifact bytes, queue=${row.status}`);
    } finally { db.close(); }
  } finally { await source.stop(); rmSync(root, { force: true, recursive: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'supervisor-loss') {
    await pilot(true, 'resume');
    await pilot(true, 'reassign');
  } else {
    await pilot(true);
    await pilot(false);
  }
}
