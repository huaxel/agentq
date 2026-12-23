#!/usr/bin/env node
'use strict';

/**
 * Orchestrator worker client tests — tests the REST API endpoints
 * by spinning up a real HTTP server and making fetch requests against it.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { snapshotForIssue } = require('./helpers/pinned-issue.js');

const { openDb, initSchema } = require('../src/queue/db.js');
const { createServer, memoizeWithTtl, DASHBOARD_HTML } = require('../src/interfaces/http/server.js');
const { closeSseClients } = require('../src/interfaces/http/routes.js');
const { CLAIM_PROOF_HEADER } = require('../src/queue/worker.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-http-'));
}

// --- Helpers ---

function makeTestServer(options = {}) {
  const root = tmpdir();
  const dbPath = path.join(root, 'test.sqlite');
  const db = openDb(dbPath);
  initSchema(db);
  const server = createServer(db, null, {
    captureIssueInput: async (_repo, number) => snapshotForIssue(number), ...options,
  });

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

function fetch(path, opts = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(`http://127.0.0.1:${opts.port}${path}`);
    const req = http.request(url, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

function fetchJSON(path, opts = {}) {
  return fetch(path, opts).then(res => ({
    ...res,
    data: res.body ? JSON.parse(res.body) : null,
  }));
}

// Minimal SSE reader: resolves once the server has confirmed the subscription
// (the opening `retry:` frame), then keeps the frames it broadcasts so a test
// can assert which mutations produced an event. Awaiting the confirmation is
// what keeps a mutation from racing the subscription.
function connectSse(port, { timeoutMs = 5000 } = {}) {
  const events = [];
  let request = null;
  let timer = null;
  let subscribed = false;
  let failure = null;

  const stop = () => {
    clearTimeout(timer);
    if (request) request.destroy();
  };

  const handle = {
    events,
    ofType: (name) => events.filter((event) => event.name === name),
    async waitFor(name, count, timeout = timeoutMs) {
      const deadline = Date.now() + timeout;
      while (events.filter((event) => event.name === name).length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} '${name}' event(s)`);
        await delay(10);
      }
    },
    close: stop,
  };

  return new Promise((resolve, reject) => {
    // Only the unconfirmed handshake can fail the test: a stream that drops
    // after subscribing must not surface as an unhandled rejection.
    const fail = (error) => {
      if (subscribed || failure) return;
      failure = error;
      stop();
      reject(error);
    };

    timer = setTimeout(() => fail(new Error('timed out subscribing to /api/events')), timeoutMs);

    request = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        fail(new Error(`/api/events returned ${res.statusCode}`));
        return;
      }
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith('retry:')) {
            subscribed = true;
            clearTimeout(timer);
            resolve(handle);
            continue;
          }
          const name = frame.match(/^event: (.+)$/m);
          if (!name) continue;
          const data = frame.match(/^data: (.+)$/m);
          events.push({ name: name[1], data: data ? JSON.parse(data[1]) : null });
        }
      });
      res.on('error', () => {});
    });
    request.on('error', fail);
  });
}

/** The proof header a result report is made under, from a claimed row. */
function proofHeaders(claim) {
  return { [CLAIM_PROOF_HEADER]: claim.claim_token };
}

/**
 * Open a live /api/events connection and collect the SSE frames it receives
 * while the returned object is alive.
 */
async function openSse(port) {
  const frames = [];
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET' }, (res) => {
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop();
        for (const part of parts) if (part.startsWith('event: ')) frames.push(part);
      });
      resolve(res);
    });
    req.on('error', reject);
    req.end();
  });
  return { frames, response };
}

/**
 * Like fetch(), but sends exactly the headers given. The default
 * Content-Type: application/json above would otherwise hide whether an
 * endpoint accepts a bodyless or untyped request.
 */
function rawFetch(path, { port, method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

test('API rejects oversized JSON bodies', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetch('/api/tasks', {
      port,
      method: 'POST',
      body: { prompt: 'x'.repeat(1_000_001) },
    });
    assert.equal(res.status, 413);
  } finally { await closeServer({ server, db }); }
});

test('API does not trust arbitrary CORS origins even when Host is spoofed', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetch('/api/tasks', {
      port,
      headers: { Origin: 'https://attacker.example', Host: 'attacker.example' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  } finally { await closeServer({ server, db }); }
});

test('denied browser origins cannot claim a task through the claim endpoint', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'prompt', prompt: 'must remain pending' });
    const res = await fetch('/api/tasks/next', {
      port,
      method: 'POST',
      headers: { Origin: 'https://attacker.example', Host: 'attacker.example' },
    });
    assert.equal(res.status, 403);
    assert.equal(dbMod.getTask(db, task.id).status, 'pending');
  } finally { await closeServer({ server, db }); }
});

test('same-origin loopback browser requests remain allowed without configuration', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const origin = `http://127.0.0.1:${port}`;
    const res = await fetch('/api/tasks', { port, headers: { Origin: origin } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], origin);
  } finally { await closeServer({ server, db }); }
});

test('CORS preflight allows only an explicitly configured exact origin', async () => {
  const previous = process.env.AGENTQ_CORS_ALLOWED_ORIGINS;
  process.env.AGENTQ_CORS_ALLOWED_ORIGINS = 'https://dashboard.example';
  const { server, db, port } = await makeTestServer();
  try {
    const allowed = await fetch('/api/tasks', {
      port,
      method: 'OPTIONS',
      headers: { Origin: 'https://dashboard.example' },
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers['access-control-allow-origin'], 'https://dashboard.example');
    assert.match(allowed.headers['access-control-allow-methods'], /PATCH/);

    const denied = await fetch('/api/tasks', {
      port,
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(denied.status, 403);
  } finally {
    await closeServer({ server, db });
    if (previous == null) delete process.env.AGENTQ_CORS_ALLOWED_ORIGINS;
    else process.env.AGENTQ_CORS_ALLOWED_ORIGINS = previous;
  }
});

test('an unsafe method announced as cross-site is refused without an allowed Origin', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const body = JSON.stringify({ kind: 'prompt', prompt: 'cross-site form' });
    for (const site of ['cross-site', 'same-site']) {
      // No Origin at all: the CORS origin check alone would let this through.
      const res = await rawFetch('/api/tasks', {
        port,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          'Sec-Fetch-Site': site,
        },
        body,
      });
      assert.equal(res.status, 403, `${site} on an unsafe method must be refused`);
    }
    assert.equal(dbMod.listTasks(db).length, 0, 'a refused request must not create a task');
  } finally { await closeServer({ server, db }); }
});

test('a configured CORS origin still mutates when the browser announces cross-site', async () => {
  const previous = process.env.AGENTQ_CORS_ALLOWED_ORIGINS;
  process.env.AGENTQ_CORS_ALLOWED_ORIGINS = 'https://dashboard.example';
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetch('/api/tasks', {
      port,
      method: 'POST',
      headers: { Origin: 'https://dashboard.example', 'Sec-Fetch-Site': 'cross-site' },
      body: { kind: 'prompt', prompt: 'configured CORS client' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers['access-control-allow-origin'], 'https://dashboard.example');
    assert.equal(require('../src/queue/db.js').listTasks(db).length, 1);
  } finally {
    await closeServer({ server, db });
    if (previous == null) delete process.env.AGENTQ_CORS_ALLOWED_ORIGINS;
    else process.env.AGENTQ_CORS_ALLOWED_ORIGINS = previous;
  }
});

test('safe methods stay served when a browser announces cross-site', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    // A cross-site page cannot read the response (no ACAO), so a read-only
    // method is not refused on fetch metadata alone.
    const res = await rawFetch('/api/tasks', { port, headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  } finally { await closeServer({ server, db }); }
});

test('an empty or non-origin Origin header is refused', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const body = JSON.stringify({ kind: 'prompt', prompt: 'bad origin' });
    const origins = [
      '',
      `http://127.0.0.1:${port}/path`,
      `http://user:pw@127.0.0.1:${port}`,
      `http://127.0.0.1:${port}/?a=1`,
      `http://127.0.0.1:${port}/#frag`,
    ];
    for (const Origin of origins) {
      const res = await rawFetch('/api/tasks', {
        port,
        method: 'POST',
        headers: {
          Origin,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        },
        body,
      });
      assert.equal(res.status, 403, `Origin ${JSON.stringify(Origin)} must be refused`);
    }
    assert.equal(require('../src/queue/db.js').listTasks(db).length, 0);
  } finally { await closeServer({ server, db }); }
});

test('mutation endpoints reject non-object JSON bodies', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks', { port, method: 'POST', body: [] });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /must be an object/);
    assert.equal(require('../src/queue/db.js').listTasks(db).length, 0);
  } finally { await closeServer({ server, db }); }
});

// --- Task CRUD ---

test('POST /api/tasks creates a task and returns 201', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'test task', source: 'api-test' },
    });
    assert.equal(res.status, 201);
    assert.ok(res.data.id);
    assert.equal(res.data.kind, 'prompt');
    assert.equal(res.data.status, 'pending');
    assert.ok(res.data.created_at);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks with trust_level + approval_required marks task as pending approval', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'needs review', trust_level: 'untrusted', approval_required: 1 },
    });
    assert.equal(res.status, 201);
    // approval_required is stored in DB; verify via direct query
    const task = require('../src/queue/db.js').getTask(db, res.data.id);
    assert.equal(task.approval_required, 1);
    assert.equal(task.status, 'pending');
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks forces approval for an untrusted task even without approval_required set', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    // A client posting an untrusted task without approval_required (or with
    // it explicitly 0) must still be gated — the server, not the client,
    // enforces the trust gate for untrusted work.
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'attacker-controlled issue text', trust_level: 'untrusted' },
    });
    assert.equal(res.status, 201);
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.getTask(db, res.data.id);
    assert.equal(task.approval_required, 1);

    // Not claimable until approved.
    const claimed = dbMod.claimNextTask(db, 'worker-1', {});
    assert.equal(claimed, null);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks refuses a creation body that names the orchestrator-owned approved_by', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    // Real approval only ever happens via POST /:id/approve. A creation body
    // that names approved_by is refused outright rather than answered 201 with
    // the value silently dropped: the request looks like an approval and the
    // response must not.
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'attacker-controlled issue text', trust_level: 'untrusted', approved_by: 'self-declared' },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /approved_by/);
    assert.match(res.data.error, /orchestrator/);
    assert.equal(require('../src/queue/db.js').listTasks(db).length, 0, 'nothing may be inserted');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks lists all tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const t1 = require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'A' });
    const t2 = require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'B' });

    const res = await fetchJSON(`/api/tasks?limit=10&offset=0`, { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.equal(res.data.length, 2);
    const ids = res.data.map(t => t.id);
    assert.ok(ids.includes(t1.id));
    assert.ok(ids.includes(t2.id));
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks filters by status', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'pending' });
    require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'to-claim' });
    require('../src/queue/db.js').claimNextTask(db, 'worker-1', {});

    // The first-created task should now be running
    const res = await fetchJSON('/api/tasks?status=running&limit=10', { port });
    assert.equal(res.status, 200);
    assert.equal(res.data.length, 1);
    assert.equal(res.data[0].prompt, 'pending');
    assert.equal(res.data[0].status, 'running');
    assert.equal(res.data[0].claimed_by, 'worker-1');

    // The other should still be pending
    const pending = await fetchJSON('/api/tasks?status=pending&limit=10', { port });
    assert.equal(pending.status, 200);
    assert.equal(pending.data.length, 1);
    assert.equal(pending.data[0].prompt, 'to-claim');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks/:id returns a task', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const task = require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'detail' });
    const res = await fetchJSON(`/api/tasks/${task.id}`, { port });
    assert.equal(res.status, 200);
    assert.equal(res.data.id, task.id);
    assert.equal(res.data.prompt, 'detail');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks/:id returns 404 for unknown task', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks/nonexistent-id', { port });
    assert.equal(res.status, 404);
  } finally { await closeServer({ server, db }); }
});

// --- Task claim and completion ---

test('POST /api/tasks/next claims a task and returns it', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'claim me' });
    const res = await fetchJSON('/api/tasks/next?worker=worker-1&maxAttempts=3', { port, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'running');
    assert.equal(res.data.claimed_by, 'worker-1');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks/next no longer claims — 405 with Allow: POST and no side effect', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'prompt', prompt: 'POST claims only' });
    const res = await rawFetch('/api/tasks/next?worker=worker-1', { port });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    assert.equal(dbMod.getTask(db, task.id).status, 'pending', 'a GET must never take the lease');
  } finally { await closeServer({ server, db }); }
});

test('other methods on /api/tasks/next return 405 with Allow: POST', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'prompt', prompt: 'no other method claims' });
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const res = await rawFetch('/api/tasks/next', { port, method });
      assert.equal(res.status, 405, `${method} must not claim or 404`);
      assert.equal(res.headers.allow, 'POST');
    }
    assert.equal(dbMod.getTask(db, task.id).status, 'pending');
  } finally { await closeServer({ server, db }); }
});

