import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { AssistantEntry, createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

const base = 'f6762c74c9d9ffc1740d4c4d6a81aec480ea4ca0';
const suites = ['capacity', 'routing', 'shortlist'];
const expected = suites.map(s => `pass:${s}`).join(',');
const self = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('../..', import.meta.url));
const event = value => appendFileSync('events', `${value}\n`);

async function driver(arm, crashAt, checkout) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'checks', tools: suites.map((name, i) => defineTool({
    name, description: `Run the ${name} regression checks`, replay: 'safe', parameters: { type: 'object', properties: {} },
    execute() {
      if (i === crashAt) { event(`crash:${name}`); process.kill(process.pid, 'SIGKILL'); }
      execFileSync(process.execPath, ['--test', `test/core-${name}.test.js`], { cwd: checkout, timeout: 10000 });
      event(`ran:${name}`);
      return { output: [{ type: 'text', text: `pass:${name}` }] };
    },
  })) }));
  function respond(transcript) {
    event('model');
    const results = transcript.messages.filter(m => m.role === 'toolResult');
    const received = results.map((r, i) => {
      assert.equal(r.toolName, suites[i]);
      assert.ok(!r.isError);
      assert.equal(r.content[0].text, `pass:${suites[i]}`);
      return r.content[0].text;
    });
    const next = suites[results.length];
    return next ? fauxAssistantMessage(fauxToolCall(next, {}), { stopReason: 'toolUse' }) : fauxAssistantMessage(received.join(','));
  }
  faux.setResponses(Array(4).fill(respond));
  const storage = arm === 'resume' ? await openNodeSqliteStorage('session.sqlite') : new MemoryStorage();
  const harness = await Harness.open(storage, { registry, models }, ctx);
  try {
    const conversation = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    const submission = await conversation.submit({ type: 'input', content: 'Run the three routing regression checks and report results.', requestId: 'checks' }, ctx);
    const settled = await submission.wait(ctx);
    assert.equal(settled.status, 'done');
    const answer = await conversation.commit(tx => tx.entry(AssistantEntry, settled.answer), ctx);
    assert.equal(answer.model[0].content[0].text, expected);
  } finally { await harness.close(ctx); }
}

function run(dir, checkout, arm, crashAt) {
  const cwd = mkdtempSync(join(dir, `${arm}-`));
  const start = performance.now();
  for (const cut of crashAt < 0 ? [-1] : [crashAt, -1]) {
    const p = spawnSync(process.execPath, [self, arm, String(cut), checkout], { cwd, encoding: 'utf8', timeout: 30000 });
    if (p.error) throw p.error;
    if (cut < 0) assert.equal(p.status, 0, p.stderr);
    else assert.equal(p.signal, 'SIGKILL', p.stderr);
  }
  const ms = Math.round(performance.now() - start);
  const events = readFileSync(join(cwd, 'events'), 'utf8').trim().split('\n');
  assert.deepEqual(events.filter(e => e.startsWith('crash:')), crashAt < 0 ? [] : [`crash:${suites[crashAt]}`]);
  const ran = events.filter(e => e.startsWith('ran:')).map(e => e.slice(4));
  assert.deepEqual(ran, [...(arm === 'restart' && crashAt >= 0 ? suites.slice(0, crashAt) : []), ...suites]);
  return { arm, ms, modelCalls: events.filter(e => e === 'model').length, suiteRuns: ran.length };
}

function compare() {
  const dir = mkdtempSync(join(tmpdir(), 'agentq-paired-'));
  try {
    const checkout = join(dir, 'checkout');
    mkdirSync(checkout);
    const archive = execFileSync('git', ['-C', root, 'archive', base, 'src', ...suites.map(s => `test/core-${s}.test.js`)], { maxBuffer: 8 << 20 });
    execFileSync('tar', ['-x', '-C', checkout], { input: archive });
    const pairs = [];
    for (let round = 0; round < 4; round++) {
      for (const crashAt of [-1, 1, 2]) {
        const order = (round + crashAt) % 2 === 0 ? ['restart', 'resume'] : ['resume', 'restart'];
        pairs.push({ round, completedBeforeCrash: crashAt < 0 ? null : crashAt,
          runs: order.map(arm => run(dir, checkout, arm, crashAt)) });
      }
    }
    console.log(JSON.stringify({ base, node: process.version, suites, pairs }, null, 2));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv.length === 2) compare();
else await driver(process.argv[2], Number(process.argv[3]), process.argv[4]);
