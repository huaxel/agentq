import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineExtension, defineTask, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

// A custom task phase, not a pi.tool call. The control deliberately makes
// replay observable. Only the test marker has an inspectable external effect.
async function worker(action, mode) {
  const task = defineTask({
    name: 'probe.marker', version: 1, initial: () => ({ phase: 'append' }),
    phases: {
      async append(task, runtime, context) {
        appendFileSync('invocations', `${task.id}\n`);
        const line = `${task.id}\n`;
        if (mode === 'control' || !existsSync('marker')) appendFileSync('marker', line);
        else assert.equal(readFileSync('marker', 'utf8'), line, 'cannot reconcile external effect');
        if (action === 'start') process.kill(process.pid, 'SIGKILL');
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'probe', tasks: [task] }));
  const harness = await Harness.open(await openNodeSqliteStorage('session.sqlite'), { models: createModels(), registry }, ctx);
  try {
    let id;
    if (action === 'start') {
      const root = await harness.root(ctx);
      id = await root.commit(tx => tx.createTask(task, {}, { ownership: { kind: 'conversation' } }), ctx);
      writeFileSync('id', JSON.stringify(id), { flag: 'wx' });
    } else {
      id = JSON.parse(readFileSync('id', 'utf8'));
      if (action === 'cancel') await harness.abortTask(id, ctx);
    }
    const settled = await harness.waitForTask(id, ctx);
    console.log(settled.state.outcome.status);
  } finally { await harness.close(ctx); }
}

function probe(mode) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentq-durable-'));
  const run = action => {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), action, mode], { cwd, encoding: 'utf8', timeout: 15000 });
    if (r.error) throw r.error;
    if (action === 'start') assert.equal(r.signal, 'SIGKILL', r.stderr);
    else assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    run('start');
    const line = `${readFileSync(join(cwd, 'id'), 'utf8')}\n`;
    const contents = name => readFileSync(join(cwd, name), 'utf8');
    assert.equal(contents('marker'), line, 'effect must precede crash');
    const expected = mode === 'cancel' ? 'aborted' : 'completed';
    assert.equal(run(mode === 'cancel' ? 'cancel' : 'resume'), expected);
    assert.equal(run('resume'), expected, 'terminal state must survive another open');
    assert.equal(contents('marker'), line.repeat(mode === 'control' ? 2 : 1));
    assert.equal(contents('invocations'), line.repeat(mode === 'cancel' ? 1 : 2));
    console.log(`${mode}: ${expected}, ${contents('marker').trim().split('\n').length} marker(s)`);
  } finally { rmSync(cwd, { force: true, recursive: true }); }
}

if (process.argv.length === 2) for (const mode of ['control', 'reconcile', 'cancel']) probe(mode);
else await worker(process.argv[2], process.argv[3]);