test('the claim method gate answers before the body media-type gate', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'prompt', prompt: 'method wins' });
    const body = 'kind=prompt';
    for (const method of ['GET', 'PUT']) {
      const res = await rawFetch('/api/tasks/next', {
        port,
        method,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': String(Buffer.byteLength(body)),
        },
        body,
      });
      assert.equal(res.status, 405, `${method} with an untyped body must answer 405, not 415`);
      assert.equal(res.headers.allow, 'POST');
    }
    assert.equal(dbMod.getTask(db, task.id).status, 'pending');
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/next returns 204 when no tasks available', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks/next?worker=worker-1', { port, method: 'POST' });
    assert.equal(res.status, 204);
    assert.equal(res.data, null);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/next does not claim unapproved tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    require('../src/queue/db.js').createTask(db, {
      kind: 'prompt', prompt: 'pending approval',
      trust_level: 'untrusted', approval_required: 1,
    });
    const res = await fetchJSON('/api/tasks/next?worker=worker-1', { port, method: 'POST' });
    assert.equal(res.status, 204);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/next keeps claiming bodyless, as CLI callers send it', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'prompt', prompt: 'bodyless claim' });
    const res = await rawFetch('/api/tasks/next?worker=bodyless-worker', { port, method: 'POST' });
    assert.equal(res.status, 200);
    const claimed = JSON.parse(res.body);
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.claimed_by, 'bodyless-worker');
  } finally { await closeServer({ server, db }); }
});

test('a body-carrying request must declare application/json', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const body = JSON.stringify({ kind: 'prompt', prompt: 'form-encoded' });
    const res = await rawFetch('/api/tasks', {
      port,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(Buffer.byteLength(body)) },
      body,
    });
    assert.equal(res.status, 415);
    assert.equal(dbMod.listTasks(db).length, 0, 'a rejected body must not create a task');
  } finally { await closeServer({ server, db }); }
});

test('an untyped body is refused rather than parsed as JSON', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const body = JSON.stringify({ kind: 'prompt', prompt: 'untyped' });
    const res = await rawFetch('/api/tasks', {
      port,
      method: 'POST',
      headers: { 'Content-Length': String(Buffer.byteLength(body)) },
      body,
    });
    assert.equal(res.status, 415);
    assert.equal(require('../src/queue/db.js').listTasks(db).length, 0);
  } finally { await closeServer({ server, db }); }
});

test('application/json with parameters is accepted as a JSON body', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const body = JSON.stringify({ kind: 'prompt', prompt: 'charset param' });
    const res = await rawFetch('/api/tasks', {
      port,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)) },
      body,
    });
    assert.equal(res.status, 201);
    assert.equal(require('../src/queue/db.js').listTasks(db).length, 1);
  } finally { await closeServer({ server, db }); }
});

test('documented bodyless POSTs still work without a Content-Type', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    dbMod.registerWorker(db, { id: 'bodyless-hb', name: 'bodyless' });

    // Worker heartbeat and the dashboard's prune button send no body.
    let res = await rawFetch('/api/workers/bodyless-hb/heartbeat', { port, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).ok, true);

    res = await rawFetch('/api/tasks/prune', { port, method: 'POST' });
    assert.equal(res.status, 200);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/:id/result completes a task', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const task = require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'complete me' });
    const claim = require('../src/queue/db.js').claimNextTask(db, 'worker-1', {});
    assert.ok(claim && claim.id === task.id);

    const res = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(claim),
      body: { status: 'succeeded', branch: 'main', worker: 'worker-1' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);

    // Verify task is now succeeded
    const check = require('../src/queue/db.js').getTask(db, task.id);
    assert.equal(check.status, 'succeeded');
    assert.ok(check.finished_at);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/:id/result fails a task', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const task = require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'fail me' });
    const claim = require('../src/queue/db.js').claimNextTask(db, 'worker-1', {});
    assert.ok(claim && claim.id === task.id);

    const res = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(claim),
      body: { status: 'failed', error: 'test error', retryable: false, worker: 'worker-1' },
    });
    assert.equal(res.status, 200);

    const check = require('../src/queue/db.js').getTask(db, task.id);
    assert.equal(check.status, 'failed');
    const result = JSON.parse(check.result);
    assert.ok(result.error);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/:id/result with usage records cost data', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const task = require('../src/queue/db.js').createTask(db, { kind: 'prompt', prompt: 'usage task' });
    const claim = require('../src/queue/db.js').claimNextTask(db, 'worker-1', {});
    assert.ok(claim && claim.id === task.id);

    await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(claim),
      body: {
        status: 'succeeded',
        usage: { provider: 'test', model: 'm', inputTokens: 100, outputTokens: 200, totalCost: 0.05 },
        worker: 'worker-1',
      },
    });

    const usage = require('../src/queue/db.js').getUsageByTask(db, task.id);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].input_tokens, 100);
    assert.equal(usage[0].output_tokens, 200);
    assert.equal(usage[0].cost, 0.05);
  } finally { await closeServer({ server, db }); }
});

// --- Worker management ---

test('POST /api/workers registers a worker', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/workers', {
      port, method: 'POST', body: { id: 'test-worker', name: 'test', capabilities: ['coding'] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.id, 'test-worker');
    assert.equal(res.data.name, 'test');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/workers lists registered workers', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbM = require('../src/queue/db.js');
    dbM.registerWorker(db, { id: 'w1', name: 'worker-1' });
    dbM.registerWorker(db, { id: 'w2', name: 'worker-2' });

    const res = await fetchJSON('/api/workers', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.equal(res.data.length, 2);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/workers/:id/heartbeat updates last_seen', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbM = require('../src/queue/db.js');
    dbM.registerWorker(db, { id: 'hb-worker', name: 'heartbeat-test' });

    const res = await fetchJSON('/api/workers/hb-worker/heartbeat', { port, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);

    const worker = dbM.listWorkers(db).find(w => w.id === 'hb-worker');
    assert.ok(worker.last_seen);
  } finally { await closeServer({ server, db }); }
});

test('HTTP review inbox lists oldest unreviewed completions with summary fields only', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const insert = db.prepare("INSERT INTO tasks(id, repo, status, created_at, finished_at, prompt) VALUES (?, 'repo', 'failed', '2026-01-01', ?, 'private prompt')");
    for (const [id, day] of [['aaaaaa', '01'], ['bbbbbb', '02'], ['cccccc', '03']]) insert.run(id, `2026-01-${day}`);
    require('../src/queue/db.js').addReview(db, { taskId: 'aaaaaa', model: 'm', tier: 'small', verdict: 'accepted' });
    const res = await fetchJSON('/api/reviews/inbox?limit=1', { port });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, [{ id: 'bbbbbb', repo: 'repo', status: 'failed', finished_at: '2026-01-02' }]);
  } finally { await closeServer({ server, db }); }
});

// --- Approval endpoints ---

test('GET /api/tasks/pending-approvals returns unapproved tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbM = require('../src/queue/db.js');
    dbM.createTask(db, { kind: 'prompt', prompt: 'pending approval', approval_required: 1 });
    dbM.createTask(db, { kind: 'prompt', prompt: 'approved', approval_required: 1 });
    const approvedTask = dbM.getTask(db, dbM.listTasks(db).find(t => t.prompt === 'approved')?.id);
    dbM.approveTask(db, approvedTask.id, 'lead');

    const res = await fetchJSON('/api/tasks/pending-approvals?limit=10', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.equal(res.data.length, 1);
    assert.equal(res.data[0].prompt, 'pending approval');
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/:id/approve marks task as approved', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const task = require('../src/queue/db.js').createTask(db, {
      kind: 'prompt', prompt: 'approve me', approval_required: 1,
    });
    const res = await fetchJSON(`/api/tasks/${task.id}/approve`, {
      port, method: 'POST', body: { approved_by: 'reviewer' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.approved_by, 'reviewer');
    assert.equal(res.data.approval_required, 0);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/:id/reject marks task as rejected', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, {
      kind: 'prompt', prompt: 'reject me', approval_required: 1,
    });
    const res = await fetchJSON(`/api/tasks/${task.id}/reject`, {
      port, method: 'POST', body: { rejected_by: 'reviewer', reason: 'bad idea' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'rejected');
    // The response is the stored row, and a rejection is not an approval: no
    // approval field may carry the rejector's name.
    assert.equal(res.data.approved_by, null);
    assert.equal(res.data.approved_at, null);
    // A rejection finishes the task, which is what age-based pruning reads.
    assert.ok(!Number.isNaN(Date.parse(res.data.finished_at)), 'finished_at is a valid timestamp');
    // The rejector is recorded on the event, its only home.
    const rejected = dbMod.listTaskEvents(db, task.id).filter(e => e.event === 'rejected');
    assert.equal(rejected.length, 1);
    assert.equal(JSON.parse(rejected[0].payload).rejected_by, 'reviewer');
  } finally { await closeServer({ server, db }); }
});

test('approved task becomes claimable via /api/tasks/next', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const task = require('../src/queue/db.js').createTask(db, {
      kind: 'prompt', prompt: 'approve then claim', approval_required: 1,
    });
    // Not claimable before approval
    let res = await fetchJSON('/api/tasks/next?worker=worker-1', { port, method: 'POST' });
    assert.equal(res.status, 204);

    // Approve it
    await fetchJSON(`/api/tasks/${task.id}/approve`, {
      port, method: 'POST', body: { approved_by: 'lead' },
    });

    // Now claimable
    res = await fetchJSON('/api/tasks/next?worker=worker-1', { port, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.data.id, task.id);
    assert.equal(res.data.status, 'running');
  } finally { await closeServer({ server, db }); }
});

// --- Usage and rate limits ---

test('GET /api/usage returns aggregated usage stats', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbM = require('../src/queue/db.js');
    const task = dbM.createTask(db, { kind: 'prompt', prompt: 'usage test' });
    dbM.claimNextTask(db, 'worker-1', {});
    dbM.completeTask(db, task.id, { status: 'succeeded', usage: { provider: 'p', model: 'm', inputTokens: 500, outputTokens: 1000, totalCost: 0.1 } });

    const res = await fetchJSON('/api/usage?days=7', { port });
    assert.equal(res.status, 200);
    assert.ok(res.data.total_cost >= 0.1);
    assert.equal(res.data.total_input, 500);
    assert.equal(res.data.total_output, 1000);
  } finally { await closeServer({ server, db }); }
});

test('GET /api/rate-limits returns configured limits', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    require('../src/queue/db.js').setRateLimit(db, { provider: 'test', metric: 'rpm', limit_val: 60 });
    require('../src/queue/db.js').setRateLimit(db, { provider: 'test', metric: 'concurrent', limit_val: 5 });

    const res = await fetchJSON('/api/rate-limits', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.ok(res.data.some(l => l.metric === 'rpm' && l.limit_val === 60));
    assert.ok(res.data.some(l => l.metric === 'concurrent' && l.limit_val === 5));
  } finally { await closeServer({ server, db }); }
});

test('GET /api/utilization returns utilization metrics', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    require('../src/queue/db.js').setRateLimit(db, { provider: 'util-test', metric: 'concurrent', limit_val: 10 });
    require('../src/queue/db.js').leaseResource(db, {
      id: 'util-lease', provider: 'util-test', metric: 'concurrent', amount: 3,
      task_id: 't1', expires_at: new Date(Date.now() + 3600000).toISOString(),
    });

    const res = await fetchJSON('/api/utilization', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    const util = res.data.find(u => u.provider === 'util-test' && u.metric === 'concurrent');
    assert.ok(util);
    assert.equal(util.used, 3);
    assert.equal(util.remaining, 7);
    assert.equal(util.utilization, 30);
  } finally { await closeServer({ server, db }); }
});

// Count SQL executions (not prepares) for one request: wrap db.prepare so every
// all/get/run/iterate is tallied while the database behaves as before.
function countExecutions(db) {
  const counts = { executed: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = prepare(sql);
    for (const method of ['all', 'get', 'run', 'iterate']) {
      const run = stmt[method].bind(stmt);
      stmt[method] = (...args) => { counts.executed += 1; return run(...args); };
    }
    return stmt;
  };
  counts.reset = () => { counts.executed = 0; return counts; };
  return counts;
}

