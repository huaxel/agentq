'use strict';
/**
 * The enqueue provider gate, proven through the server's **real boot path**.
 *
 * `test/orchestrator-http.test.js` injects `config` into `createServer(...)`, so it
 * proves the gate but not the wiring: `main()` loads `config/roi.config.json` from the
 * home and must hand it to the request handler. Without that hand-off every provider
 * would be refused in production while the in-process suites stayed green. This test
 * spawns `src/interfaces/http/server.js` against a temp `AGENTQ_HOME`, so the whole
 * chain runs as an operator runs it: CLI flags, home resolution, config load, gate.
 *
 * The value under test is an ontology, not a format: `provider` is the task's quota
 * path (the rate-limit lease key), so a vendor name is refused, an alias entry's id
 * is stored as the path it funds, and the empty sentinel stays NULL.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { OrchestratorSource } = require('../src/queue/sources.js');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'src', 'interfaces', 'http', 'server.js');
const FIXTURE_CONFIG = path.join(ROOT, 'node_modules', '@juanbenjumea', 'roi-tracker', 'testdata', 'home', 'config');

/** A setup shaped like a real one, with one alias entry whose funded path is `go`. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'http-provider-gate-'));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  for (const name of fs.readdirSync(FIXTURE_CONFIG)) {
    fs.copyFileSync(path.join(FIXTURE_CONFIG, name), path.join(home, 'config', name));
  }
  const configPath = path.join(home, 'config', 'roi.config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.paths.push({ id: 'gosingle', name: 'Orbit Go (single)', sourcePath: 'go', type: 'Wallet', fee: 10, startDate: '20260101' });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  return home;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Start the server the way an operator does and wait until it answers.
 * @returns {Promise<{ port: number, output: () => string, stop: () => Promise<void> }>}
 */
async function startServer(home) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER, '--port', String(port)], {
    cwd: ROOT,
    env: { ...process.env, AGENTQ_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  };

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/tasks`);
      if (res.ok) return { port, output: () => output, stop };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await stop();
  throw new Error(`server did not start; output was:\n${output}`);
}

function postTask(port, body) {
  return fetch(`http://127.0.0.1:${port}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('the enqueue provider gate holds through the real server boot path', async () => {
  const home = makeHome();
  const server = await startServer(home);
  try {
    // A vendor is not a quota path: refused before the insert.
    const vendor = await postTask(server.port, { kind: 'prompt', prompt: 'vendor', provider: 'anthropic' });
    assert.equal(vendor.status, 400, `expected a refusal, got ${vendor.status}`);
    const refused = await vendor.json();
    const message = JSON.stringify(refused);
    assert.match(message, /Invalid 'provider'/);
    assert.match(message, /not a quota path/);
    const list = await (await fetch(`http://127.0.0.1:${server.port}/api/tasks`)).json();
    const rows = Array.isArray(list) ? list : (list.tasks ?? []);
    assert.equal(rows.length, 0, 'a refused request must insert nothing');

    // A declared path id is stored as written.
    const declared = await postTask(server.port, { kind: 'prompt', prompt: 'declared', provider: 'claudemax' });
    assert.equal(declared.status, 201);
    assert.equal((await declared.json()).provider, 'claudemax');

    // An alias entry's id names the path it funds: one bucket, one spelling.
    const alias = await postTask(server.port, { kind: 'prompt', prompt: 'alias', provider: 'gosingle' });
    assert.equal(alias.status, 201);
    assert.equal((await alias.json()).provider, 'go');

    // The store, not just the response, holds the funded path: one bucket, one spelling.
    const stored = await (await fetch(`http://127.0.0.1:${server.port}/api/tasks`)).json();
    assert.deepEqual(stored.map((row) => row.provider).sort(), ['claudemax', 'go'], 'the alias must not reach the store as its own bucket');

    // The CLI's unattributed sentinel still means NULL, not a bucket named "".
    const unattributed = await postTask(server.port, { kind: 'prompt', prompt: 'sentinel', provider: '' });
    assert.equal(unattributed.status, 201);
    assert.equal((await unattributed.json()).provider, null);
    // The remote CLI (`--source orchestrator`) attributes with the CLIENT's config and
    // sends the result, so it is a real producer of this field. Matching setups work;
    // a path only the client declares is refused, visibly, and nothing is inserted.
    const clientHome = makeHome();
    const previousHome = process.env.AGENTQ_HOME;
    try {
      const configPath = path.join(clientHome, 'config', 'roi.config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      config.paths.push({ id: 'clientonly', name: 'Client only', type: 'Wallet', fee: 1, startDate: '20260101' });
      config.providerPathMap = { ...config.providerPathMap, shared: 'go', private: 'clientonly' };
      fs.writeFileSync(configPath, JSON.stringify(config));
      const spec = path.join(clientHome, 'spec.md');
      fs.writeFileSync(spec, '# Title\n\nbody\n');
      process.env.AGENTQ_HOME = clientHome;
      const remote = new OrchestratorSource(`http://127.0.0.1:${server.port}`, 'remote-cli', { kind: 'spec' });
      const list = async () => (await fetch(`http://127.0.0.1:${server.port}/api/tasks`)).json();
      const { id } = await remote.enqueue({ repo: ROOT, spec, base: 'main', model: 'shared/model-x' });
      const before = await list();
      assert.equal(before.find((row) => row.id === id).provider, 'go');
      await assert.rejects(
        remote.enqueue({ repo: ROOT, spec, base: 'main', model: 'private/model-x' }),
        /'clientonly' is not a quota path/,
      );
      assert.equal((await list()).length, before.length);
    } finally {
      if (previousHome === undefined) delete process.env.AGENTQ_HOME;
      else process.env.AGENTQ_HOME = previousHome;
      fs.rmSync(clientHome, { recursive: true, force: true });
    }
  } finally {
    await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
