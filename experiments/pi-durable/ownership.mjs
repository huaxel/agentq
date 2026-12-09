import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineTask, defineExtension, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import store from '../../src/queue/db.js';

// Probe a bounded synchronous effect, not a lock around a model turn or shell.
function appendIfCurrent(db, id, owner, label) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = store.getTask(db, id);
    const current = row?.status === 'running' && row.claimed_by === owner.claimedBy
      && Boolean(owner.claimToken) && row.claim_token === owner.claimToken
      && Date.parse(row.lease_expires_at) > Date.now();
    if (current) appendFileSync('effects', `${label}\n`);
    db.exec('COMMIT');
    return current;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

async function worker() {
  const [{ id, owner, label, guarded }] = await once(process, 'message');
  const db = store.openDb('queue.sqlite');
  const task = defineTask({
    name: 'probe.publish', version: 1, initial: () => ({ phase: 'publish' }),
    phases: { async publish(_task, runtime, context) {
      const release = once(process, 'message');
      process.send('paused'); // already inside the running Durable phase
      await release;
      let applied;
      if (guarded) applied = appendIfCurrent(db, id, owner, label);
      else { appendFileSync('effects', `${label}\n`); applied = true; }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: applied } }), context);
    } },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'probe', tasks: [task] }));
  const harness = await Harness.open(await openNodeSqliteStorage(`${label}.sqlite`), { registry, models: createModels() }, ctx);
  try {
    const root = await harness.root(ctx);
    const taskId = await root.commit(tx => tx.createTask(task, {}, { ownership: { kind: 'conversation' } }), ctx);
    const { state } = await harness.waitForTask(taskId, ctx);
    assert.equal(state.outcome.status, 'completed');
    assert.equal(state.outcome.result, !guarded || label === 'replacement');
    // Deliberately submit success even on refusal. Queue completion must have
    // its own fence rather than trusting a cooperative executor's verdict.
    const report = () => store.completeTask(db, id, { status: 'succeeded' }, owner);
    if (label === 'old') assert.throws(report, /not running or not claimed/);
    else report();
  } finally { await harness.close(ctx); db.close(); process.disconnect(); }
}

async function runWorker(cwd, binding, whilePaused) {
  const child = fork(fileURLToPath(import.meta.url), [], { cwd, timeout: 15000, killSignal: 'SIGKILL' });
  const exited = once(child, 'exit');
  let failure;
  child.once('message', msg => {
    try { assert.equal(msg, 'paused'); whilePaused(); child.send('continue'); }
    catch (e) { failure = e; child.kill('SIGKILL'); }
  });
  child.send(binding);
  const [code, signal] = await exited;
  if (failure) throw failure;
  assert.equal(code, 0, `worker exit ${code}/${signal}`);
}

async function probe(guarded) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentq-ownership-'));
  const db = store.openDb(join(cwd, 'queue.sqlite'));
  try {
    store.initSchema(db);
    const { id } = store.createTask(db, { kind: 'prompt', prompt: 'publish a marker', model: 'faux' });
    const claim = () => {
      const row = store.claimTaskById(db, id, 'same-worker-name');
      assert.ok(row?.claim_token);
      return { claimedBy: row.claimed_by, claimToken: row.claim_token };
    };
    const old = claim();
    let replacement;
    await runWorker(cwd, { id, owner: old, label: 'old', guarded }, () => {
      assert.ok(store.recoverTask(db, id, old));
      replacement = claim();
      assert.notEqual(old.claimToken, replacement.claimToken);
    });
    const current = store.getTask(db, id);
    assert.equal(current.status, 'running');
    assert.equal(current.claim_token, replacement.claimToken);
    const effects = join(cwd, 'effects');
    assert.equal(existsSync(effects), !guarded);
    await runWorker(cwd, { id, owner: replacement, label: 'replacement', guarded: true }, () => {});
    assert.equal(readFileSync(effects, 'utf8'), guarded ? 'replacement\n' : 'old\nreplacement\n');
    assert.equal(store.getTask(db, id).status, 'succeeded');
    console.log(`${guarded ? 'fenced' : 'control'}: stale effect ${guarded ? 'refused' : 'applied'}, stale completion refused, replacement succeeded`);
  } finally { db.close(); rmSync(cwd, { recursive: true, force: true }); }
}

if (process.send) await worker();
else { await probe(false); await probe(true); }