test('GET /api/utilization reads the whole view in two statements and keeps its per-definition pick', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbM = require('../src/queue/db.js');
    // One provider with two global metrics, one with a model-scoped single
    // metric, and an expired lease that must not consume capacity.
    dbM.setRateLimit(db, { provider: 'util-multi', metric: 'concurrent', limit_val: 4 });
    dbM.setRateLimit(db, { provider: 'util-multi', metric: 'rpm', limit_val: 10 });
    dbM.setRateLimit(db, { provider: 'util-model', metric: 'tpm', model: 'm1', limit_val: 100 });
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    dbM.leaseResource(db, { id: 'l-concurrent', provider: 'util-multi', metric: 'concurrent', amount: 3, task_id: 't0', expires_at: future });
    dbM.leaseResource(db, { id: 'l-rpm', provider: 'util-multi', metric: 'rpm', amount: 2, task_id: 't1', expires_at: future });
    dbM.leaseResource(db, { id: 'l-rpm-expired', provider: 'util-multi', metric: 'rpm', amount: 7, task_id: 't2', expires_at: past });
    dbM.leaseResource(db, { id: 'l-tpm', provider: 'util-model', model: 'm1', metric: 'tpm', amount: 40, task_id: 't3', expires_at: future });

    const executions = countExecutions(db);

    executions.reset();
    const res = await fetchJSON('/api/utilization', { port });
    assert.equal(res.status, 200);
    assert.equal(executions.executed, 2, 'the whole view is two statements, not one per definition');
    assert.equal(res.data.length, 3, 'one entry per rate-limit definition');

    // Shape is unchanged, expired leases excluded.
    assert.deepEqual(res.data.find(row => row.provider === 'util-model'), {
      provider: 'util-model', metric: 'tpm', model: 'm1', limit: 100,
      used: 40, remaining: 60, utilization: 40,
    });
    // util-multi's two definitions both report the first block of their scope
    // ("concurrent" sorts first), which is what the endpoint has always done:
    // one entry per definition, each holding that scope's first block.
    assert.deepEqual(res.data.filter(row => row.provider === 'util-multi').map(row => row.metric), ['concurrent', 'concurrent']);
    assert.deepEqual(res.data.find(row => row.provider === 'util-multi'), {
      provider: 'util-multi', metric: 'concurrent', model: null, limit: 4,
      used: 3, remaining: 1, utilization: 75,
    });
    // The unfiltered view still equals the per-definition expression it replaced.
    assert.deepEqual(res.data, dbM.getRateLimits(db).map(
      rl => dbM.getProviderUtilization(db, rl.provider, rl.model || undefined)[0] || { metric: rl.metric, provider: rl.provider },
    ));

    const byProvider = await fetchJSON('/api/utilization?provider=util-multi', { port });
    assert.deepEqual(byProvider.data.map(row => row.metric), ['concurrent', 'rpm'], 'filtered view keeps metric order');
    assert.equal(byProvider.data.find(row => row.metric === 'concurrent').used, 3);
    assert.equal(byProvider.data.find(row => row.metric === 'rpm').used, 2, 'the expired lease does not count');

    const byModel = await fetchJSON('/api/utilization?provider=util-model&model=m1', { port });
    assert.deepEqual(byModel.data, dbM.getProviderUtilization(db, 'util-model', 'm1'));
    assert.equal(byModel.data[0].used, 40);
  } finally { await closeServer({ server, db }); }
});

// --- Auth enforcement ---

test('AUTH_TOKEN, when set, gates both reads and the claim endpoint, not just POST', async () => {
  const { server, db, port } = await makeTestServer();
  const prevToken = process.env.AUTH_TOKEN;
  process.env.AUTH_TOKEN = 'secret';
  try {
    // Unauthenticated POST is rejected.
    let res = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'x' },
    });
    assert.equal(res.status, 401);

    // Unauthenticated plain GET read is rejected (task list can contain
    // prompts/repo names; usage endpoints expose real spend).
    res = await fetchJSON('/api/tasks', { port });
    assert.equal(res.status, 401);

    // The review surfaces are gated too: the inbox lists completed work and
    // the verdict endpoint writes.
    assert.equal((await fetchJSON('/api/reviews/inbox', { port })).status, 401);
    assert.equal((await fetchJSON('/api/tasks/abcdef/review', { port, method: 'POST', body: {} })).status, 401);

    // Unauthenticated claim POST is rejected.
    res = await fetchJSON('/api/tasks/next', { port, method: 'POST' });
    assert.equal(res.status, 401);

    // Auth runs before the method gate: an unauthenticated wrong-method
    // request gets 401, not a 405 that describes the endpoint.
    res = await rawFetch('/api/tasks/next', { port });
    assert.equal(res.status, 401);
    assert.equal(res.headers.allow, undefined);

    // The cross-site fetch-metadata gate sits with the CORS origin gate, before
    // auth: a cross-site unsafe request is refused without revealing whether a
    // token would have been accepted.
    res = await rawFetch('/api/tasks/next', { port, method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(res.status, 403);

    // An authenticated wrong-method request does get the 405 (Allow: POST).
    res = await rawFetch('/api/tasks/next', { port, headers: { Authorization: 'Bearer secret' } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');

    // The static dashboard shell itself stays reachable without a token
    // (it embeds no live data and fetches /api/* client-side, which is gated).
    res = await fetch('/dashboard', { port });
    assert.equal(res.status, 200);
    // Its own client-side data fetches would otherwise 401 forever with no
    // way to supply a token — the dashboard must carry a mechanism to prompt
    // for and attach one once AUTH_TOKEN is set.
    assert.match(res.body, /authFetch/);
    assert.match(res.body, /Authorization.*Bearer/);

    // A correct bearer token is let through.
    res = await fetchJSON('/api/tasks', {
      port,
      headers: { Authorization: 'Bearer secret' },
      method: 'POST',
      body: { kind: 'prompt', prompt: 'x' },
    });
    assert.equal(res.status, 201);

    res = await fetchJSON('/api/tasks', { port, headers: { Authorization: 'Bearer secret' } });
    assert.equal(res.status, 200);
  } finally {
    if (prevToken === undefined) delete process.env.AUTH_TOKEN;
    else process.env.AUTH_TOKEN = prevToken;
    await closeServer({ server, db });
  }
});

// --- 404 ---

test('Unknown path returns 404', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/nonexistent', { port });
    assert.equal(res.status, 404);
  } finally { await closeServer({ server, db }); }
});

// --- Malformed JSON ---

test('POST with malformed JSON returns 400', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/tasks', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
        let b = '';
        r.on('data', c => b += c);
        r.on('end', () => resolve({ status: r.statusCode, body: b }));
      });
      req.on('error', reject);
      req.write('not json at all');
      req.end();
    });
    assert.equal(res.status, 400);
    assert.match(res.body, /malformed/i);
  } finally { await closeServer({ server, db }); }
});

// --- Integration: full task lifecycle via HTTP ---

test('Full lifecycle: create → claim → complete via HTTP', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    // 1. Create task
    let res = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'lifecycle test', source: 'http-test' },
    });
    assert.equal(res.status, 201);
    const taskId = res.data.id;

    // 2. List tasks — should see it
    res = await fetchJSON('/api/tasks?limit=10', { port });
    assert.equal(res.status, 200);
    assert.ok(res.data.some(t => t.id === taskId));

    // 3. Claim task — the response is the one surface that carries the proof
    res = await fetchJSON(`/api/tasks/next?worker=lifecycle-worker`, { port, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.data.id, taskId);
    assert.equal(res.data.status, 'running');
    assert.ok(res.data.claim_token, 'a successful claim issues its proof');
    assert.equal(res.headers['cache-control'], 'no-store', 'the proof must not be cached');
    const proof = res.data.claim_token;

    // 4. Get task detail — the proof is not part of any read view
    res = await fetchJSON(`/api/tasks/${taskId}`, { port });
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'running');
    assert.equal(res.data.claim_token, undefined);

    // 5. Complete task under that same proof
    res = await fetchJSON(`/api/tasks/${taskId}/result`, {
      port,
      method: 'POST',
      headers: { [CLAIM_PROOF_HEADER]: proof },
      body: { status: 'succeeded', branch: 'main', worker: 'lifecycle-worker' },
    });
    assert.equal(res.status, 200);

    // 6. Verify final state
    res = await fetchJSON(`/api/tasks/${taskId}`, { port });
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'succeeded');
    assert.ok(res.data.finished_at);
  } finally { await closeServer({ server, db }); }
});

test('GET /api/export/jsonl returns all task events as NDJSON', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    // Create and complete a task to generate events
    let res = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'export test' },
    });
    assert.equal(res.status, 201);
    const taskId = res.data.id;

    res = await fetchJSON(`/api/tasks/next?worker=export-worker`, { port, method: 'POST' });
    assert.equal(res.status, 200);
    const exportProof = res.data.claim_token;

    res = await fetchJSON(`/api/tasks/${taskId}/result`, {
      port,
      method: 'POST',
      headers: { [CLAIM_PROOF_HEADER]: exportProof },
      body: { status: 'succeeded', worker: 'export-worker' },
    });
    assert.equal(res.status, 200);

    // Fetch JSONL export using raw fetch because response is NDJSON
    const raw = await fetch('/api/export/jsonl', { port });
    assert.equal(raw.status, 200);
    assert.ok(raw.headers['content-type'].includes('application/x-ndjson'));

    // Parse NDJSON lines
    const lines = raw.body.trim().split('\n').filter(Boolean);
    assert.ok(lines.length > 0, 'should have at least one event line');

    const events = lines.map(line => JSON.parse(line));
    const eventTypes = events.map(e => e.event);
    assert.ok(eventTypes.includes('created'), 'should contain created event');
    assert.ok(eventTypes.includes('claimed'), 'should contain claimed event');
    assert.ok(eventTypes.includes('completed'), 'should contain completed event');
  } finally { await closeServer({ server, db }); }
});

test('memoizeWithTtl collapses repeated calls within the TTL window into one underlying call', () => {
  let calls = 0;
  const memoized = memoizeWithTtl(() => { calls++; return { n: calls }; }, 1000);

  const a = memoized();
  const b = memoized();
  const c = memoized();
  assert.equal(calls, 1, 'repeated calls within the TTL must not re-invoke the underlying function');
  assert.deepEqual(a, { n: 1 });
  assert.strictEqual(b, a, 'must return the exact same cached value, not a fresh call');
  assert.strictEqual(c, a);
});

test('memoizeWithTtl re-invokes the underlying function once the TTL has elapsed', async () => {
  let calls = 0;
  const memoized = memoizeWithTtl(() => { calls++; return calls; }, 20);

  assert.equal(memoized(), 1);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(memoized(), 2, 'expected a fresh call after the TTL elapsed');
});

// --- Dashboard: approve/reject/create controls ---

test('the dashboard embeds a syntactically valid script with approve/reject/create-task controls', () => {
  const match = DASHBOARD_HTML.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match, 'expected an embedded <script> tag');
  assert.doesNotThrow(() => new Function(match[1]), 'embedded script must be valid JS');

  for (const marker of ['approveTask', 'rejectTask', 'submitCreateTask', 'toggleCreateForm', 'postJson']) {
    assert.match(DASHBOARD_HTML, new RegExp(marker), `expected the dashboard script to define ${marker}`);
  }
  assert.match(DASHBOARD_HTML, /id="createForm"/);
  assert.match(DASHBOARD_HTML, /name="prompt"/);
});

test('dashboard safeHref allows HTTP(S) and neutralizes active URL schemes', () => {
  const match = DASHBOARD_HTML.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match);
  const start = match[1].indexOf('function esc(');
  const end = match[1].indexOf('// When AUTH_TOKEN', start);
  assert.ok(start >= 0 && end > start);
  const context = {
    URL,
    window: { location: { origin: 'https://dashboard.example' } },
  };
  vm.runInNewContext(`${match[1].slice(start, end)}\nthis.safeHref = safeHref;`, context);

  assert.equal(context.safeHref('javascript:alert(1)'), '#');
  assert.equal(context.safeHref('data:text/html,boom'), '#');
  assert.equal(context.safeHref('/tasks/1'), 'https://dashboard.example/tasks/1');
  assert.equal(context.safeHref('https://example.com/a?x=1&y=2'), 'https://example.com/a?x=1&amp;y=2');
});

test('API capture rejects missing server directories before contacting GitHub', async () => {
  let captures = 0;
  const state = await makeTestServer({ captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); } });
  try {
    const result = await fetchJSON('/api/tasks', {
      port: state.port, method: 'POST', body: { kind: 'github_issue', repo: path.join(state.root, 'not-created'), issue_num: 7 },
    });
    assert.equal(result.status, 400);
    assert.equal(captures, 0);
    assert.equal(state.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer(state); }
});

