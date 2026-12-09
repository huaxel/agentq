#!/usr/bin/env node
'use strict';

/**
 * Orchestrator worker client tests — tests the OrchestratorWorker class
 * by spinning up a real server and exercising the worker API.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDb, initSchema, createTask: createRawTask, claimNextTask, claimTaskById, recoverTask } = require('../src/queue/db.js');
const { pinnedTask } = require('./helpers/pinned-issue.js');
const createTask = (db, task) => createRawTask(db, pinnedTask(task));
const { createServer } = require('../src/interfaces/http/server.js');
const { OrchestratorWorker, CLAIM_PROOF_HEADER } = require('../src/queue/worker.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-worker-'));
}

function makeServer() {
  const root = tmpdir();
  const dbPath = path.join(root, 'test.sqlite');
  const db = openDb(dbPath);
  initSchema(db);
  const server = createServer(db);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, db, port: addr.port, root });
    });
  });
}

function closeServer({ server, db }) {
  return new Promise((resolve) => {
    server.close(() => {
      db.close();
      resolve();
    });
  });
}

function makeWorker(port, id = 'test-worker') {
  return new OrchestratorWorker(`http://127.0.0.1:${port}`, id);
}

// --- Registration ---

test('Worker registers itself with the server', async () => {
  const { server, db, port } = await makeServer();
  try {
    const worker = makeWorker(port);
    const result = await worker.register({ name: 'test', capabilities: ['coding'] });
    assert.ok(result);
    assert.equal(result.id, 'test-worker');
    assert.equal(result.name, 'test');

    // Verify in DB
    const workers = require('../src/queue/db.js').listWorkers(db);
    assert.ok(workers.some(w => w.id === 'test-worker' && w.name === 'test'));
  } finally { await closeServer({ server, db }); }
});

// --- Heartbeat ---

test('Worker heartbeat updates last_seen', async () => {
  const { server, db, port } = await makeServer();
  try {
    const worker = makeWorker(port);
    await worker.register({ name: 'hb-test' });

    const before = require('../src/queue/db.js').listWorkers(db).find(w => w.id === 'test-worker');
    const lastSeen = before.last_seen;

    // Wait a moment, then send heartbeat
    await new Promise(r => setTimeout(r, 50));
    await worker.heartbeat();

    const after = require('../src/queue/db.js').listWorkers(db).find(w => w.id === 'test-worker');
    assert.ok(after.last_seen >= lastSeen);
  } finally { await closeServer({ server, db }); }
});

test('startHeartbeat / stopHeartbeat manage periodic heartbeats', async () => {
  const { server, db, port } = await makeServer();
  try {
    const worker = makeWorker(port, 'heartbeat-test');
    await worker.register({ name: 'heartbeat-test' });

    const before = require('../src/queue/db.js').listWorkers(db).find(w => w.id === 'heartbeat-test');

    // Start heartbeat
    worker.startHeartbeat();
    assert.ok(worker.heartbeatTimer);

    // Wait for a few heartbeats
    await new Promise(r => setTimeout(r, 100));

    // Stop heartbeat
    worker.stopHeartbeat();
    assert.equal(worker.heartbeatTimer, null);

    const after = require('../src/queue/db.js').listWorkers(db).find(w => w.id === 'heartbeat-test');
    assert.ok(after.last_seen >= before.last_seen);
  } finally { await closeServer({ server, db }); }
});

// --- Claim and complete ---

test('Worker claims a task and completes it', async () => {
  const { server, db, port } = await makeServer();
  try {
    const task = createTask(db, { kind: 'prompt', prompt: 'worker task' });

    const worker = makeWorker(port);
    const claimed = await worker.claimNext();
    assert.ok(claimed);
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.status, 'running');
    assert.equal(claimed.claimed_by, 'test-worker');

    await worker.complete(task.id, { status: 'succeeded', branch: 'main' }, { claimToken: claimed.claim_token });

    const final = require('../src/queue/db.js').getTask(db, task.id);
    assert.equal(final.status, 'succeeded');
    assert.ok(final.finished_at);
  } finally { await closeServer({ server, db }); }
});

test('Worker reports task failure', async () => {
  const { server, db, port } = await makeServer();
  try {
    const task = createTask(db, { kind: 'prompt', prompt: 'fail task' });

    const worker = makeWorker(port);
    const claimed = await worker.claimNext();
    assert.ok(claimed);

    await worker.fail(task.id, 'test failure', { retryable: false, claimToken: claimed.claim_token });

    const final = require('../src/queue/db.js').getTask(db, task.id);
    assert.equal(final.status, 'failed');
    const result = JSON.parse(final.result);
    assert.ok(result.error);
  } finally { await closeServer({ server, db }); }
});

test('Worker returns null when no tasks available', async () => {
  const { server, db, port } = await makeServer();
  try {
    const worker = makeWorker(port);
    const claimed = await worker.claimNext();
    assert.equal(claimed, null);
  } finally { await closeServer({ server, db }); }
});

test('Worker claims with worker ID propagation', async () => {
  const { server, db, port } = await makeServer();
  try {
    createTask(db, { kind: 'prompt', prompt: 'named claim' });

    const worker = makeWorker(port, 'named-worker');
    const claimed = await worker.claimNext();
    assert.ok(claimed);
    assert.equal(claimed.claimed_by, 'named-worker');
  } finally { await closeServer({ server, db }); }
});

// --- Enqueue and get task ---

test('Worker enqueues a subtask', async () => {
  const { server, db, port } = await makeServer();
  try {
    // Worker enqueue always sets source = workerId (overrides any passed source)
    const worker = makeWorker(port, 'enqueuer');
    await worker.register({ name: 'enqueuer' });

    const enqueued = await worker.enqueue({
      kind: 'subtask',
      prompt: 'spawned subtask',
    });
    assert.ok(enqueued);
    assert.equal(enqueued.kind, 'subtask');
    // Worker enqueue always overwrites source with its workerId
    assert.equal(enqueued.source, 'enqueuer');

    const task = require('../src/queue/db.js').getTask(db, enqueued.id);
    assert.ok(task);
    assert.equal(task.prompt, 'spawned subtask');
  } finally { await closeServer({ server, db }); }
});

test('Worker gets task status', async () => {
  const { server, db, port } = await makeServer();
  try {
    const task = createTask(db, { kind: 'prompt', prompt: 'status check' });

    const worker = makeWorker(port);
    const status = await worker.getTask(task.id);
    assert.ok(status);
    assert.equal(status.id, task.id);
    assert.equal(status.prompt, 'status check');
  } finally { await closeServer({ server, db }); }
});

// --- Approval workflow via worker ---

test('Worker approves a task', async () => {
  const { server, db, port } = await makeServer();
  try {
    const task = createTask(db, { kind: 'prompt', prompt: 'approve via worker', approval_required: 1 });

    const worker = makeWorker(port);
    const result = await worker.approveTask(task.id, 'worker-lead');
    assert.ok(result);
    assert.equal(result.approved_by, 'worker-lead');
    assert.equal(result.approval_required, 0);
  } finally { await closeServer({ server, db }); }
});

test('Worker rejects a task', async () => {
  const { server, db, port } = await makeServer();
  try {
    const task = createTask(db, { kind: 'prompt', prompt: 'reject via worker', approval_required: 1 });

    const worker = makeWorker(port);
    const result = await worker.rejectTask(task.id, 'bad idea');
    assert.ok(result);
    assert.equal(result.status, 'rejected');
  } finally { await closeServer({ server, db }); }
});

test('Worker lists pending approvals', async () => {
  const { server, db, port } = await makeServer();
  try {
    const dbM = require('../src/queue/db.js');
    createTask(db, { kind: 'prompt', prompt: 'needs approval 1', approval_required: 1 });
    createTask(db, { kind: 'prompt', prompt: 'needs approval 2', approval_required: 1 });
    createTask(db, { kind: 'prompt', prompt: 'already approved', approval_required: 1 });
    const approvedTask = dbM.listTasks(db).find(t => t.prompt === 'already approved');
    dbM.approveTask(db, approvedTask.id, 'lead');

    const worker = makeWorker(port);
    const approvals = await worker.listPendingApprovals({ limit: 10 });
    assert.ok(Array.isArray(approvals));
    assert.equal(approvals.length, 2);
  } finally { await closeServer({ server, db }); }
});

// --- Drain loop ---

test('Worker drain processes tasks until queue is empty', async () => {
  const { server, db, port } = await makeServer();
  try {
    // Pre-populate tasks
    const t1 = createTask(db, { kind: 'prompt', prompt: 'drain 1' });
    const t2 = createTask(db, { kind: 'prompt', prompt: 'drain 2' });

    const worker = makeWorker(port);
    const processed = [];
    const count = await worker.drain(async (task) => {
      processed.push(task.id);
      await worker.complete(task.id, { status: 'succeeded' }, { claimToken: task.claim_token });
    });

    assert.equal(count, 2);
    assert.equal(processed.length, 2);
    assert.ok(processed.includes(t1.id));
    assert.ok(processed.includes(t2.id));
  } finally { await closeServer({ server, db }); }
});

test('Worker drain with maxTasks limits processing', async () => {
  const { server, db, port } = await makeServer();
  try {
    createTask(db, { kind: 'prompt', prompt: 'drain 1' });
    createTask(db, { kind: 'prompt', prompt: 'drain 2' });
    createTask(db, { kind: 'prompt', prompt: 'drain 3' });

    const worker = makeWorker(port);
    let count = 0;
    const processed = await worker.drain(async (task) => {
      count++;
      await worker.complete(task.id, { status: 'succeeded' }, { claimToken: task.claim_token });
    }, { maxTasks: 1 });

    assert.equal(processed, 1);
    assert.equal(count, 1);
  } finally { await closeServer({ server, db }); }
});

// --- Utilization ---

test('Worker gets utilization for a provider', async () => {
  const { server, db, port } = await makeServer();
  try {
    require('../src/queue/db.js').setRateLimit(db, { provider: 'util-worker', metric: 'concurrent', limit_val: 10 });
    require('../src/queue/db.js').leaseResource(db, {
      id: 'util-wl', provider: 'util-worker', metric: 'concurrent', amount: 3,
      task_id: 't1', expires_at: new Date(Date.now() + 3600000).toISOString(),
    });

    const worker = makeWorker(port);
    const util = await worker.getUtilization('util-worker');
    assert.ok(util);
    assert.ok(Array.isArray(util));
    assert.ok(util.some(u => u.provider === 'util-worker' && u.used === 3));
  } finally { await closeServer({ server, db }); }
});

// --- Error handling ---

test('Worker handles server errors gracefully', async () => {
  const { server, db, port } = await makeServer();
  try {
    const worker = makeWorker(port, 'error-test');
    await worker.register({ name: 'error-test' });

    // Try to claim from empty queue — should return null, not throw
    const claimed = await worker.claimNext();
    assert.equal(claimed, null);
  } finally { await closeServer({ server, db }); }
});

test('Worker drain on empty queue returns 0', async () => {
  const { server, db, port } = await makeServer();
  try {
    const worker = makeWorker(port);
    const count = await worker.drain(async (task) => {
      // Should never be called
      assert.fail('should not process any tasks');
    });
    assert.equal(count, 0);
  } finally { await closeServer({ server, db }); }
});

test('Heartbeat renews the held task lease by the claimed length', async () => {
  // A long claim lease (agentq uses 12.5 h so a network/loop stall cannot
  // lose the claim) must survive heartbeats: the worker reports the lease
  // length it claimed with, and the server renews by that — not by the
  // fixed 60-minute default, which would shrink the claim on the first beat
  // and let recoverExpiredTasks duplicate a live long job.
  const { server, db, port } = await makeServer();
  try {
    createTask(db, { kind: 'github_issue', prompt: 'long job' });
    const worker = makeWorker(port, 'lease-worker');
    await worker.register({ name: 'lease-worker' });

    const task = await worker.claimNext({ leaseMinutes: 750 });
    assert.ok(task, 'expected a task to claim');

    await worker.heartbeat();
    const renewed = db.prepare('SELECT lease_expires_at, last_heartbeat_at FROM tasks WHERE id = ?').get(task.id);
    assert.ok(renewed.last_heartbeat_at, 'heartbeat should be recorded on the task');
    const renewedMs = Date.parse(renewed.lease_expires_at) - Date.now();
    // ~750 minutes, not ~60: allow clock slack but reject a 60-minute renewal.
    assert.ok(renewedMs > 700 * 60 * 1000, `lease renewed for ${Math.round(renewedMs / 60000)}min, expected ~750min`);
    assert.ok(renewedMs < 760 * 60 * 1000, `lease renewed for ${Math.round(renewedMs / 60000)}min, expected ~750min`);
  } finally { await closeServer({ server, db }); }
});

test('Default claim after a long claim does not inherit the long lease', async () => {
  // The worker must renew a default-lease claim with the DEFAULT lease (60
  // min), not the 750 min cached from an earlier long claim — and an empty
  // claim must not disturb the cache (a bogus 15-min cache would show up in
  // the renewal below).
  const { server, db, port } = await makeServer();
  try {
    const long = createTask(db, { kind: 'github_issue', prompt: 'long job' });
    const short = createTask(db, { kind: 'workflow', prompt: 'short job' });
    const worker = makeWorker(port, 'lease-reset-worker');
    await worker.register({ name: 'lease-reset-worker' });

    const a = await worker.claimNext({ kind: 'github_issue', leaseMinutes: 750 });
    assert.ok(a && a.id === long.id);

    // Empty claim with an explicit lease: nothing is claimed, so the cache
    // must keep the value of the claim the worker still holds.
    const none = await worker.claimNext({ kind: 'github_issue', leaseMinutes: 15 });
    assert.equal(none, null);

    const b = await worker.claimNext({ kind: 'workflow' }); // default lease (server: 60 min)
    assert.ok(b && b.id === short.id);

    await worker.heartbeat();
    const leaseB = db.prepare('SELECT lease_expires_at FROM tasks WHERE id = ?').get(b.id);
    const renewedMs = Date.parse(leaseB.lease_expires_at) - Date.now();
    // Renewed by ~60 min (this claim's lease), not 750 (stale cache) or 15
    // (cache polluted by the empty claim).
    assert.ok(renewedMs > 55 * 60 * 1000 && renewedMs < 70 * 60 * 1000,
      `default-claim lease renewed for ${Math.round(renewedMs / 60000)}min, expected ~60min`);
  } finally { await closeServer({ server, db }); }
});

// --- Claim proof and per-claim lease tracking ---

test('a heartbeat renews each held claim by its own duration and nothing else', async () => {
  const { server, db, port } = await makeServer();
  try {
    const long = createTask(db, { kind: 'github_issue', prompt: 'long job' });
    const short = createTask(db, { kind: 'workflow', prompt: 'short job' });
    // A peer's claim on a third task: no heartbeat of ours may renew it.
    const peer = createTask(db, { kind: 'prompt', prompt: 'peer job' });
    const peerClaim = claimTaskById(db, peer.id, 'peer-worker', {});
    assert.ok(peerClaim && peerClaim.id === peer.id);
    db.prepare("UPDATE tasks SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(peer.id);

    const worker = makeWorker(port, 'parallel-worker');
    await worker.register({ name: 'parallel-worker' });
    const a = await worker.claimNext({ kind: 'github_issue', leaseMinutes: 750 });
    const b = await worker.claimNext({ kind: 'workflow', leaseMinutes: 15 });
    assert.ok(a && a.id === long.id);
    assert.ok(b && b.id === short.id);
    assert.equal(worker.claims.size, 2, 'each claim is tracked separately');

    await worker.heartbeat();

    const leaseOf = id => db.prepare('SELECT lease_expires_at FROM tasks WHERE id = ?').get(id).lease_expires_at;
    const minutesFromNow = id => (Date.parse(leaseOf(id)) - Date.now()) / 60_000;
    assert.ok(minutesFromNow(a.id) > 700, `long claim renewed for ${Math.round(minutesFromNow(a.id))}min, expected ~750`);
    assert.ok(minutesFromNow(b.id) > 10 && minutesFromNow(b.id) < 20,
      `short claim renewed for ${Math.round(minutesFromNow(b.id))}min, expected ~15`);
    assert.equal(leaseOf(peer.id), '2020-01-01T00:00:00.000Z', "a peer's claim keeps its own lease");
  } finally { await closeServer({ server, db }); }
});

test('a heartbeat with no held claim is worker presence only', async () => {
  const { server, db, port } = await makeServer();
  try {
    // A claim under this worker's own name, made outside the worker object:
    // a bare worker name is not proof of holding it.
    const task = createTask(db, { kind: 'prompt', prompt: 'not ours to renew' });
    const claim = claimNextTask(db, 'idle-worker', {});
    assert.ok(claim && claim.id === task.id);
    db.prepare(`
      UPDATE tasks SET lease_expires_at = '2020-01-01T00:00:00.000Z', last_heartbeat_at = NULL
      WHERE id = ?
    `).run(task.id);

    const worker = makeWorker(port, 'idle-worker');
    await worker.register({ name: 'idle-worker' });
    await worker.heartbeat();

    const workerRow = require('../src/queue/db.js').listWorkers(db).find(w => w.id === 'idle-worker');
    assert.ok(workerRow.last_seen, 'presence is still recorded');
    const row = db.prepare('SELECT lease_expires_at, last_heartbeat_at FROM tasks WHERE id = ?').get(task.id);
    assert.equal(row.lease_expires_at, '2020-01-01T00:00:00.000Z', 'no lease is renewed without a proof');
    assert.equal(row.last_heartbeat_at, null);
  } finally { await closeServer({ server, db }); }
});

test('complete reports under the passed proof and releases only that claim', async () => {
  const { server, db, port } = await makeServer();
  try {
    const first = createTask(db, { kind: 'prompt', prompt: 'reported' });
    const worker = makeWorker(port, 'proof-worker');
    const claim = await worker.claimNext();
    assert.ok(claim && claim.id === first.id);
    assert.ok(claim.claim_token, 'the claim response carries the proof the report is fenced with');
    assert.equal(worker.claims.get(first.id).claimToken, claim.claim_token);

    await worker.complete(first.id, { status: 'succeeded' }, { claimToken: claim.claim_token });
    assert.equal(require('../src/queue/db.js').getTask(db, first.id).status, 'succeeded');
    assert.equal(worker.claims.has(first.id), false, 'an acknowledged report releases tracking');

    const second = createTask(db, { kind: 'prompt', prompt: 'reported later' });
    const next = await worker.claimNext();
    assert.ok(next && next.id === second.id);
    // A report under the wrong proof is refused, and the live claim keeps its
    // tracking so the next heartbeat still renews it.
    await assert.rejects(worker.complete(second.id, { status: 'succeeded' }, { claimToken: 'not-the-proof' }),
      err => err.status === 400);
    assert.equal(worker.claims.has(second.id), true);
    assert.equal(require('../src/queue/db.js').getTask(db, second.id).status, 'running');

    await worker.complete(second.id, { status: 'succeeded' }, { claimToken: next.claim_token });
    assert.equal(require('../src/queue/db.js').getTask(db, second.id).status, 'succeeded');
  } finally { await closeServer({ server, db }); }
});

test('fail reports under the passed proof, so a stale claim cannot fail a newer run', async () => {
  const { server, db, port } = await makeServer();
  try {
    const task = createTask(db, { kind: 'prompt', prompt: 'failed once' });
    const worker = makeWorker(port, 'fail-proof-worker');
    const claim = await worker.claimNext();
    assert.ok(claim && claim.id === task.id);
    const staleProof = claim.claim_token;

    // The claim is re-pended and taken again by the same worker: a new claim,
    // a new proof, and the old report is no longer this run's to make.
    recoverTask(db, task.id, { claimedBy: 'fail-proof-worker', claimToken: staleProof, reason: 'test' });
    const second = await worker.claimNext();
    assert.ok(second && second.id === task.id);
    assert.notEqual(second.claim_token, staleProof);

    await assert.rejects(worker.fail(task.id, 'late report', { retryable: false, claimToken: staleProof }),
      err => err.status === 400);
    const stillRunning = require('../src/queue/db.js').getTask(db, task.id);
    assert.equal(stillRunning.status, 'running');
    assert.equal(stillRunning.claim_token, second.claim_token);

    await worker.fail(task.id, 'this run failed', { retryable: false, claimToken: second.claim_token });
    const failed = require('../src/queue/db.js').getTask(db, task.id);
    assert.equal(failed.status, 'failed');
    assert.equal(JSON.parse(failed.result).error, 'this run failed');
  } finally { await closeServer({ server, db }); }
});

test('a report without an explicit proof is refused, even for a claim this worker tracks', async () => {
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'no-proof-worker');
  let called = 0;
  worker._fetch = async () => { called++; return { ok: true }; };

  await assert.rejects(worker.complete('unclaimed-task', { status: 'succeeded' }), /No claim proof for task unclaimed-task/);
  await assert.rejects(worker.fail('unclaimed-task', 'boom'), /No claim proof for task unclaimed-task/);

  // Tracking is not a fallback: a task this worker holds is still refused when
  // the caller passes no proof, and an explicit null is refused the same way.
  worker.claims.set('tracked-task', { claimToken: 'tracked-proof', leaseMinutes: 60 });
  await assert.rejects(worker.complete('tracked-task', { status: 'succeeded' }), /No claim proof for task tracked-task/);
  await assert.rejects(worker.complete('tracked-task', { status: 'succeeded' }, { claimToken: null }),
    /No claim proof for task tracked-task/);
  await assert.rejects(worker.fail('tracked-task', 'boom', { claimToken: null }), /No claim proof for task tracked-task/);
  assert.equal(called, 0, 'the report must not be attempted without a proof');
  assert.equal(worker.claims.has('tracked-task'), true, 'a refused report leaves the claim tracked');
});

test('an acknowledged report does not release a claim that replaced the tracked one in flight', async () => {
  // The release must look at the entry the map holds AFTER the acknowledgement:
  // a claim re-pended and re-claimed while the report was unacknowledged has a
  // new entry and a new proof, and dropping it would stop renewing a live claim.
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'race-worker');
  worker.claims.set('task-race', { claimToken: 'original-proof', leaseMinutes: 30 });
  let acknowledge;
  const delayed = new Promise((resolve) => { acknowledge = resolve; });
  const sent = [];
  worker._fetch = async (path, options = {}) => {
    sent.push({ path, headers: options.headers });
    await delayed;
    return { ok: true };
  };

  const reporting = worker.complete('task-race', { status: 'succeeded' }, { claimToken: 'original-proof' });
  // While the report is in flight the task is re-claimed under a new proof.
  worker.claims.set('task-race', { claimToken: 'current-proof', leaseMinutes: 15 });
  acknowledge();
  await reporting;

  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers[CLAIM_PROOF_HEADER], 'original-proof', 'the original proof fences the report');
  assert.deepEqual(worker.claims.get('task-race'), { claimToken: 'current-proof', leaseMinutes: 15 },
    'the replacement claim keeps its entry');

  // With nothing replacing it, the same acknowledgement does release the entry.
  worker.claims.set('task-settled', { claimToken: 'settled-proof', leaseMinutes: 5 });
  await worker.complete('task-settled', { status: 'succeeded' }, { claimToken: 'settled-proof' });
  assert.equal(worker.claims.has('task-settled'), false);
});

test('a report refuses redirects so a hop cannot replay the proof, and reads impose no policy', async () => {
  const worker = new OrchestratorWorker('http://127.0.0.1:9', 'redirect-worker');
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };
  try {
    await worker.complete('task-redirect', { status: 'succeeded' }, { claimToken: 'proof-redirect' });
    await worker.getTask('task-redirect');
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(calls[0].init.redirect, 'error', 'the proof must not follow a redirect');
  assert.equal(calls[0].init.headers[CLAIM_PROOF_HEADER], 'proof-redirect');
  assert.equal(calls[1].init.redirect, undefined, 'an ordinary read keeps fetch defaults');
});

test('a claim response without a proof is refused rather than tracked', async () => {
  // A row that does not carry its proof cannot be renewed (an entry without a
  // proof invalidates the whole heartbeat batch) and cannot be reported, so it
  // must not be worked at all.
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'unfenced-worker');
  const responses = [
    { id: 'claimed-row', status: 'running' },
    { id: 'claimed-row', status: 'running', claim_token: null },
    { id: 'claimed-row', status: 'running', claim_token: '   ' },
  ];
  worker._fetch = async () => responses.shift();

  for (const response of [...responses]) {
    await assert.rejects(worker.claimNext(), new RegExp(`Claim of task ${response.id} returned no claim_token`));
    assert.equal(worker.claims.size, 0, 'an unfenced claim is never tracked');
  }
  assert.equal(responses.length, 0, 'every proof-less response was exercised');
});

test('a heartbeat renews more claims than one batch holds, each by its own lease', async () => {
  // The server rejects a beat naming more than 32 claims, so a worker holding
  // more must split its renewals; every claim still renews by the length it was
  // taken with, not by whatever the neighbouring batch carried.
  const { server, db, port } = await makeServer();
  try {
    const total = 34;
    for (let i = 0; i < total; i++) createTask(db, { kind: 'prompt', prompt: `batched ${i}` });

    const worker = makeWorker(port, 'batch-worker');
    await worker.register({ name: 'batch-worker' });
    const claimed = [];
    for (let i = 0; i < total; i++) {
      const leaseMinutes = 10 + i;
      const task = await worker.claimNext({ leaseMinutes });
      assert.ok(task, `expected claim ${i}`);
      claimed.push({ id: task.id, leaseMinutes });
    }

    const beats = [];
    const realFetch = worker._fetch.bind(worker);
    worker._fetch = async (path, options = {}) => {
      if (String(path).endsWith('/heartbeat')) beats.push(options.body.claims);
      return realFetch(path, options);
    };
    await worker.heartbeat();

    assert.equal(beats.length, 2, 'more than one batch is sent as successive beats');
    assert.equal(beats[0].length, 32);
    assert.equal(beats[1].length, 2);
    assert.ok(beats.every(batch => batch.length <= 32), 'no beat exceeds the server cap');

    for (const claim of claimed) {
      const row = db.prepare('SELECT lease_expires_at, last_heartbeat_at FROM tasks WHERE id = ?').get(claim.id);
      assert.ok(row.last_heartbeat_at, `claim ${claim.id} should be renewed`);
      const minutes = (Date.parse(row.lease_expires_at) - Date.now()) / 60000;
      assert.ok(Math.abs(minutes - claim.leaseMinutes) < 2,
        `claim ${claim.id} renewed for ${minutes.toFixed(1)}min, expected ~${claim.leaseMinutes}`);
    }
  } finally { await closeServer({ server, db }); }
});

test('one lost heartbeat batch does not leave the batches behind it unrenewed', async () => {
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'batch-failure-worker');
  for (let i = 0; i < 40; i++) {
    worker.claims.set(`task-${i}`, { claimToken: `proof-${i}`, leaseMinutes: 60 });
  }
  const batches = [];
  worker._fetch = async (path, options = {}) => {
    batches.push(options.body.claims.map(claim => claim.task_id));
    if (batches.length === 1) throw new Error('worker offline'); // this beat is lost
    return { ok: true };
  };

  await worker.heartbeat(); // a lost beat is silent, and must not end the round

  assert.equal(batches.length, 2, 'the later batch is still sent');
  assert.equal(batches[0].length, 32);
  assert.deepEqual(batches[1], Array.from({ length: 8 }, (_, i) => `task-${32 + i}`));
});

test('a worker holding no claim sends one presence-only beat', async () => {
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'idle-beat-worker');
  const beats = [];
  worker._fetch = async (path, options = {}) => { beats.push({ path, body: options.body }); return { ok: true }; };

  await worker.heartbeat();

  assert.equal(beats.length, 1);
  assert.deepEqual(beats[0].body, { claims: [] });
});

test('an entry with no proof is never sent in a heartbeat batch', async () => {
  // One malformed entry would make the server reject the whole batch, leaving
  // every valid claim in it unrenewed.
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'poisoned-batch-worker');
  worker.claims.set('task-no-proof', { claimToken: null, leaseMinutes: 60 });
  worker.claims.set('task-good', { claimToken: 'proof-good', leaseMinutes: 15 });
  const beats = [];
  worker._fetch = async (path, options = {}) => { beats.push(options.body.claims); return { ok: true }; };

  await worker.heartbeat();

  assert.deepEqual(beats, [[{ task_id: 'task-good', claim_token: 'proof-good', lease_minutes: 15 }]]);
});

test('a heartbeat carrying proofs refuses redirects, while a presence-only beat imposes no policy', async () => {
  // The proofs ride in the beat's JSON body, so a redirect would replay them at
  // whatever location the response names. Nothing is fetched here: the options
  // the worker would send are recorded instead.
  const worker = new OrchestratorWorker('http://127.0.0.1:1', 'redirect-beat-worker');
  const beats = [];
  worker._fetch = async (path, options = {}) => { beats.push(options); return { ok: true }; };

  await worker.heartbeat();
  assert.equal(beats[0].redirect, undefined, 'a presence-only beat keeps fetch defaults');

  worker.claims.set('task-beat', { claimToken: 'proof-beat', leaseMinutes: 30 });
  await worker.heartbeat();

  assert.equal(beats.length, 2);
  assert.equal(beats[1].redirect, 'error', 'the proofs must not follow a redirect');
  assert.deepEqual(beats[1].body,
    { claims: [{ task_id: 'task-beat', claim_token: 'proof-beat', lease_minutes: 30 }] });
});
