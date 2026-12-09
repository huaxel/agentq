// An offline counterfactual for the earlier fresh-conversation baseline. Supply
// the installed Pi CLI entry point, not the user's interactive shell wrapper.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cli = resolve(process.argv[2] ?? (() => { throw Error('pass path to Pi dist/bundle/cli.js'); })());
async function trial(reuse) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentq-native-'));
  const agentDir = join(cwd, 'profile');
  mkdirSync(agentDir);
  const nonce = randomUUID();
  writeFileSync(join(cwd, 'fixture.txt'), nonce);
  let child, interrupt = true, calls = 0, reads = 0, cut = false, firstAfterRestart;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {messages} = JSON.parse(body);
    const hasResult = messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes(nonce));
    ++calls;
    if (!interrupt && firstAfterRestart === undefined) firstAfterRestart = hasResult;
    if (interrupt && hasResult) {
      cut = true;
      child.kill('SIGKILL'); // result reached the next request, no assistant reply yet
      return;
    }
    res.writeHead(200, {'content-type': 'text/event-stream'});
    const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({id:'local', object:'chat.completion.chunk', model:'fixture', choices:[{index:0, delta, finish_reason}]})}\n\n`);
    if (hasResult) send({role:'assistant', content:`observed ${nonce}`}, 'stop');
    else {
      ++reads;
      send({role:'assistant', tool_calls:[{index:0, id:`read${reads}`, type:'function', function:{name:'read', arguments: JSON.stringify({path:'fixture.txt'})}}]}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({providers:{fixture:{api:'openai-completions',
      apiKey:'local-dummy', baseUrl:`http://127.0.0.1:${server.address().port}/v1`, models:[{id:'fixture'}]}}}));
    async function run(session) {
      child = spawn(process.execPath, [cli, '--no-extensions', '--no-context-files', '--no-skills', '--tools', 'read',
        '--model', 'fixture/fixture', '--session', join(cwd, session), '-p'], { cwd, timeout:20000, killSignal:'SIGKILL',
        env:{HOME:cwd, PI_CODING_AGENT_DIR:agentDir, PATH:process.env.PATH, PI_OFFLINE:'1'}, stdio:['pipe','pipe','pipe'] });
      let output = '';
      child.stdout.on('data', x => output += x);
      child.stderr.on('data', x => output += x);
      const closed = once(child, 'close');
      child.stdin.end('Read fixture.txt and report the value.'); // same prompt on both launches, as in pi-task.sh
      return {status:await closed, output};
    }
    const first = await run('original.jsonl');
    assert.ok(cut, first.output);
    assert.deepEqual(first.status, [null, 'SIGKILL']);
    interrupt = false;
    const second = await run(reuse ? 'original.jsonl' : 'fresh.jsonl');
    assert.deepEqual(second.status, [0, null], second.output);
    assert.ok(second.output.includes(`observed ${nonce}`), second.output);
    assert.equal(firstAfterRestart, reuse);
    assert.equal(reads, reuse ? 1 : 2);
    console.log(`${reuse ? 'same' : 'fresh'} Pi session: prior tool result on first restarted request=${firstAfterRestart}; read calls=${reads}, provider requests=${calls}`);
  } finally { server.closeAllConnections(); server.close(); rmSync(cwd, {recursive:true, force:true}); }
}
await trial(false);
await trial(true);