test('API capture caps concurrent fetches without queuing incomplete tasks', { timeout: 15_000 }, async () => {
  const releases = [];
  const state = await makeTestServer({ captureIssueInput: (_repo, number) => new Promise(resolve => {
    releases.push(() => resolve(snapshotForIssue(number)));
  }) });
  const pending = Array.from({ length: 4 }, (_, index) => fetchJSON('/api/tasks', {
    port: state.port, method: 'POST', body: { kind: 'github_issue', repo: state.root, issue_num: index + 1 },
  }));
  try {
    const deadline = Date.now() + 5000;
    while (releases.length < 4) {
      if (Date.now() > deadline) throw new Error('capture fixtures did not become ready');
      await delay(5);
    }
    const refused = await fetchJSON('/api/tasks', {
      port: state.port, method: 'POST', body: { kind: 'github_issue', repo: state.root, issue_num: 5 },
    });
    assert.equal(refused.status, 503);
    assert.equal(releases.length, 4);
    assert.equal(state.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
    releases.forEach(release => release());
    const accepted = await Promise.all(pending);
    assert.ok(accepted.every(result => result.status === 201));
    assert.equal(state.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 4);
  } finally {
    releases.forEach(release => release());
    await Promise.allSettled(pending);
    await closeServer(state);
  }
});

test('authentication gates GitHub capture before any server-side fetch', async () => {
  let captures = 0;
  const state = await makeTestServer({ captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); } });
  const previous = process.env.AUTH_TOKEN;
  process.env.AUTH_TOKEN = 'snapshot-test-token';
  try {
    const body = { kind: 'github_issue', repo: state.root, issue_num: 7 };
    const refused = await fetchJSON('/api/tasks', { port: state.port, method: 'POST', body });
    assert.equal(refused.status, 401);
    assert.equal(captures, 0);
    const accepted = await fetchJSON('/api/tasks', {
      port: state.port, method: 'POST', body, headers: { Authorization: 'Bearer snapshot-test-token' },
    });
    assert.equal(accepted.status, 201);
    assert.equal(captures, 1);
  } finally {
    if (previous === undefined) delete process.env.AUTH_TOKEN;
    else process.env.AUTH_TOKEN = previous;
    await closeServer(state);
  }
});

test('API issue capture failure leaves no task or approval to act on', async () => {
  const state = await makeTestServer({ captureIssueInput: async () => { throw new Error('GitHub capture unavailable'); } });
  try {
    const result = await fetchJSON('/api/tasks', {
      port: state.port, method: 'POST', body: { kind: 'github_issue', repo: state.root, issue_num: 7 },
    });
    assert.equal(result.status, 400);
    assert.equal(state.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer(state); }
});

test('API never refetches over corrupted pinned content', async () => {
  let captures = 0;
  const state = await makeTestServer({ captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); } });
  try {
    const input = snapshotForIssue(7);
    input.issue.body = 'tampered';
    const result = await fetchJSON('/api/tasks', {
      port: state.port, method: 'POST', body: { kind: 'github_issue', repo: state.root, issue_num: 7, prompt: JSON.stringify(input) },
    });
    assert.equal(result.status, 400);
    assert.equal(captures, 0);
    assert.equal(state.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer(state); }
});

for (const fields of [
  { issue_num: '7', prompt: '' },
  { issue_num: '7', prompt: 'do not silently discard this' },
  { issue_num: '', prompt: 'a standalone prompt' },
]) {
  test(`dashboard keeps issue and prompt requests distinct (${JSON.stringify(fields)})`, async () => {
    const start = DASHBOARD_HTML.indexOf('async function submitCreateTask(');
    const end = DASHBOARD_HTML.indexOf('\nasync function fetchData(', start);
    const requests = [];
    const alerts = [];
    let reset = false;
    const submit = vm.runInNewContext(`(${DASHBOARD_HTML.slice(start, end)})`, {
      FormData: class { get(name) { return fields[name] || ''; } },
      alert: message => alerts.push(message),
      postJson: async (_url, body) => requests.push(body),
      toggleCreateForm() {}, fetchData() {},
    });
    await submit({ preventDefault() {}, target: { reset() { reset = true; } } });
    if (fields.issue_num && fields.prompt) {
      assert.equal(requests.length, 0);
      assert.equal(reset, false);
      assert.match(alerts[0], /leave Prompt blank/);
    } else {
      assert.equal(requests.length, 1);
      assert.equal(requests[0].kind, fields.issue_num ? 'github_issue' : 'prompt');
      assert.equal(requests[0].prompt, fields.issue_num ? undefined : fields.prompt);
      assert.equal(reset, true);
    }
  });
}

test('the exact request shape submitCreateTask sends is accepted by POST /api/tasks', async () => {
  const { server, db, port, root } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');

    // Mirrors submitCreateTask's body for a prompt-only task (no issue_num):
    // kind derives to 'prompt'. trust_level 'agent' (the form's default
    // option) does NOT force approval_required — only 'untrusted' does
    // (server.js's create-time gate); 'agent' still can't execute bare in
    // agentq (only 'trusted_agent' can) but is immediately claimable here.
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', repo: undefined, issue_num: undefined, base_branch: undefined, model: undefined, trust_level: 'agent', prompt: 'do the thing' },
    });
    assert.equal(res.status, 201);
    const task = dbMod.getTask(db, res.data.id);
    assert.equal(task.prompt, 'do the thing');
    assert.equal(task.kind, 'prompt');
    assert.equal(task.approval_required, 0);

    // The github-issue-shaped submission (issue_num present -> kind: 'github_issue').
    const res2 = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'github_issue', repo: root, issue_num: 7, base_branch: 'main', model: 'auto', trust_level: 'trusted_agent' },
    });
    assert.equal(res2.status, 201);
    const task2 = dbMod.getTask(db, res2.data.id);
    assert.equal(task2.issue_num, 7);
    assert.equal(task2.trust_level, 'trusted_agent');
    assert.equal(JSON.parse(task2.prompt).body, 'fixture body');
    assert.match(JSON.parse(task2.prompt).sha256, /^[a-f0-9]{64}$/);

    // The form's 'untrusted' option does force approval_required — unlike
    // task/task2 above, which are immediately claimable (see the dedicated
    // "forces approval for an untrusted task" test for the claim-blocking
    // behavior in isolation).
    const res3 = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', trust_level: 'untrusted', prompt: 'from an untrusted source' },
    });
    assert.equal(res3.status, 201);
    const task3 = dbMod.getTask(db, res3.data.id);
    assert.equal(task3.approval_required, 1);
  } finally { await closeServer({ server, db }); }
});

test('the dashboard\'s approve/reject buttons hit the same endpoints end-to-end', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t1 = dbMod.createTask(db, { kind: 'prompt', prompt: 'needs review 1', trust_level: 'agent', approval_required: 1 });
    const t2 = dbMod.createTask(db, { kind: 'prompt', prompt: 'needs review 2', trust_level: 'agent', approval_required: 1 });

    // approveTask(id) -> POST /api/tasks/:id/approve { approved_by }
    let res = await fetchJSON(`/api/tasks/${t1.id}/approve`, { port, method: 'POST', body: { approved_by: 'alice' } });
    assert.equal(res.status, 200);
    assert.equal(dbMod.getTask(db, t1.id).approved_by, 'alice');
    assert.equal(dbMod.getTask(db, t1.id).approval_required, 0);

    // rejectTask(id) -> POST /api/tasks/:id/reject { rejected_by, reason }
    res = await fetchJSON(`/api/tasks/${t2.id}/reject`, { port, method: 'POST', body: { rejected_by: 'bob', reason: 'not needed' } });
    assert.equal(res.status, 200);
    assert.equal(dbMod.getTask(db, t2.id).status, 'rejected');
  } finally { await closeServer({ server, db }); }
});

// --- Task detail and SSE ---

test('GET /api/tasks/:id returns task detail with events', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'prompt', prompt: 'detail test' });
    const res = await fetchJSON(`/api/tasks/${task.id}`, { port });
    assert.equal(res.status, 200);
    assert.equal(res.data.id, task.id);
    assert.ok(Array.isArray(res.data.events));
    assert.ok(res.data.events.length > 0);
    assert.equal(res.data.events[0].event, 'created');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/events returns SSE headers', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET' }, (r) => {
        // Read first chunk then abort
        r.once('data', () => { r.destroy(); resolve({ status: r.statusCode, headers: r.headers }); });
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/event-stream');
    assert.equal(res.headers['cache-control'], 'no-cache');
  } finally { await closeServer({ server, db }); }
});

test('GET /api/events enforces the concurrent client cap', async () => {
  const { server, db, port } = await makeTestServer();
  const responses = [];
  try {
    await Promise.all(Array.from({ length: 100 }, () => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET' }, response => {
        response.once('data', () => {
          responses.push(response);
          resolve();
        });
        response.once('error', reject);
      });
      req.once('error', reject);
      req.end();
    })));

    const denied = await fetchJSON('/api/events', { port });
    assert.equal(denied.status, 503);
    assert.match(denied.data.error, /Too many event-stream clients/);
  } finally {
    closeSseClients();
    for (const response of responses) response.destroy();
    await closeServer({ server, db });
  }
});

test('graceful shutdown closes active SSE clients', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET' }, response => {
        response.once('data', () => closeSseClients());
        response.once('end', resolve);
        response.once('error', reject);
      });
      req.once('error', reject);
      req.end();
    });
  } finally { await closeServer({ server, db }); }
});

/** Read the opening bytes of an SSE response, then hang up. */
function openEventStream(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET', headers }, (res) => {
      res.once('data', (chunk) => {
        res.destroy();
        resolve({ status: res.statusCode, headers: res.headers, first: String(chunk) });
      });
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end();
  });
}

test('GET /api/events requires the bearer header once AUTH_TOKEN is set', async () => {
  const { server, db, port } = await makeTestServer();
  const previous = process.env.AUTH_TOKEN;
  process.env.AUTH_TOKEN = 'events-token';
  try {
    // The stream is an /api read like any other: no header, no stream.
    const refused = await rawFetch('/api/events', { port });
    assert.equal(refused.status, 401);
    assert.equal(refused.headers['content-type'], 'application/json');
    assert.equal(refused.headers['cache-control'], undefined);

    // A token in the URL is not a way around it, and the refusal never echoes
    // the value back.
    const queryOnly = await rawFetch('/api/events?token=events-token', { port });
    assert.equal(queryOnly.status, 401);
    assert.ok(!queryOnly.body.includes('events-token'));

    // Refused with a valid header too: copying an old URL must not work.
    const both = await rawFetch('/api/events?token=events-token', {
      port, headers: { Authorization: 'Bearer events-token' },
    });
    assert.equal(both.status, 400);
    assert.match(JSON.parse(both.body).error, /not accepted in the URL/);
    assert.ok(!both.body.includes('events-token'));

    const accepted = await openEventStream(port, { Authorization: 'Bearer events-token' });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers['content-type'], 'text/event-stream');
    assert.match(accepted.first, /^retry: 3000/);
  } finally {
    closeSseClients();
    if (previous === undefined) delete process.env.AUTH_TOKEN;
    else process.env.AUTH_TOKEN = previous;
    await closeServer({ server, db });
  }
});

test('GET /api/events refuses a URL token even with authentication disabled', async () => {
  const { server, db, port } = await makeTestServer();
  const previous = process.env.AUTH_TOKEN;
  delete process.env.AUTH_TOKEN;
  try {
    for (const path of ['/api/events?token=shout-me-not', '/api/events?token=']) {
      const res = await rawFetch(path, { port });
      assert.equal(res.status, 400);
      assert.match(JSON.parse(res.body).error, /not accepted in the URL/);
      assert.ok(!res.body.includes('shout-me-not'));
    }

    // A token-free local install still gets its stream, and it asks for no
    // credential of its own.
    const accepted = await openEventStream(port);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers['content-type'], 'text/event-stream');
  } finally {
    closeSseClients();
    if (previous === undefined) delete process.env.AUTH_TOKEN;
    else process.env.AUTH_TOKEN = previous;
    await closeServer({ server, db });
  }
});

test('GET /api/workers/stale returns workers older than maxAge', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    // Register a worker with an old last_seen
    dbMod.registerWorker(db, { id: 'old-worker', name: 'old' });
    db.prepare('UPDATE workers SET last_seen = ? WHERE id = ?').run(
      new Date(Date.now() - 300 * 1000).toISOString(), 'old-worker'
    );
    const res = await fetchJSON('/api/workers/stale?maxAge=120', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.ok(res.data.some(w => w.id === 'old-worker'));
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/prune removes old completed tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    // Create a completed task with an old finished_at
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'old task' });
    dbMod.claimNextTask(db, 'worker-1');
    dbMod.completeTask(db, t.id, { status: 'succeeded' }, { claimedBy: 'worker-1' });
    // Set finished_at to 31 days ago
    db.prepare('UPDATE tasks SET finished_at = ? WHERE id = ?').run(
      new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(), t.id
    );
    const res = await fetchJSON('/api/tasks/prune?maxAgeDays=30', { port, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.data.pruned, 1);
    assert.ok(res.data.ids.includes(t.id));
  } finally { await closeServer({ server, db }); }
});

