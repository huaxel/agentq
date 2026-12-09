import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { runVerify } from '../../src/runners/execute.js';

const read = file => readFileSync(file, 'utf8');
async function worker(action, crash) {
  const binding = JSON.parse(read('attempt.json'));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'probe', tools: [defineTool({
    name: 'write_artifact', description: 'Write a two-line artifact', replay: 'unsafe',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      appendFileSync('artifact', 'begin\n');
      if (binding.pauseMidWrite) {
        writeFileSync('mid-write', '', { flag: 'wx' });
        const deadline = Date.now() + 7000;
        while (!existsSync('release-tool')) {
          assert.ok(Date.now() < deadline, 'fixture did not release tool');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      if (crash && action === 'start' && !binding.crashAfterWrite) process.kill(process.pid, 'SIGKILL');
      appendFileSync('artifact', 'end\n');
      if (crash && action === 'start' && binding.pauseForSupervisorLoss) {
        process.stdout.write('pilot: unsafe tool awaiting supervisor loss\n');
        return new Promise((_, reject) => setTimeout(() => reject(Error('fault injector did not stop supervisor')), 8000));
      }
      if (crash && action === 'start') process.kill(process.pid, 'SIGKILL');
      return { output: [{ type: 'text', text: 'written' }] };
    },
  })] }));
  const finish = transcript => {
    const result = transcript.messages.at(-1);
    assert.equal(result.role, 'toolResult');
    assert.equal(result.toolName, 'write_artifact');
    assert.equal(Boolean(result.isError), crash);
    if (crash) assert.match(JSON.stringify(result.content), /interrupted/i);
    appendFileSync('observations', crash ? 'interrupted\n' : 'written\n');
    // Deliberately finish even after an error: success must depend on the artifact.
    return fauxAssistantMessage('Done.');
  };
  faux.setResponses(action === 'start' ? [
    fauxAssistantMessage(fauxToolCall('write_artifact', {}), { stopReason: 'toolUse' }), finish,
  ] : [finish]);
  const harness = await Harness.open(await openNodeSqliteStorage(binding.session), { models, registry }, ctx);
  try {
    const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    const submission = action === 'reopen' && binding.pauseForSupervisorLoss
      ? await harness.submission(JSON.parse(read('submission.id')), ctx)
      : await root.submit({ type: 'input', content: binding.prompt ?? 'Write the artifact.', requestId: binding.requestId }, ctx);
    assert.ok(submission, 'recorded submission missing; do not start a replacement');
    if (action === 'start') writeFileSync('submission.id', JSON.stringify(submission.id), { flag: 'wx' });
    else assert.equal(submission.id, JSON.parse(read('submission.id')), 'must reattach, not resubmit');
    const settled = await submission.wait(ctx);
    assert.equal(settled.status, 'done', JSON.stringify(settled));
  } finally { await harness.close(ctx); }
}

function probe(crash) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentq-submission-'));
  try {
    writeFileSync(join(cwd, 'attempt.json'), JSON.stringify({ requestId: 'attempt-1', session: 'attempt-1.sqlite' }));
    const run = action => {
      const p = spawnSync(process.execPath, [fileURLToPath(import.meta.url), action, String(crash)], { cwd, encoding: 'utf8', timeout: 15000 });
      if (p.error) throw p.error;
      if (crash && action === 'start') assert.equal(p.signal, 'SIGKILL', p.stderr);
      else assert.equal(p.status, 0, p.stderr);
    };
    run('start');
    if (crash) assert.equal(read(join(cwd, 'artifact')), 'begin\n');
    run('reopen');
    run('reopen'); // terminal reopen must not call the model or the tool again
    assert.equal(read(join(cwd, 'artifact')), crash ? 'begin\n' : 'begin\nend\n');
    assert.equal(read(join(cwd, 'observations')), crash ? 'interrupted\n' : 'written\n');
    const verification = runVerify('test "$(cat artifact)" = "$(printf \'begin\\nend\')"', cwd);
    assert.equal(verification.exitCode, crash ? 1 : 0, verification.output);
    assert.equal(verification.passed, !crash);
    console.log(`${crash ? 'SIGKILL' : 'control'}: same submission done; tool ${crash ? 'interrupted' : 'finished'}; artifact ${verification.passed ? 'passed' : 'rejected'}`);
  } finally { rmSync(cwd, { force: true, recursive: true }); }
}

if (process.argv.length === 2) { probe(false); probe(true); }
else await worker(process.argv[2], process.argv[3] === 'true');
