'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { SqliteSource } = require('./helpers/pinned-issue.js');
const dbModule = require('../src/queue/db.js');
const { drainParallel, runNext } = require('../src/interfaces/cli/agentq.js');

// These tests drive the claim paths in-process: never run the real quota
// collector (the refresh tests inject a fake one).
process.env.AGENTQ_QUOTA_REFRESH = '0';

// Routing reads the runnable list from AGENTQ_HOME. An empty list makes an
// 'auto' retry fail as "no model available" instead of a missing-file error.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-retry-home-'));
fs.mkdirSync(path.join(HOME, 'config'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'config', 'runnables.json'), JSON.stringify({ schemaVersion: 1, runnables: [] }));
process.env.AGENTQ_HOME = HOME;

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-auto-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, '-c', 'user.name=AgentQ Test',
    '-c', 'user.email=agentq@example.test', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' });
  const source = new SqliteSource(path.join(root, 'queue.sqlite'));
  const job = await source.enqueue({ repo, issue: '42', base: 'main', model: 'original/model', trusted: true });
  return { root, repo, source, job };
}

function script(root, name, body) {
  const file = path.join(root, name);
  fs.writeFileSync(file, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  return file;
}

function events(source, id) {
  return dbModule.listTaskEvents(source.db, id).map(event => ({
    ...event,
    payload: JSON.parse(event.payload || 'null'),
  }));
}

// A live SQLite source with single steps replaced. Everything else — the db,
// status(), the untouched sink methods — is inherited from the real source, so
// the assertions read the state the production code actually wrote.
function stubbedSource(inner, { claimNext = null, claim = null, recover = null } = {}) {
  const sink = Object.create(inner.sink);
  if (claim) sink.claim = claim;
  if (recover) sink.recover = recover;
  const stub = Object.create(inner);
  stub.sink = sink;
  if (claimNext) stub.claimNext = (...args) => claimNext(inner.claimNext.bind(inner), ...args);
  return stub;
}

// console.error carries the release audit trail; capture it rather than letting
// the expected failure noise into the test output.
async function capturingStderr(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try {
    const error = await fn().then(() => null, err => err);
    return { error, lines };
  } finally {
    console.error = original;
  }
}

test('retry claim compares the exact failed completion, not just the failed state', async t => {
  const { source, job } = await fixture(t);
  const claimed = await source.claimNext();
  const older = (await source.sink.finish(claimed, { status: 'failed', exit: 7 })).completionId;
  source.requeue({ id: job.id });
  const reclaimed = await source.claimNext();
  const newer = (await source.sink.finish(reclaimed, { status: 'failed', exit: 7 })).completionId;

  await assert.rejects(source.claimRetry(claimed, { completionId: undefined, retryCount: 1, options: {} }), /receipt/i);
  assert.equal(await source.claimRetry(claimed, { completionId: older, retryCount: 1, options: {} }), null);
  assert.equal(source.status()[0].status, 'failed');
  assert.equal(source.status()[0].model, 'original/model');

  const retried = await source.claimRetry(claimed, { completionId: newer, retryCount: 1, options: {} });
  assert.equal(retried.model, 'original/model');
  assert.ok(retried.claim_token, 'the retry must carry its own claim token');
  assert.equal(source.status()[0].status, 'running');
  assert.equal(source.status()[0].claim_token, retried.claim_token);
  // The same receipt cannot claim a second retry.
  assert.equal(await source.claimRetry(claimed, { completionId: newer, retryCount: 1, options: {} }), null);
});

for (const mode of ['serial', 'parallel']) {
  test(`${mode} automatic retries still complete normally without a competing owner`, async t => {
    const { root, source, job } = await fixture(t);
    const marker = path.join(root, 'attempted');
    const executor = script(root, 'executor.sh', `
      if test -f ${JSON.stringify(marker)}; then echo second-attempt-success; exit 0; fi
      touch ${JSON.stringify(marker)}
      echo first-attempt-diagnostic
      echo first-attempt-error >&2
      exit 7
    `);
    const options = { executor, retries: 1, retryBaseMs: 0 };
    const result = mode === 'serial' ? await runNext(source, options) : await drainParallel(source, options, 2);
    if (mode === 'serial') {
      assert.equal(result.status, 'succeeded');
      assert.equal(result.retries, 1);
    } else {
      assert.equal(result.succeeded, 1);
      assert.equal(result.failed, 0);
    }
    assert.equal(source.status()[0].status, 'succeeded');
    const recorded = events(source, job.id);
    assert.equal(recorded.filter(event => event.event === 'claimed').length, 2);
    assert.equal(recorded.filter(event => event.event === 'requeued').length, 1);
    const completed = recorded.filter(event => event.event === 'completed');
    assert.deepEqual(completed.map(event => event.payload.status), ['failed', 'succeeded']);
    const transcript = fs.readFileSync(source.status()[0].log_path, 'utf8');
    assert.match(transcript, /first-attempt-diagnostic/);
    assert.match(transcript, /first-attempt-error/);
    assert.match(transcript, /second-attempt-success/);
    // Two distinct attempts, each announced in the transcript.
    const attemptIds = transcript.match(/--- attempt [0-9a-f-]{36} ---/g) || [];
    assert.equal(attemptIds.length, 2);
  });
}

test('automatic retry cannot execute over a peer that claimed the job during backoff', async t => {
  const { source, job } = await fixture(t);
  const claimed = await source.claimNext();
  const completionId = (await source.sink.finish(claimed, { status: 'failed', exit: 7 })).completionId;

  // An operator requeues the failed job and a PEER claims it while the
  // original worker is still backing off.
  source.requeue({ id: job.id });
  const peer = new SqliteSource(source.dbPath);
  t.after(async () => { await peer.stop(); });
  const peerJob = await peer.claimNext();
  assert.equal(peerJob.id, job.id);

  // The original worker's retry is superseded: no second claim, no second
  // executor in the peer's checkout.
  assert.equal(await source.claimRetry(claimed, { completionId, retryCount: 1, options: {} }), null);
  const [stored] = source.status();
  assert.equal(stored.status, 'running');
  assert.equal(stored.claimed_by, peerJob.claimed_by);
  assert.equal(stored.claim_token, peerJob.claim_token);
  assert.equal(events(source, job.id).filter(event => event.event === 'claimed').length, 2);

  // The peer's completion is accepted; the stale worker's is not.
  await assert.rejects(
    source.sink.finish(claimed, { status: 'succeeded', exit: 0 }),
    /not running or not claimed by this worker/,
  );
  await peer.sink.finish(peerJob, { status: 'succeeded', exit: 0 });
  assert.equal(source.status()[0].status, 'succeeded');
});

test('a retry whose routing fails leaves the task pending, never stranded', async t => {
  const { source, job } = await fixture(t);
  const claimed = await source.claimNext();
  const completionId = (await source.sink.finish(claimed, { status: 'failed', exit: 7 })).completionId;

  // 'auto' with no eligible model throws before the queue is touched.
  await assert.rejects(
    source.claimRetry({ ...claimed, model: 'auto' }, { completionId, retryCount: 1, options: { quotaPath: path.join(os.tmpdir(), 'missing-quota.json') } }),
    /No model available for auto routing/,
  );
  assert.equal(source.status()[0].status, 'failed');
  assert.equal(source.status()[0].model, 'original/model');

  // With a valid receipt the retry still works afterwards.
  const retried = await source.claimRetry(claimed, { completionId, retryCount: 1, options: {} });
  assert.equal(retried.model, 'original/model');
  assert.equal(source.status()[0].status, 'running');
  void job;
});

test('claimRetry respects a non-CLI task attempt budget', async t => {
  const { source, job } = await fixture(t);
  // Same task, but created by the orchestrator with a single attempt.
  source.db.prepare("UPDATE tasks SET source = 'orchestrator', max_attempts = 1 WHERE id = ?").run(job.id);
  const claimed = await source.claimNext();
  const completionId = (await source.sink.finish(claimed, { status: 'failed', exit: 7 })).completionId;
  assert.equal(source.status()[0].status, 'failed');

  // The budget is spent, so no automatic retry is claimed (the local CLI's
  // exemption only covers its own tasks).
  assert.equal(await source.claimRetry(claimed, { completionId, retryCount: 1, options: {} }), null);
  assert.equal(source.status()[0].status, 'failed');
});

test('claimRetry keeps retrying a CLI task the store would cap', async t => {
  const { source, job } = await fixture(t);
  const claimed = await source.claimNext();
  const completionId = (await source.sink.finish(claimed, { status: 'failed', exit: 7 })).completionId;
  // max_attempts is 1 for CLI tasks; the CLI owns the retry policy, so the
  // retry is still claimable and the attempt counter keeps counting.
  const retried = await source.claimRetry(claimed, { completionId, retryCount: 1, options: {} });
  assert.equal(retried.model, 'original/model');
  const [stored] = source.status();
  assert.equal(stored.status, 'running');
  assert.equal(stored.attempts, 2);
  void job;
});

// A claim is committed before any executor exists: the parallel claim path
// resolves the model and writes its audit row afterwards, and the runner
// resolves 'auto' at the top of runOnce. A throw in either place used to leave
// the task 'running' until its lease expired (hours) with no run to report an
// outcome, so each pre-launch failure must release the claim under its own
// proof and then surface the original error.
test('a parallel claim that cannot resolve its model re-pends the task instead of stranding it', async t => {
  const { source, job } = await fixture(t);
  // The claim is real; only the job the caller sees still carries 'auto', the
  // way a remote claim hands it back. This AGENTQ_HOME has no runnable, so the
  // resolution throws before any executor is started.
  const stub = stubbedSource(source, {
    claimNext: async claim => ({ ...(await claim()), model: 'auto' }),
  });

  await assert.rejects(drainParallel(stub, {}, 2), /No model available for auto routing/);

  const [stored] = source.status();
  assert.equal(stored.status, 'pending', 'the task must not stay stranded as running');
  assert.equal(stored.claimed_by, null);
  assert.equal(stored.claim_token, null);
  assert.equal(stored.model, 'original/model', 'a failed resolution must not rewrite the queued model');
  const recovered = events(source, job.id).filter(event => event.event === 'recovered');
  assert.equal(recovered.length, 1);
  assert.match(recovered[0].payload.reason, /No model available for auto routing/);
});

test('a pre-launch claim audit failure re-pends the task instead of stranding it', async t => {
  const { source, job } = await fixture(t);
  const stub = stubbedSource(source, {
    claim: async () => { throw new Error('claim audit write failed'); },
  });

  const { error, lines } = await capturingStderr(() => drainParallel(stub, {}, 2));
  assert.match(error.message, /claim audit write failed/);
  assert.ok(lines.some(line => /job .*claim audit write failed/.test(line)),
    `the release reason must be logged: ${lines.join(' | ')}`);

  const [stored] = source.status();
  assert.equal(stored.status, 'pending');
  assert.equal(stored.claimed_by, null);
  assert.equal(stored.claim_token, null);
  const recovered = events(source, job.id).filter(event => event.event === 'recovered');
  assert.equal(recovered.length, 1);
  assert.match(recovered[0].payload.reason, /claim audit write failed/);
});

test('a pre-launch release leaves a replacement claim held by another worker untouched', async t => {
  const { source, job } = await fixture(t);
  const peer = new SqliteSource(source.dbPath);
  t.after(async () => { await peer.stop(); });
  let peerJob = null;
  let staleToken = null;
  // Recorded, then delegated: the assertions below prove a release was
  // ATTEMPTED under the stale proof, and that the real fenced write changed
  // nothing.
  const realRecover = source.sink.recover.bind(source.sink);
  const releases = [];

  const stub = stubbedSource(source, {
    claim: async claimed => {
      // Between this claim and its audit write the claim's lease expires and a
      // peer claims the same task. The release that follows runs under the
      // STALE proof and must not touch the peer's run.
      staleToken = claimed.claim_token;
      assert.ok(dbModule.recoverTask(source.db, claimed.id, {
        claimedBy: claimed.claimed_by,
        claimToken: claimed.claim_token,
        reason: 'lease expired',
      }));
      peerJob = await peer.claimNext();
      assert.equal(peerJob.id, job.id);
      throw new Error('claim audit write failed');
    },
    recover: async (claimed, err, opts) => {
      releases.push({ claimed, err, opts });
      return realRecover(claimed, err, opts);
    },
  });

  await assert.rejects(drainParallel(stub, {}, 2), /claim audit write failed/);

  assert.equal(releases.length, 1, 'the stranded claim must be released');
  assert.equal(releases[0].claimed.claim_token, staleToken, 'the release runs under the stale proof');
  assert.equal(releases[0].opts.retryable, true, 'nothing launched, so the release is retryable');
  const [stored] = source.status();
  assert.equal(stored.status, 'running', 'the replacement claim still owns the task');
  assert.equal(stored.claimed_by, peerJob.claimed_by);
  assert.equal(stored.claim_token, peerJob.claim_token);
  assert.ok(!stored.result);
  assert.equal(
    events(source, job.id).filter(event => event.event === 'recovered').length, 1,
    'only the simulated lease expiry recovered the task; the stale release was fenced out',
  );

  // The peer still owns the task: its completion is accepted.
  await peer.sink.finish(peerJob, { status: 'succeeded', exit: 0 });
  assert.equal(source.status()[0].status, 'succeeded');
});

test('an ambiguous claim failure releases nothing because no claim is known', async t => {
  const { source } = await fixture(t);
  let releases = 0;
  const stub = stubbedSource(source, {
    claimNext: async () => { throw new Error('socket hang up'); },
    recover: async () => { releases += 1; },
  });

  await assert.rejects(drainParallel(stub, {}, 2), /socket hang up/);

  assert.equal(releases, 0, 'an ambiguous claim acknowledgement is not a claim to release');
  const [stored] = source.status();
  assert.equal(stored.status, 'pending');
  assert.equal(stored.claimed_by, null);
});

test('a pre-launch release that itself fails still surfaces the original error', async t => {
  const { source, job } = await fixture(t);
  const stub = stubbedSource(source, {
    claim: async () => { throw new Error('claim audit write failed'); },
    recover: async () => { throw new Error('orchestrator unreachable'); },
  });

  const { error, lines } = await capturingStderr(() => drainParallel(stub, {}, 2));
  assert.match(error.message, /claim audit write failed/, 'the original error must win');
  assert.ok(lines.some(line => /failed to release the claim/.test(line)),
    `the failed release must be logged: ${lines.join(' | ')}`);
  assert.equal(events(source, job.id).filter(event => event.event === 'recovered').length, 0);
});

test('a model resolution failure before launch re-pends the claim instead of stranding it', async t => {
  const { source, job } = await fixture(t);
  const stub = stubbedSource(source, {
    claimNext: async claim => ({ ...(await claim()), model: 'auto' }),
  });

  await assert.rejects(runNext(stub, {}), /No model available for auto routing/);

  const [stored] = source.status();
  assert.equal(stored.status, 'pending');
  assert.equal(stored.claimed_by, null);
  assert.equal(stored.claim_token, null);
  assert.equal(stored.model, 'original/model');
  const recovered = events(source, job.id).filter(event => event.event === 'recovered');
  assert.equal(recovered.length, 1);
  assert.match(recovered[0].payload.reason, /No model available for auto routing/);
});

test('a pre-launch release failure in the runner still surfaces the original error', async t => {
  const { source } = await fixture(t);
  const stub = stubbedSource(source, {
    claimNext: async claim => ({ ...(await claim()), model: 'auto' }),
    recover: async () => { throw new Error('orchestrator unreachable'); },
  });

  const { error, lines } = await capturingStderr(() => runNext(stub, {}));
  assert.match(error.message, /No model available for auto routing/);
  assert.ok(lines.some(line => /failed to release the claim/.test(line)),
    `the failed release must be logged: ${lines.join(' | ')}`);
});