test('DELETE /api/tasks/:id removes a completed task', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'to delete' });
    dbMod.claimNextTask(db, 'worker-1');
    dbMod.completeTask(db, t.id, { status: 'succeeded' }, { claimedBy: 'worker-1' });
    const res = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(res.data.pruned, 1);
    // Verify task is gone
    const check = await fetchJSON(`/api/tasks/${t.id}`, { port });
    assert.equal(check.status, 404);
  } finally { await closeServer({ server, db }); }
});

test('DELETE /api/tasks/:id rejects running tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'running task' });
    dbMod.claimNextTask(db, 'worker-1');
    const res = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'DELETE' });
    assert.equal(res.status, 400);
    assert.match(res.body, /running/);
  } finally { await closeServer({ server, db }); }
});

test('PATCH /api/tasks/:id updates priority', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'priority test' });
    const res = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 10 } });
    assert.equal(res.status, 200);
    assert.equal(res.data.priority, 10);
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/bulk/approve approves multiple tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t1 = dbMod.createTask(db, { kind: 'prompt', prompt: 'bulk 1', approval_required: 1 });
    const t2 = dbMod.createTask(db, { kind: 'prompt', prompt: 'bulk 2', approval_required: 1 });
    const res = await fetchJSON('/api/tasks/bulk/approve', {
      port, method: 'POST', body: { ids: [t1.id, t2.id], approved_by: 'admin' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.length, 2);
    assert.ok(res.data.every(r => r.status === 'approved'));
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/bulk/delete deletes completed tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t1 = dbMod.createTask(db, { kind: 'prompt', prompt: 'to delete 1' });
    const t2 = dbMod.createTask(db, { kind: 'prompt', prompt: 'to delete 2' });
    dbMod.claimNextTask(db, 'worker-1');
    dbMod.completeTask(db, t1.id, { status: 'succeeded' }, { claimedBy: 'worker-1' });
    dbMod.claimNextTask(db, 'worker-1');
    dbMod.completeTask(db, t2.id, { status: 'succeeded' }, { claimedBy: 'worker-1' });
    const res = await fetchJSON('/api/tasks/bulk/delete', {
      port, method: 'POST', body: { ids: [t1.id, t2.id] }
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.length, 2);
    assert.ok(res.data.every(r => r.status === 'deleted'));
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks/export returns JSONL by default', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    dbMod.createTask(db, { kind: 'prompt', prompt: 'export test' });
    const res = await fetch('/api/tasks/export', { port });
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-type'].includes('ndjson'));
    assert.ok(res.body.includes('export test'));
  } finally { await closeServer({ server, db }); }
});

test('GET /api/tasks/export?format=csv returns CSV', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    dbMod.createTask(db, { kind: 'prompt', prompt: 'csv test' });
    const res = await fetch('/api/tasks/export?format=csv', { port });
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-type'].includes('csv'));
    assert.ok(res.body.includes('id,kind,status'));
    assert.ok(res.body.includes('csv test'));
  } finally { await closeServer({ server, db }); }
});

test('POST /api/tasks/bulk/reject rejects multiple tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t1 = dbMod.createTask(db, { kind: 'prompt', prompt: 'bulk reject 1', approval_required: 1 });
    const t2 = dbMod.createTask(db, { kind: 'prompt', prompt: 'bulk reject 2', approval_required: 1 });
    const res = await fetchJSON('/api/tasks/bulk/reject', {
      port, method: 'POST', body: { ids: [t1.id, t2.id], rejected_by: 'admin', reason: 'not needed' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.length, 2);
    assert.ok(res.data.every(r => r.status === 'rejected'));
  } finally { await closeServer({ server, db }); }
});

test('PATCH /api/tasks/:id rejects updating running tasks', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'running priority' });
    dbMod.claimNextTask(db, 'worker-1');
    const res = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 5 } });
    assert.equal(res.status, 409);
    assert.match(res.body, /running/);
  } finally { await closeServer({ server, db }); }
});

test('PATCH /api/tasks/:id applies priority and prompt together', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'original prompt', priority: 1 });
    const res = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 10, prompt: 'both fields' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.priority, 10);
    assert.equal(res.data.prompt, 'both fields');
    const stored = dbMod.getTask(db, t.id);
    assert.equal(stored.priority, 10);
    assert.equal(stored.prompt, 'both fields');
  } finally { await closeServer({ server, db }); }
});

test('PATCH /api/tasks/:id rejects a non-numeric priority without writing either field', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'original prompt', priority: 1 });
    for (const priority of ['10', true, [10]]) {
      const res = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority, prompt: 'changed' } });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /finite number/);
      const stored = dbMod.getTask(db, t.id);
      assert.equal(stored.priority, 1, 'the valid prompt must not be written either');
      assert.equal(stored.prompt, 'original prompt');
    }

    // An absent or null priority still means "not supplied", as before.
    const promptOnly = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: null, prompt: 'prompt only' } });
    assert.equal(promptOnly.status, 200);
    assert.equal(promptOnly.data.priority, 1);
    assert.equal(promptOnly.data.prompt, 'prompt only');
  } finally { await closeServer({ server, db }); }
});

test('PATCH /api/tasks/:id refuses a pinned prompt but still accepts priority', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, {
      kind: 'github_issue', repo: 'test/repo', issue_num: 3, priority: 2,
      prompt: JSON.stringify(snapshotForIssue(3)),
    });
    const refused = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 9, prompt: 'edited input' } });
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /immutable/i);
    const stored = dbMod.getTask(db, t.id);
    assert.equal(stored.priority, 2, 'the refused patch must not carry the priority through');
    assert.equal(stored.prompt, t.prompt);

    const priorityOnly = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 9 } });
    assert.equal(priorityOnly.status, 200);
    assert.equal(priorityOnly.data.priority, 9);
    assert.equal(priorityOnly.data.prompt, t.prompt);
  } finally { await closeServer({ server, db }); }
});

test('PATCH /api/tasks/:id reports a missing task as 404', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks/00000000-0000-4000-8000-000000000000', {
      port, method: 'PATCH', body: { priority: 5 },
    });
    assert.equal(res.status, 404);
    assert.match(res.data.error, /not found/);
  } finally { await closeServer({ server, db }); }
});

test('PATCH emits task-updated only for an applied update', async () => {
  const { server, db, port } = await makeTestServer();
  let sse;
  try {
    sse = await connectSse(port); // subscribed before the first mutation
    const dbMod = require('../src/queue/db.js');
    const t = dbMod.createTask(db, { kind: 'prompt', prompt: 'original prompt', priority: 1 });

    const first = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 5 } });
    assert.equal(first.status, 200);
    await sse.waitFor('task-updated', 1);

    const refused = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 'high' } });
    assert.equal(refused.status, 400);

    const second = await fetchJSON(`/api/tasks/${t.id}`, { port, method: 'PATCH', body: { priority: 6 } });
    assert.equal(second.status, 200);
    await sse.waitFor('task-updated', 2);

    // A refused patch broadcasts nothing: only the two applied writes are here.
    assert.deepEqual(sse.ofType('task-updated').map((event) => event.data.priority), [5, 6]);
  } finally {
    if (sse) sse.close();
    await closeServer({ server, db });
  }
});

// --- Jules sessions ---

test('GET /api/jules-sessions returns sessions', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'jules', prompt: 'jules test' });
    dbMod.storeJulesSession(db, { taskId: task.id, sessionName: 'sessions/jules-1', state: 'PLANNING' });
    dbMod.storeJulesSession(db, { taskId: task.id, sessionName: 'sessions/jules-2', state: 'COMPLETED' });
    const res = await fetchJSON('/api/jules-sessions', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.ok(res.data.length >= 2);
  } finally { await closeServer({ server, db }); }
});

test('GET /api/jules-sessions?state=PLANNING filters by state', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'jules', prompt: 'jules filter' });
    dbMod.storeJulesSession(db, { taskId: task.id, sessionName: 'sessions/s1', state: 'PLANNING' });
    dbMod.storeJulesSession(db, { taskId: task.id, sessionName: 'sessions/s2', state: 'COMPLETED' });
    const res = await fetchJSON('/api/jules-sessions?state=PLANNING', { port });
    assert.equal(res.status, 200);
    assert.ok(res.data.every(s => s.state === 'PLANNING'));
  } finally { await closeServer({ server, db }); }
});

test('GET /api/jules-sessions/inflight returns non-terminal sessions', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const task = dbMod.createTask(db, { kind: 'jules', prompt: 'jules inflight' });
    dbMod.storeJulesSession(db, { taskId: task.id, sessionName: 'sessions/i1', state: 'CODING' });
    dbMod.storeJulesSession(db, { taskId: task.id, sessionName: 'sessions/i2', state: 'COMPLETED' });
    const res = await fetchJSON('/api/jules-sessions/inflight', { port });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.ok(res.data.every(s => s.state !== 'COMPLETED' && s.state !== 'FAILED' && s.state !== 'SUCCEEDED' && s.state !== 'CANCELLED'));
  } finally { await closeServer({ server, db }); }
});

// --- Reserved task sources (round 2) ---

for (const source of ['cli', 'mcp', 'agentq']) {
  test(`POST /api/tasks rejects the reserved source '${source}'`, async () => {
    const { server, db, port } = await makeTestServer();
    try {
      const res = await fetchJSON('/api/tasks', {
        port,
        method: 'POST',
        body: { kind: 'prompt', prompt: 'mint a local task', source, approval_required: 1 },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /reserved/);
      assert.equal(require('../src/queue/db.js').listTasks(db).length, 0);
    } finally { await closeServer({ server, db }); }
  });
}

test('a reserved source is rejected before any issue capture runs', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'github_issue', repo: root, issue_num: 7, source: 'cli' },
    });
    assert.equal(res.status, 400);
    assert.equal(captures, 0, 'a rejected request must not trigger a capture');
  } finally { await closeServer({ server, db }); }
});

test('an HTTP-created unapproved task is not claimable by a local worker', async () => {
  const { server, db, port, root } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'needs approval', source: 'dashboard', approval_required: 1 },
    });
    assert.equal(res.status, 201);

    const dbModule = require('../src/queue/db.js');
    const { SqliteSource } = require('../src/queue/sources.js');
    // The local worker opens the SAME database file the server uses.
    const local = new SqliteSource(path.join(root, 'test.sqlite'));
    try {
      assert.equal(await local.claimNext(), null, 'approval still gates a non-reserved source');
      assert.equal(dbModule.getTask(db, res.data.id).status, 'pending');
      dbModule.approveTask(db, res.data.id, 'reviewer');
      const claimed = await local.claimNext({ allowUntrusted: true });
      assert.equal(claimed.id, res.data.id);
    } finally {
      await local.stop();
    }
  } finally { await closeServer({ server, db }); }
});

// --- Creation input contract (POST /api/tasks) ---

// Every body here must be refused before any side effect: no GitHub capture,
// no row in the database. They are inert fixture values, not reproductions.
const REFUSED_CREATION_BODIES = [
  ['an unknown field', { kind: 'prompt', prompt: 'x', tickle: true }],
  ['the orchestrator-owned id', { kind: 'prompt', prompt: 'x', id: 'chosen-by-client' }],
  ['the orchestrator-owned claim_token', { kind: 'prompt', prompt: 'x', claim_token: 'proof' }],
  ['the orchestrator-owned result', { kind: 'prompt', prompt: 'x', result: '{"status":"succeeded"}' }],
  ['the orchestrator-owned created_at', { kind: 'prompt', prompt: 'x', created_at: '2020-01-01T00:00:00Z' }],
  ['the orchestrator-owned task_input', { kind: 'prompt', prompt: 'x', task_input: {} }],
  ['a numeric kind', { kind: 5, prompt: 'x' }],
  ['a kind that is not a token', { kind: 'GitHub Issue', prompt: 'x' }],
  ['a non-string prompt', { kind: 'prompt', prompt: 123 }],
  ['a whitespace-only prompt', { kind: 'prompt', prompt: '   ' }],
  ['a numeric repo', { kind: 'prompt', prompt: 'x', repo: 42 }],
  ['an empty repo', { kind: 'prompt', prompt: 'x', repo: '' }],
  ['an issue number as a string', { kind: 'github_issue', repo: '/tmp', issue_num: '7' }],
  ['issue number zero', { kind: 'github_issue', repo: '/tmp', issue_num: 0 }],
  ['a fractional issue number', { kind: 'github_issue', repo: '/tmp', issue_num: 1.5 }],
  ['issue_num on a prompt task', { kind: 'prompt', prompt: 'x', issue_num: 7 }],
  ['a github_issue task without an issue number', { kind: 'github_issue', repo: '/tmp' }],
  ['a spec task without pinned input', { kind: 'spec' }],
  ['a branch name that looks like an option', { kind: 'prompt', prompt: 'x', base_branch: '--force' }],
  ['a branch name with a dot-dot range', { kind: 'prompt', prompt: 'x', base_branch: 'main..evil' }],
  ['a branch name with whitespace', { kind: 'prompt', prompt: 'x', base_branch: 'main evil' }],
  ['a non-string branch name', { kind: 'prompt', prompt: 'x', base_branch: 5 }],
  ['a priority string', { kind: 'prompt', prompt: 'x', priority: 'high' }],
  ['a fractional priority', { kind: 'prompt', prompt: 'x', priority: 1.5 }],
  ['zero max attempts', { kind: 'prompt', prompt: 'x', max_attempts: 0 }],
  ['too many max attempts', { kind: 'prompt', prompt: 'x', max_attempts: 101 }],
  ['a string approval_required', { kind: 'prompt', prompt: 'x', approval_required: '1' }],
  ['an out-of-range approval_required', { kind: 'prompt', prompt: 'x', approval_required: 2 }],
  ['an unknown trust level', { kind: 'prompt', prompt: 'x', trust_level: 'trusted' }],
  ['a reserved source', { kind: 'prompt', prompt: 'x', source: 'cli' }],
  ['a source that is not a token', { kind: 'prompt', prompt: 'x', source: 'two words' }],
  ['depends_on that is not an array', { kind: 'prompt', prompt: 'x', depends_on: 'task-1' }],
  ['a blank depends_on entry', { kind: 'prompt', prompt: 'x', depends_on: [''] }],
  ['an array routing_policy', { kind: 'prompt', prompt: 'x', routing_policy: [] }],
  ['an unknown tier', { kind: 'prompt', prompt: 'x', routing_policy: { tier: 'huge' } }],
  ['a routing_policy extra key', { kind: 'prompt', prompt: 'x', routing_policy: { tier: 'small', retries: 2 } }],
  ['a string execution_policy', { kind: 'prompt', prompt: 'x', execution_policy: 'none' }],
  ['an unknown commit mode', { kind: 'prompt', prompt: 'x', execution_policy: { commit: 'sometimes' } }],
  ['a malformed commit author', { kind: 'prompt', prompt: 'x', execution_policy: { commit: 'none', author: { name: 'A', email: 'nope' } } }],
  ['an author with a key nothing stores', { kind: 'prompt', prompt: 'x', execution_policy: { commit: 'none', author: { name: 'A', email: 'a@b.c', phone: '1' } } }],
  ['an author that is not an object', { kind: 'prompt', prompt: 'x', execution_policy: { commit: 'none', author: 'A <a@b.c>' } }],
  ['a file: callback URL', { kind: 'prompt', prompt: 'x', callback_url: 'file:///etc/passwd' }],
  ['a javascript: callback URL', { kind: 'prompt', prompt: 'x', callback_url: 'javascript:alert(1)' }],
  ['a callback URL with credentials', { kind: 'prompt', prompt: 'x', callback_url: 'http://user:pass@127.0.0.1:9/hook' }],
  ['a relative callback URL', { kind: 'prompt', prompt: 'x', callback_url: 'not a url' }],
  ['a numeric executor', { kind: 'prompt', prompt: 'x', executor: 7 }],
  ['a numeric model', { kind: 'prompt', prompt: 'x', model: 7 }],
  ['a numeric provider', { kind: 'prompt', prompt: 'x', provider: 7 }],
  // The field is a quota path, not a vendor: a value no setup declares becomes a lease
  // bucket nothing funds, so it is refused before the insert.
  ['a provider that is not a configured quota path', { kind: 'prompt', prompt: 'x', provider: 'anthropic' }],
  ['a creatable status other than pending', { kind: 'prompt', prompt: 'x', status: 'running' }],
  ['a JSON object that is not a pinned snapshot', { kind: 'github_issue', issue_num: 7, prompt: '{"ticket":42}' }],
];

for (const [what, body] of REFUSED_CREATION_BODIES) {
  test(`POST /api/tasks refuses ${what} before capture or insert`, async () => {
    let captures = 0;
    const { server, db, port } = await makeTestServer({
      captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
    });
    try {
      const res = await fetchJSON('/api/tasks', { port, method: 'POST', body });
      assert.equal(res.status, 400, `expected a refusal, got ${res.status}: ${res.body}`);
      assert.equal(captures, 0, 'a refused request must not trigger a capture');
      assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0, 'a refused request must insert nothing');
    } finally { await closeServer({ server, db }); }
  });
}

test('POST /api/tasks names the accepted fields when it refuses an unknown one', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'x', tickle: true },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /Unknown field 'tickle'/);
    assert.match(res.data.error, /Accepted fields: kind, status, priority/);
  } finally { await closeServer({ server, db }); }
});

test('a GitHub capture refuses a repository path that is a file, without capturing', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    const notADirectory = path.join(root, 'not-a-directory');
    fs.writeFileSync(notADirectory, 'x');
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'github_issue', repo: notADirectory, issue_num: 7 },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /accessible repository directory/);
    assert.equal(captures, 0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer({ server, db }); }
});

test('the CLI orchestrator enqueue body, null optionals included, is accepted and stored as sent', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    // Mirrors OrchestratorSource.enqueue exactly: absolute repo, null for the
    // optionals it does not set, and a legacy issue snapshot captured here.
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: {
        kind: 'github_issue',
        repo: root,
        issue_num: 7,
        base_branch: 'main',
        model: 'auto',
        provider: null,
        routing_policy: { tier: 'small' },
        execution_policy: { commit: 'agent', author: null },
        prompt: null,
        executor: null,
        trust_level: 'trusted_agent',
        approval_required: 0,
      },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(captures, 1);

    const task = require('../src/queue/db.js').getTask(db, res.data.id);
    assert.equal(task.kind, 'github_issue');
    assert.equal(task.repo, root);
    assert.equal(task.issue_num, 7);
    assert.equal(task.base_branch, 'main');
    assert.equal(task.model, 'auto');
    assert.equal(task.provider, null);
    assert.equal(task.executor, null);
    assert.equal(task.trust_level, 'trusted_agent');
    assert.equal(task.approval_required, 0);
    assert.equal(task.source, null);
    assert.deepEqual(JSON.parse(task.routing_policy), { tier: 'small' });
    assert.deepEqual(JSON.parse(task.execution_policy), { commit: 'agent', author: null });
    const pinned = JSON.parse(task.prompt);
    assert.equal(pinned.ref, '7');
    assert.match(pinned.sha256, /^[a-f0-9]{64}$/);
  } finally { await closeServer({ server, db }); }
});

test('a CLI pinned snapshot for the same issue is accepted without capturing', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: {
        kind: 'github_issue',
        repo: root,
        issue_num: 7,
        prompt: JSON.stringify(snapshotForIssue(7)),
        base_branch: null,
        model: null,
        provider: null,
        routing_policy: null,
        execution_policy: null,
        executor: null,
        trust_level: null,
        approval_required: null,
      },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(captures, 0, 'a supplied snapshot is never replaced by live content');
    const task = require('../src/queue/db.js').getTask(db, res.data.id);
    assert.equal(JSON.parse(task.prompt).ref, '7');
    assert.equal(task.trust_level, 'agent');
  } finally { await closeServer({ server, db }); }
});

test('a supplied pinned snapshot for another issue is refused before any capture', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: {
        kind: 'github_issue',
        repo: root,
        issue_num: 7,
        prompt: JSON.stringify(snapshotForIssue(8)),
      },
    });
    assert.equal(res.status, 400);
    assert.equal(captures, 0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer({ server, db }); }
});

test('ordinary metadata and task policy from an operator are preserved', async () => {
  // `provider` is a quota path, so the fixture declares the one this task names.
  const { server, db, port, root } = await makeTestServer({
    config: { paths: [{ id: 'review-provider', name: 'Review', type: 'Wallet', fee: 0, startDate: '20260101' }] },
  });
  try {
    const executor = path.join(root, 'executor.sh');
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: {
        kind: 'prompt',
        prompt: 'run the checks',
        repo: root,
        base_branch: 'feature/policy',
        model: 'review-model',
        provider: 'review-provider',
        executor,
        routing_policy: { tier: 'big' },
        execution_policy: { commit: 'none', author: { name: 'Operator', email: 'operator@example.com' } },
        callback_url: 'http://127.0.0.1:9/hook',
        depends_on: [],
        priority: 5,
        max_attempts: 4,
        status: 'pending',
        source: 'api-test',
        approval_required: true,
        trust_level: 'agent',
      },
    });
    assert.equal(res.status, 201, res.body);

    const task = require('../src/queue/db.js').getTask(db, res.data.id);
    assert.equal(task.prompt, 'run the checks');
    assert.equal(task.repo, root);
    assert.equal(task.base_branch, 'feature/policy');
    assert.equal(task.model, 'review-model');
    assert.equal(task.provider, 'review-provider');
    assert.equal(task.executor, executor);
    assert.deepEqual(JSON.parse(task.routing_policy), { tier: 'big' });
    assert.deepEqual(JSON.parse(task.execution_policy), {
      commit: 'none', author: { name: 'Operator', email: 'operator@example.com' },
    });
    assert.equal(task.callback_url, 'http://127.0.0.1:9/hook');
    assert.equal(task.depends_on, '[]');
    assert.equal(task.priority, 5);
    assert.equal(task.max_attempts, 4);
    assert.equal(task.source, 'api-test');
    assert.equal(task.approval_required, 1);
    assert.equal(task.status, 'pending');
  } finally { await closeServer({ server, db }); }
});

test('an empty prompt on a GitHub task still means "capture the issue"', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'github_issue', repo: root, issue_num: 7, prompt: '' },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(captures, 1);
    const task = require('../src/queue/db.js').getTask(db, res.data.id);
    assert.equal(JSON.parse(task.prompt).ref, '7');
  } finally { await closeServer({ server, db }); }
});

test('the CLI empty-provider sentinel is accepted and stored as NULL', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    // attributePath() returns pathId '' for a model it cannot attribute, and
    // OrchestratorSource sends that value as-is. Empty means "unattributed".
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: 'unattributed', model: 'test-model', provider: '' },
    });
    assert.equal(res.status, 201, res.body);
    const task = require('../src/queue/db.js').getTask(db, res.data.id);
    assert.equal(task.model, 'test-model');
    assert.equal(task.provider, null);
  } finally { await closeServer({ server, db }); }
});

const QUOTA_PATHS = [
  // An alias entry: the operator's id differs from the bucket it funds.
  { id: 'gosingle', name: 'Orbit Go (single)', sourcePath: 'go', type: 'Wallet', fee: 10, startDate: '20260101' },
  { id: 'claudemax', name: 'Atlas Max', type: 'Wallet', fee: 100, startDate: '20260101' },
];

test('an enqueue provider must name a configured quota path and is stored canonical', async () => {
  const { server, db, port } = await makeTestServer({ config: { paths: QUOTA_PATHS } });
  try {
    const getTask = require('../src/queue/db.js').getTask;
    // The funded bucket's own id: stored as written.
    const direct = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'pinned', provider: 'claudemax' },
    });
    assert.equal(direct.status, 201, direct.body);
    assert.equal(getTask(db, direct.data.id).provider, 'claudemax');

    // An alias entry's id funds `go`: one bucket, so one spelling in the lease key.
    const alias = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'alias', provider: 'gosingle' },
    });
    assert.equal(alias.status, 201, alias.body);
    assert.equal(getTask(db, alias.data.id).provider, 'go');

    // A vendor, a typo and another machine's bucket are all the same refusal.
    const refused = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'vendor', provider: 'anthropic' },
    });
    assert.equal(refused.status, 400, refused.body);
    assert.match(refused.body, /Invalid 'provider'/);
    assert.match(refused.body, /not a quota path/);
  } finally { await closeServer({ server, db }); }
});

test('a JSON-looking instruction stays plain text unless it is a pinned snapshot', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const res = await fetchJSON('/api/tasks', {
      port,
      method: 'POST',
      body: { kind: 'prompt', prompt: '{"ticket":42}' },
    });
    assert.equal(res.status, 201, res.body);
    assert.equal(require('../src/queue/db.js').getTask(db, res.data.id).prompt, '{"ticket":42}');
  } finally { await closeServer({ server, db }); }
});

test('issue_num without kind still means github_issue, and a conflicting kind is refused', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    const dbMod = require('../src/queue/db.js');

    // The long-standing shorthand: no kind, a positive issue_num. The task is
    // a github_issue and its snapshot is captured here.
    const shorthand = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { repo: root, issue_num: 7 },
    });
    assert.equal(shorthand.status, 201, shorthand.body);
    assert.equal(shorthand.data.kind, 'github_issue');
    assert.equal(captures, 1);
    assert.equal(JSON.parse(dbMod.getTask(db, shorthand.data.id).prompt).ref, '7');

    // An explicit null is the same "not supplied".
    const nullKind = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: null, repo: root, issue_num: 8 },
    });
    assert.equal(nullKind.status, 201, nullKind.body);
    assert.equal(nullKind.data.kind, 'github_issue');
    assert.equal(captures, 2);
    assert.equal(JSON.parse(dbMod.getTask(db, nullKind.data.id).prompt).ref, '8');

    // The same shorthand with a pinned snapshot spends no capture at all.
    const pinned = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { repo: root, issue_num: 7, prompt: JSON.stringify(snapshotForIssue(7)) },
    });
    assert.equal(pinned.status, 201, pinned.body);
    assert.equal(pinned.data.kind, 'github_issue');
    assert.equal(captures, 2, 'a supplied snapshot is never replaced by live content');

    // No issue_num and no kind is still the store's default.
    const plain = await fetchJSON('/api/tasks', { port, method: 'POST', body: { prompt: 'plain' } });
    assert.equal(plain.status, 201, plain.body);
    assert.equal(plain.data.kind, 'prompt');

    // An explicit kind that contradicts issue_num is refused, never re-read as
    // github_issue: the caller named a kind and gets an answer about it.
    for (const kind of ['prompt', 'spec', 'feedback']) {
      const conflict = await fetchJSON('/api/tasks', {
        port, method: 'POST', body: { kind, prompt: 'x', repo: root, issue_num: 9 },
      });
      assert.equal(conflict.status, 400, `${kind}: ${conflict.body}`);
      assert.match(conflict.data.error, /issue_num/);
    }
    assert.equal(captures, 2, 'a refused request must not trigger a capture');
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 4);
  } finally { await closeServer({ server, db }); }
});

// The branch rule is git's own, plus the values git would read as something
// other than the branch it names: a leading `-` is an option in `git worktree
// add`'s argv, and `@`/`HEAD` name whatever is current, not a stored base.
const ACCEPTED_BRANCH_NAMES = [
  'main',
  'feature/policy',
  'release_2024',
  'release_',
  'fix/café-ñ',
  'v1.2.3',
  'topic/@scope',
  'a.lockfoo',
];

const REFUSED_BRANCH_NAMES = [
  '--force',
  '-x',
  '@',
  '@{-1}',
  'HEAD',
  'main@{1}',
  'main..evil',
  'main.lock',
  'main.',
  '.hidden',
  'a//b',
  '/main',
  'main/',
  'main~1',
  'main:ref',
  'main?',
  'main*',
  'main[0]',
  'main\\back',
  'main evil',
  'main\tname',
];

/** git's own verdict, the oracle the fixtures above are pinned to. */
function gitAcceptsBranch(name) {
  try {
    execFileSync('git', ['check-ref-format', `refs/heads/${name}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * The refusals that are this API's own, not git's: a leading `-` is an option
 * in `git worktree add`'s argv, and `@`/`HEAD` name whatever is current rather
 * than a stored base.
 */
function isExtraRefusal(name) {
  return name.startsWith('-') || name === '@' || name === 'HEAD';
}

test('base_branch accepts ordinary operator branches, unicode and a trailing underscore included', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    for (const name of ACCEPTED_BRANCH_NAMES) {
      const res = await fetchJSON('/api/tasks', {
        port, method: 'POST', body: { kind: 'prompt', prompt: 'x', base_branch: name },
      });
      assert.equal(res.status, 201, `'${name}': ${res.body}`);
      assert.equal(require('../src/queue/db.js').getTask(db, res.data.id).base_branch, name);
    }
  } finally { await closeServer({ server, db }); }
});

test('base_branch refuses what git cannot check out and what it would read as another target', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    for (const name of REFUSED_BRANCH_NAMES) {
      const res = await fetchJSON('/api/tasks', {
        port, method: 'POST', body: { kind: 'prompt', prompt: 'x', base_branch: name },
      });
      assert.equal(res.status, 400, `'${name}' must be refused, got ${res.status}: ${res.body}`);
      assert.match(res.data.error, /base_branch/);
    }
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer({ server, db }); }
});

test('the base_branch rule matches git check-ref-format on every fixture', async (t) => {
  // The API's rule is git's own plus `-`/`@`/`HEAD`; comparing verdicts one by
  // one is what keeps the hand-written validator honest.
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const { server, db, port } = await makeTestServer();
  try {
    for (const name of [...ACCEPTED_BRANCH_NAMES, ...REFUSED_BRANCH_NAMES]) {
      const res = await fetchJSON('/api/tasks', {
        port, method: 'POST', body: { kind: 'prompt', prompt: 'x', base_branch: name },
      });
      const accepted = res.status === 201;
      const expected = isExtraRefusal(name) ? false : gitAcceptsBranch(name);
      assert.equal(accepted, expected,
        `'${name}': API ${accepted ? 'accepted' : 'refused'}, git ${gitAcceptsBranch(name) ? 'accepts' : 'refuses'}`);
    }
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count,
      ACCEPTED_BRANCH_NAMES.length);
  } finally { await closeServer({ server, db }); }
});

test('an execution_policy author is exactly name and email, cleaned before it is normalised', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbMod = require('../src/queue/db.js');
    const created = await fetchJSON('/api/tasks', {
      port, method: 'POST',
      body: {
        kind: 'prompt', prompt: 'x',
        execution_policy: { commit: 'none', author: { name: '  Operator  ', email: ' operator@example.com ' } },
      },
    });
    assert.equal(created.status, 201, created.body);
    assert.deepEqual(JSON.parse(dbMod.getTask(db, created.data.id).execution_policy), {
      commit: 'none', author: { name: 'Operator', email: 'operator@example.com' },
    });

    // An author carrying anything else is refused rather than stored with the
    // extra key silently dropped.
    const extra = await fetchJSON('/api/tasks', {
      port, method: 'POST',
      body: { kind: 'prompt', prompt: 'x', execution_policy: { commit: 'none', author: { name: 'A', email: 'a@b.c', phone: '1' } } },
    });
    assert.equal(extra.status, 400);
    assert.match(extra.data.error, /execution_policy\.author/);
    assert.match(extra.data.error, /phone/);

    const wrongShape = await fetchJSON('/api/tasks', {
      port, method: 'POST',
      body: { kind: 'prompt', prompt: 'x', execution_policy: { commit: 'none', author: 'A <a@b.c>' } },
    });
    assert.equal(wrongShape.status, 400);
    assert.match(wrongShape.data.error, /execution_policy\.author/);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 1);
  } finally { await closeServer({ server, db }); }
});

test('a missing dependency is refused inside the insert, after the capture it cannot refund', async () => {
  let captures = 0;
  const { server, db, port, root } = await makeTestServer({
    captureIssueInput: async (_repo, number) => { captures++; return snapshotForIssue(number); },
  });
  try {
    // Shape validation is complete before the capture; the dependency check is
    // part of the insert transaction, so this request captures and still
    // inserts nothing. The documented contract says so.
    const res = await fetchJSON('/api/tasks', {
      port, method: 'POST',
      body: { kind: 'github_issue', repo: root, issue_num: 7, depends_on: ['no-such-task'] },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /Dependency task no-such-task not found/);
    assert.equal(captures, 1, 'the capture ran before the insert refused the request');
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
  } finally { await closeServer({ server, db }); }
});

// --- Path health: the server records the outcome of every remote attempt ---

test('a remote timeout and a remote error are recorded against the claimed path', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const timedOut = dbModule.createTask(db, { kind: 'prompt', prompt: 'slow', provider: 'mistral' });
    // Claim by id: a failed completion with retries left re-pends its task, so
    // "claim the next one" could otherwise hand back the previous task.
    const timedOutClaim = dbModule.claimTaskById(db, timedOut.id, 'worker-1', {});
    assert.ok(timedOutClaim);
    const timeoutRes = await fetchJSON(`/api/tasks/${timedOut.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(timedOutClaim),
      body: { status: 'failed', exit: 124, worker: 'worker-1' },
    });
    assert.equal(timeoutRes.status, 200);

    const errored = dbModule.createTask(db, { kind: 'prompt', prompt: 'broken', provider: 'codex' });
    const erroredClaim = dbModule.claimTaskById(db, errored.id, 'worker-1', {});
    assert.ok(erroredClaim);
    const errorRes = await fetchJSON(`/api/tasks/${errored.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(erroredClaim),
      body: { status: 'failed', exit: 7, retryable: false, worker: 'worker-1' },
    });
    assert.equal(errorRes.status, 200);

    const rows = dbModule.getPathOutcomes(db);
    assert.deepEqual(rows.map((row) => [row.path, row.outcome]), [['mistral', 'timeout'], ['codex', 'error']]);
  } finally { await closeServer({ server, db }); }
});

test('a remote success records ok and a failed verification records verify_failed', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const ok = dbModule.createTask(db, { kind: 'prompt', prompt: 'fine', provider: 'codex' });
    const okClaim = dbModule.claimTaskById(db, ok.id, 'worker-1', {});
    assert.ok(okClaim);
    const okRes = await fetchJSON(`/api/tasks/${ok.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(okClaim),
      body: { status: 'succeeded', exit: 0, verified: 1, worker: 'worker-1' },
    });
    assert.equal(okRes.status, 200);

    const unverified = dbModule.createTask(db, { kind: 'prompt', prompt: 'untested', provider: 'mistral' });
    const verifyClaim = dbModule.claimTaskById(db, unverified.id, 'worker-1', {});
    assert.ok(verifyClaim);
    const verifyRes = await fetchJSON(`/api/tasks/${unverified.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(verifyClaim),
      body: { status: 'unverified', exit: 0, verified: 0, worker: 'worker-1' },
    });
    assert.equal(verifyRes.status, 200);

    const rows = dbModule.getPathOutcomes(db);
    assert.deepEqual(rows.map((row) => [row.path, row.outcome]), [['codex', 'ok'], ['mistral', 'verify_failed']]);
  } finally { await closeServer({ server, db }); }
});

test('a task with no attributed path records nothing', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const task = dbModule.createTask(db, { kind: 'prompt', prompt: 'unattributed' });
    const claim = dbModule.claimTaskById(db, task.id, 'worker-1', {});
    assert.ok(claim);
    const res = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(claim),
      body: { status: 'succeeded', exit: 0, worker: 'worker-1' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(dbModule.getPathOutcomes(db), []);
  } finally { await closeServer({ server, db }); }
});

test('a rejected completion records no outcome', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const task = dbModule.createTask(db, { kind: 'prompt', prompt: 'never claimed', provider: 'codex' });
    // Not claimed by this worker: completeTask rejects the report.
    const res = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: { [CLAIM_PROOF_HEADER]: 'proof-this-worker-never-got' },
      body: { status: 'succeeded', exit: 0, worker: 'someone-else' },
    });
    assert.equal(res.status, 400);
    assert.deepEqual(dbModule.getPathOutcomes(db), []);
  } finally { await closeServer({ server, db }); }
});

// --- Claim proof: issued once, never readable, enforced on every write ---

test('the claim proof is issued once and is absent from reads, events and exports', async () => {
  const { server, db, port } = await makeTestServer();
  const sse = await openSse(port);
  try {
    const created = await fetchJSON('/api/tasks', {
      port, method: 'POST', body: { kind: 'prompt', prompt: 'proof surface' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.claim_token, undefined, 'creation is not a claim');
    const taskId = created.data.id;

    const claimed = await fetchJSON(`/api/tasks/next?worker=proof-surface-worker`, { port, method: 'POST' });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.id, taskId);
    const proof = claimed.data.claim_token;
    assert.ok(typeof proof === 'string' && proof.length > 0, 'the claim response carries the proof');
    assert.equal(claimed.headers['cache-control'], 'no-store');

    // Read surfaces: task detail, list, pending approvals, both export formats,
    // and the event export.
    const surfaces = {
      detail: await fetchJSON(`/api/tasks/${taskId}`, { port }),
      list: await fetchJSON('/api/tasks', { port }),
      approvals: await fetchJSON('/api/tasks/pending-approvals', { port }),
      tasksJsonl: await fetch('/api/tasks/export', { port }),
      tasksCsv: await fetch('/api/tasks/export?format=csv', { port }),
      events: await fetch('/api/export/jsonl', { port }),
    };
    for (const [name, surface] of Object.entries(surfaces)) {
      assert.equal(surface.status, 200, `${name} should succeed`);
      assert.ok(!surface.body.includes(proof), `${name} must not expose the claim proof`);
    }
    assert.equal(surfaces.detail.data.claim_token, undefined);
    assert.ok(surfaces.list.data.every(t => t.claim_token === undefined), 'no row carries the proof');
    assert.ok(!surfaces.tasksCsv.body.split('\n')[0].split(',').includes('claim_token'), 'no claim_token column');

    const completed = await fetchJSON(`/api/tasks/${taskId}/result`, {
      port,
      method: 'POST',
      headers: { [CLAIM_PROOF_HEADER]: proof },
      body: { status: 'succeeded', worker: 'proof-surface-worker' },
    });
    assert.equal(completed.status, 200);

    await delay(50);
    const frames = sse.frames.join('\n');
    assert.match(frames, /event: task-created/, 'the stream should carry the lifecycle events');
    assert.match(frames, /event: task-claimed/);
    assert.match(frames, /event: task-completed/);
    assert.ok(!frames.includes(proof), 'no SSE event may carry the claim proof');
  } finally {
    sse.response.destroy();
    closeSseClients();
    await closeServer({ server, db });
  }
});

test('a result report without the claim proof is refused and changes nothing', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const task = dbModule.createTask(db, { kind: 'prompt', prompt: 'needs proof' });
    const claim = dbModule.claimNextTask(db, 'proof-required-worker', {});
    assert.ok(claim && claim.id === task.id);

    const body = { status: 'succeeded', worker: 'proof-required-worker' };
    let res = await fetchJSON(`/api/tasks/${task.id}/result`, { port, method: 'POST', body });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /claim proof is required/);

    // A proof is not a substitute for the worker identity either.
    res = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port, method: 'POST', headers: proofHeaders(claim), body: { status: 'succeeded' },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /worker identity is required/);

    const row = dbModule.getTask(db, task.id);
    assert.equal(row.status, 'running');
    assert.equal(row.claim_token, claim.claim_token);
    assert.equal(row.result, null);
  } finally { await closeServer({ server, db }); }
});

test('a noncurrent claim proof cannot touch the claim that replaced it', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const task = dbModule.createTask(db, { kind: 'prompt', prompt: 'reclaimed' });
    const first = dbModule.claimNextTask(db, 'flaky-worker', {});
    assert.ok(first && first.id === task.id);
    // The first claim's lease expires and recovery re-pends the task, which the
    // same worker claims again: same task, same worker name, new claim.
    assert.ok(dbModule.recoverTask(db, task.id, {
      claimedBy: 'flaky-worker', claimToken: first.claim_token, reason: 'lease expired',
    }));
    const second = dbModule.claimTaskById(db, task.id, 'flaky-worker', {});
    assert.ok(second && second.id === task.id);
    assert.notEqual(second.claim_token, first.claim_token);
    const before = dbModule.getTask(db, task.id);

    // The older run reports late, under the proof it was given.
    const stale = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(first),
      body: { status: 'succeeded', branch: 'stale-run', worker: 'flaky-worker' },
    });
    assert.equal(stale.status, 400);

    const untouched = dbModule.getTask(db, task.id);
    assert.equal(untouched.status, 'running', 'the replacement claim keeps running');
    assert.equal(untouched.claim_token, second.claim_token);
    assert.equal(untouched.result, null, 'no result is written for the older run');
    assert.equal(untouched.lease_expires_at, before.lease_expires_at);
    assert.equal(untouched.finished_at, null);

    // The current claim's proof still cannot be used by another worker.
    const foreign = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(second),
      body: { status: 'succeeded', worker: 'other-worker' },
    });
    assert.equal(foreign.status, 400);
    assert.equal(dbModule.getTask(db, task.id).status, 'running');

    // Current ownership still succeeds.
    const current = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(second),
      body: { status: 'succeeded', branch: 'fresh-run', worker: 'flaky-worker' },
    });
    assert.equal(current.status, 200);
    const finished = dbModule.getTask(db, task.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(JSON.parse(finished.result).branch, 'fresh-run');
  } finally { await closeServer({ server, db }); }
});

test('a rejected report still audits, and the proof is never persisted or echoed', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    const task = dbModule.createTask(db, { kind: 'prompt', prompt: 'audited rejection' });
    const claim = dbModule.claimNextTask(db, 'audit-worker', {});
    assert.ok(claim && claim.id === task.id);

    const rejected = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(claim),
      body: { status: 'succeeded', worker: 'someone-else' },
    });
    assert.equal(rejected.status, 400);
    assert.ok(!JSON.stringify(rejected.headers).includes(claim.claim_token));

    const audit = dbModule.listTaskEvents(db, task.id);
    const orphaned = audit.find(ev => ev.event === 'orphaned_completion');
    assert.ok(orphaned, 'a rejected report must leave an audit event');
    assert.equal(JSON.parse(orphaned.payload).reportedBy, 'someone-else');
    assert.ok(!JSON.stringify(audit).includes(claim.claim_token), 'the audit trail carries no proof');

    // A caller that also pastes the proof into the result body does not get it
    // persisted: the body is the task's stored result.
    const accepted = await fetchJSON(`/api/tasks/${task.id}/result`, {
      port,
      method: 'POST',
      headers: proofHeaders(claim),
      body: {
        status: 'succeeded',
        branch: 'main',
        worker: 'audit-worker',
        claim_token: claim.claim_token,
        claimToken: claim.claim_token,
      },
    });
    assert.equal(accepted.status, 200);
    const stored = JSON.parse(dbModule.getTask(db, task.id).result);
    assert.equal(stored.branch, 'main');
    assert.equal(stored.claim_token, undefined, 'the stored result must not carry the proof');
    assert.equal(stored.claimToken, undefined);
    assert.ok(!JSON.stringify(dbModule.listTaskEvents(db, task.id)).includes(claim.claim_token));
  } finally { await closeServer({ server, db }); }
});

test('a heartbeat renews the claims it names and never renews by worker name', async () => {
  const { server, db, port } = await makeTestServer();
  try {
    const dbModule = require('../src/queue/db.js');
    dbModule.registerWorker(db, { id: 'hb-proof-worker', name: 'hb-proof-worker' });

    const mine = dbModule.createTask(db, { kind: 'prompt', prompt: 'my claim' });
    const myClaim = dbModule.claimTaskById(db, mine.id, 'hb-proof-worker', {});
    assert.ok(myClaim);
    // A second claim under the SAME worker name, e.g. a claim left behind by a
    // restart: the worker name alone must never keep it alive.
    const left = dbModule.createTask(db, { kind: 'prompt', prompt: 'left behind' });
    assert.ok(dbModule.claimTaskById(db, left.id, 'hb-proof-worker', {}));
    const staleLease = '2020-01-01T00:00:00.000Z';
    db.prepare('UPDATE tasks SET lease_expires_at = ?, last_heartbeat_at = NULL WHERE id IN (?, ?)')
      .run(staleLease, mine.id, left.id);

    let res = await fetchJSON('/api/workers/hb-proof-worker/heartbeat', {
      port,
      method: 'POST',
      body: { claims: [{ task_id: mine.id, claim_token: myClaim.claim_token, lease_minutes: 90 }] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);

    const renewed = dbModule.getTask(db, mine.id);
    const minutes = (Date.parse(renewed.lease_expires_at) - Date.now()) / 60_000;
    assert.ok(minutes > 85 && minutes <= 90, `renewed for ${Math.round(minutes)}min, expected ~90`);
    assert.ok(renewed.last_heartbeat_at);
    const untouched = dbModule.getTask(db, left.id);
    assert.equal(untouched.lease_expires_at, staleLease, 'an unnamed claim keeps its stale lease');
    assert.equal(untouched.last_heartbeat_at, null);

    // No claims at all: presence only.
    const workerBefore = dbModule.listWorkers(db).find(w => w.id === 'hb-proof-worker');
    await delay(10);
    res = await fetchJSON('/api/workers/hb-proof-worker/heartbeat', { port, method: 'POST', body: {} });
    assert.equal(res.status, 200);
    const workerAfter = dbModule.listWorkers(db).find(w => w.id === 'hb-proof-worker');
    assert.ok(workerAfter.last_seen >= workerBefore.last_seen);
    assert.equal(dbModule.getTask(db, left.id).lease_expires_at, staleLease);

    // A proof that does not match the claim renews nothing.
    res = await fetchJSON('/api/workers/hb-proof-worker/heartbeat', {
      port,
      method: 'POST',
      body: { claims: [{ task_id: left.id, claim_token: 'not-the-proof', lease_minutes: 90 }] },
    });
    assert.equal(res.status, 200);
    assert.equal(dbModule.getTask(db, left.id).lease_expires_at, staleLease);

    // A claim entry without its proof is a protocol error, not a presence beat.
    res = await fetchJSON('/api/workers/hb-proof-worker/heartbeat', {
      port, method: 'POST', body: { claims: [{ task_id: left.id, lease_minutes: 90 }] },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /task_id and claim_token/);
  } finally { await closeServer({ server, db }); }
});

// --- Reviews: inbox, dashboard evidence, and the fenced verdict write ---

test('dashboard inbox inspects the full ID and clears stale rows on refresh failure', async () => {
  const node = () => ({ children: [], append(...xs) { this.children.push(...xs); }, replaceChildren() { this.children = []; } });
  const list = node(), status = node(), button = node();
  const inspected = [];
  let ok = true;
  const load = vm.runInNewContext(`(${DASHBOARD_HTML.slice(DASHBOARD_HTML.indexOf('async function loadReviewInbox('), DASHBOARD_HTML.indexOf('function filterTasks('))})`, {
    document: { createElement: node, getElementById: id => id === 'reviewInboxList' ? list : status },
    authFetch: async () => ({ ok, json: async () => [{ id: 'abcdef00-1234', repo: '<example>', status: 'failed' }] }),
    showTaskDetail: id => inspected.push(id),
  });
  await load(button);
  const [inspect, label] = list.children[0].children;
  assert.match(label, /<example>/);
  inspect.onclick();
  assert.deepEqual(inspected, ['abcdef00-1234']);
  ok = false;
  await load(button);
  assert.equal(list.children.length, 0);
  assert.match(status.textContent, /Could not load/);
  assert.equal(button.disabled, false);
});

test('dashboard completion evidence distinguishes reported verification from executor success', () => {
  const start = DASHBOARD_HTML.indexOf('function completionText(');
  const end = DASHBOARD_HTML.indexOf('async function showTaskDetail(', start);
  const render = vm.runInNewContext(`(${DASHBOARD_HTML.slice(start, end)})`);
  assert.match(render(null), /No completion report/);
  assert.match(render('{'), /unreadable/);
  assert.equal(render('{"exit":0}'), 'Executor exit: 0\nReported verified: not recorded');
  assert.equal(render(JSON.stringify({ summary: '<example>', verified: 0, verification: {
    command: 'npm test', exit_code: 0, artifact_unchanged: false,
  }, branch: 'test-branch', log: 'test.log', completion_id: 'not-for-display' })),
  'Worker summary: <example>\nReported verified: no\nVerification command: npm test\nVerification exit: 0\nArtifact unchanged during verification: no\nBranch: test-branch\nLog path: test.log');
  assert.match(render({ verified: true, verification: {} }), /Reported verified: yes\nArtifact unchanged during verification: unknown/);
  assert.ok(render({ summary: 'a'.repeat(10000) }).length < 2100);
  assert.match(DASHBOARD_HTML, /getElementById\('completionEvidence'\)\.textContent = completionText\(data.result\)/);
});

test('dashboard verdict is attributed server-side and fenced against stale and duplicate writes', async () => {
  const { server, db, port } = await makeTestServer();
  const store = require('../src/queue/db.js');
  try {
    const task = store.createTask(db, { prompt: 'fixture', model: 'auto' });
    const url = '/api/tasks/' + task.id;
    const offer = async () => (await fetchJSON(url, { port })).data.review_offer;
    const submit = (revision, extra = {}) => fetchJSON(url + '/review', { port, method: 'POST',
      body: { revision, verdict: 'accepted-with-fixes', note: 'fixed fixture', ...extra } });
    assert.equal(await offer(), null, 'pending');
    db.prepare("UPDATE tasks SET status='failed' WHERE id=?").run(task.id);
    assert.equal(await offer(), null, 'no concrete model');
    store.createTaskEvent(db, task.id, 'model-chosen', { model: 'fixture/model', tier: 'small' });
    const old = await offer();
    assert.equal((await submit(old.revision, { model: 'not-the-model' })).status, 400);
    assert.equal((await submit(old.revision, { verdict: 'bad' })).status, 400);
    store.createTaskEvent(db, task.id, 'model-chosen', { model: 'fixture/second', tier: 'big' });
    assert.equal((await submit(old.revision)).status, 409);
    assert.deepEqual(store.listReviews(db), []);
    const current = await offer();
    const results = await Promise.all([submit(current.revision), submit(current.revision)]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const [review] = store.listReviews(db);
    assert.equal(review.model, 'fixture/second');
    assert.equal(review.tier, 'big');
    assert.equal(review.verdict, 'accepted-with-fixes');
    assert.equal(review.reviewer, 'dashboard');
    assert.equal(store.getTask(db, task.id).status, 'failed');
    assert.equal(await offer(), null);
    assert.deepEqual((await fetchJSON('/api/reviews/inbox', { port })).data, []);
  } finally { await closeServer({ server, db }); }
});
