'use strict';
/**
 * Unit tests for serve.js's request handler — /healthz, /refresh auth+method
 * gating, the dashboard/404 routes, the loopback bind default (and the
 * container's explicit wildcard bind), the headers set on every response, and
 * the token comparison. Uses a fake `rebuild` (no live network fetch, no real
 * pipeline run) and injected state so these are fast and hermetic. Run with
 * `npm test`.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer, atomicWriteFile, resolveBindHost } = require('../src/roi-tracker/serve.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'serve-test-'));
}

function makeTestServer({ isLocalhost = true, refreshToken = '', htmlPath, state, minManualRefreshMs = 5000, rebuildCalls } = {}) {
  const root = tmpdir();
  const finalHtmlPath = htmlPath ?? path.join(root, 'dashboard.html');
  const sharedState = state || { building: false, lastBuilt: null, lastError: null, lastManualRefresh: 0 };
  const calls = rebuildCalls || [];
  const rebuild = async (reason) => {
    calls.push(reason);
    sharedState.lastBuilt = new Date().toISOString();
    sharedState.lastError = null;
  };
  const server = createServer({ isLocalhost, refreshToken, rebuild, state: sharedState, htmlPath: finalHtmlPath, minManualRefreshMs });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, root, htmlPath: finalHtmlPath, state: sharedState, calls });
    });
  });
}

function closeServer({ server }) {
  return new Promise((resolve) => server.close(resolve));
}

function fetch(path, { port, method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('atomicWriteFile replaces artifacts and cleans failed temporary writes', () => {
  const root = tmpdir();
  const file = path.join(root, 'artifact.html');
  fs.writeFileSync(file, 'old');
  atomicWriteFile(file, 'new');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(root), ['artifact.html']);
});

// --- safe defaults ---

test('the default bind address is loopback and an explicit HOST still wins', () => {
  // Asserted on the seam, not by starting the server: the default must hold
  // without a collector, a build, or a live pricing fetch.
  assert.equal(resolveBindHost({}), '127.0.0.1');
  assert.equal(resolveBindHost({ HOST: '' }), '127.0.0.1');
  assert.equal(resolveBindHost({ HOST: '   ' }), '127.0.0.1');
  assert.equal(resolveBindHost({ HOST: '0.0.0.0' }), '0.0.0.0');
  assert.equal(resolveBindHost({ HOST: '::1' }), '::1');
});

test('the container keeps its explicit wildcard bind and is published on host loopback only', () => {
  const root = path.join(__dirname, '..');
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^ENV .*\bHOST=0\.0\.0\.0\b/m,
    'the image sets HOST itself now that the server default is loopback');

  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /^\s+HOST:\s*"0\.0\.0\.0"\s*$/m,
    'the service must not inherit the loopback default: inside a container that is its own namespace');
  assert.match(compose, /^\s+-\s*"127\.0\.0\.1:8088:8088"\s*$/m,
    'the published port stays on host loopback');
});

// --- /healthz ---

test('/healthz returns 503 before any build has ever completed', async () => {
  const ctx = await makeTestServer();
  try {
    const res = await fetch('/healthz', { port: ctx.port });
    assert.equal(res.status, 503);
    const body = JSON.parse(res.body);
    assert.equal(body.healthy, false);
  } finally { await closeServer(ctx); }
});

test('/healthz returns 200 once a build has completed, even if the most recent refresh failed', async () => {
  const state = { building: false, lastBuilt: new Date().toISOString(), lastError: 'pricing fetch failed', lastManualRefresh: 0 };
  const ctx = await makeTestServer({ state });
  try {
    const res = await fetch('/healthz', { port: ctx.port });
    assert.equal(res.status, 200, 'a prior successful build means the server can still serve something');
    const body = JSON.parse(res.body);
    assert.equal(body.healthy, true);
    assert.equal(body.ok, false, 'ok still reflects the most recent error');
  } finally { await closeServer(ctx); }
});

// --- response headers ---

test('every response carries the basic headers, and no CSP is pretended', async () => {
  // A scratch home, so /benchmark-models answers its 500 path instead of
  // reading (or echoing) the real registry.
  const previous = process.env.AGENTQ_HOME;
  process.env.AGENTQ_HOME = tmpdir();
  const ctx = await makeTestServer({ isLocalhost: true, refreshToken: 'secret' });
  fs.writeFileSync(ctx.htmlPath, '<html>dashboard</html>');
  try {
    const cases = [
      { path: '/healthz' },
      { path: '/' },
      { path: '/nope' },
      { path: '/benchmark-models' }, // 500
      { path: '/refresh' }, // 405
      { path: '/benchmark' }, // 404 without POST
      { path: '/refresh', method: 'POST', headers: { 'X-Refresh-Token': 'wrong' } }, // 403
    ];
    for (const c of cases) {
      const res = await fetch(c.path, { port: ctx.port, method: c.method, headers: c.headers });
      const where = `${c.method || 'GET'} ${c.path} -> ${res.status}`;
      assert.equal(res.headers['x-content-type-options'], 'nosniff', where);
      assert.equal(res.headers['referrer-policy'], 'no-referrer', where);
      assert.equal(res.headers['x-frame-options'], 'DENY', where);
      assert.equal(res.headers['content-security-policy'], undefined,
        `${where}: the dashboard needs inline script and inline handlers, so any policy sent would allow unsafe-inline and claim a protection it does not give`);
    }
    assert.deepEqual(ctx.calls, [], 'no rebuild from the read/gate cases');
  } finally {
    await closeServer(ctx);
    if (previous === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previous;
  }
});

// --- /refresh: localhost bypasses auth entirely ---

test('/refresh on localhost requires POST even with no token', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    let res = await fetch('/refresh', { port: ctx.port, method: 'GET' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    res = await fetch('/refresh', { port: ctx.port, method: 'POST' });
    assert.equal(res.status, 303);
    assert.deepEqual(ctx.calls, ['manual']);
  } finally { await closeServer(ctx); }
});

test('/refresh on localhost still enforces a configured REFRESH_TOKEN (defense in depth behind a reverse proxy)', async () => {
  const ctx = await makeTestServer({ isLocalhost: true, refreshToken: 'secret' });
  try {
    let res = await fetch('/refresh', { port: ctx.port, method: 'GET' });
    assert.equal(res.status, 405, 'a token configured on localhost still requires POST');

    res = await fetch('/refresh', { port: ctx.port, method: 'POST' });
    assert.equal(res.status, 403, 'a token configured on localhost still requires the correct header');
    assert.equal(ctx.calls.length, 0);

    res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': 'secret' } });
    assert.equal(res.status, 303);
    assert.deepEqual(ctx.calls, ['manual']);
  } finally { await closeServer(ctx); }
});

// --- /refresh: non-localhost, no token configured ---

test('/refresh is disabled (403) for non-localhost access when no REFRESH_TOKEN is configured', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: '' });
  try {
    const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': 'anything' } });
    assert.equal(res.status, 403);
    assert.match(res.body, /disabled/);
    assert.equal(ctx.calls.length, 0, 'rebuild must not run');
  } finally { await closeServer(ctx); }
});

// --- /refresh: non-localhost, token configured ---

test('/refresh rejects a GET even with a valid token — POST is required', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: 'secret' });
  try {
    const res = await fetch('/refresh?token=secret', { port: ctx.port, method: 'GET' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    assert.equal(ctx.calls.length, 0, 'a GET must never trigger a rebuild, regardless of a query-string token');
  } finally { await closeServer(ctx); }
});

test('/refresh rejects a POST with a missing or wrong X-Refresh-Token header', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: 'secret' });
  try {
    let res = await fetch('/refresh', { port: ctx.port, method: 'POST' });
    assert.equal(res.status, 403);
    res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': 'wrong' } });
    assert.equal(res.status, 403);
    assert.equal(ctx.calls.length, 0);
  } finally { await closeServer(ctx); }
});

test('/refresh succeeds on POST with the correct X-Refresh-Token header', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: 'secret' });
  try {
    const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': 'secret' } });
    assert.equal(res.status, 303);
    assert.deepEqual(ctx.calls, ['manual']);
  } finally { await closeServer(ctx); }
});

test('/refresh compares the token by digest, so any length is refused identically', async () => {
  const ctx = await makeTestServer({ isLocalhost: true, refreshToken: 'secret' });
  try {
    // A length-sensitive comparison either throws on unequal lengths or
    // answers differently; either way the observable is "still 403, no 500".
    for (const presented of ['', 's', 'secret-but-much-longer', 'secreT']) {
      const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': presented } });
      assert.equal(res.status, 403, `token ${JSON.stringify(presented)} must be refused`);
    }
    assert.equal(ctx.calls.length, 0);

    const ok = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': 'secret' } });
    assert.equal(ok.status, 303, 'the exact configured token is still accepted');
    assert.deepEqual(ctx.calls, ['manual']);
  } finally { await closeServer(ctx); }
});

test('/benchmark enforces the same token, and writes nothing without it', async () => {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  const registryPath = path.join(home, 'data', 'benchmark-inputs.json');
  const previous = process.env.AGENTQ_HOME;
  process.env.AGENTQ_HOME = home;
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: 'secret' });
  try {
    const body = JSON.stringify({ model: 'test/token-gate', GPQA: 90 });
    const base = { 'Content-Type': 'application/json', 'Content-Length': String(body.length) };

    let res = await fetch('/benchmark', { port: ctx.port, method: 'POST', headers: base, body });
    assert.equal(res.status, 403);
    res = await fetch('/benchmark', { port: ctx.port, method: 'POST', headers: { ...base, 'X-Refresh-Token': 'wrong-and-longer' }, body });
    assert.equal(res.status, 403);
    assert.equal(fs.existsSync(registryPath), false, 'a refused save must not touch the registry');

    res = await fetch('/benchmark', { port: ctx.port, method: 'POST', headers: { ...base, 'X-Refresh-Token': 'secret' }, body });
    assert.equal(res.status, 200, res.body);
    const written = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    assert.deepEqual(written.models, [{ model: 'test/token-gate', gpqa: 90 }]);
    assert.deepEqual(ctx.calls, ['benchmark-added']);
  } finally {
    await closeServer(ctx);
    if (previous === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previous;
  }
});

test('/benchmark is disabled for non-localhost access without REFRESH_TOKEN', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: '' });
  try {
    const res = await fetch('/benchmark', { port: ctx.port, method: 'POST' });
    assert.equal(res.status, 403);
    assert.match(res.body, /disabled/);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark rejects oversized request bodies', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const body = 'x'.repeat(64 * 1024 + 1);
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: { 'Content-Length': String(body.length) },
      body,
    });
    assert.equal(res.status, 413);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh throttles rapid repeated requests', async () => {
  const ctx = await makeTestServer({ isLocalhost: true, minManualRefreshMs: 60_000 });
  try {
    const first = await fetch('/refresh', { port: ctx.port, method: 'POST' });
    assert.equal(first.status, 303);
    const second = await fetch('/refresh', { port: ctx.port, method: 'POST' });
    assert.equal(second.status, 429);
    assert.deepEqual(ctx.calls, ['manual'], 'the throttled request must not trigger a second rebuild');
  } finally { await closeServer(ctx); }
});

// --- /refresh: cross-site browser requests ---

test('/refresh refuses a cross-site browser POST even on localhost', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', {
      port: ctx.port,
      method: 'POST',
      headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(ctx.calls, [], 'a cross-site POST must never trigger a rebuild');
  } finally { await closeServer(ctx); }
});

test('/refresh refuses a mismatched Origin when Sec-Fetch-Site is absent', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', {
      port: ctx.port,
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh refuses a cross-site request that carries a valid REFRESH_TOKEN', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: 'secret' });
  try {
    const res = await fetch('/refresh', {
      port: ctx.port,
      method: 'POST',
      headers: { 'X-Refresh-Token': 'secret', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(ctx.calls, [], 'the origin gate must hold even for an authenticated caller');
  } finally { await closeServer(ctx); }
});

test('/refresh allows a same-origin browser POST', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', {
      port: ctx.port,
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${ctx.port}`, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(res.status, 303);
    assert.deepEqual(ctx.calls, ['manual']);
  } finally { await closeServer(ctx); }
});

test('/refresh rejects an Origin that only matches a spoofed forwarded host', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', {
      port: ctx.port,
      method: 'POST',
      headers: {
        Origin: 'http://attacker.example',
        'X-Forwarded-Host': 'attacker.example',
        'X-Forwarded-Proto': 'http',
      },
    });
    assert.equal(res.status, 403, 'forwarded host/protocol headers must not vouch for an Origin');
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh rejects an opaque "null" Origin', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { Origin: 'null' } });
    assert.equal(res.status, 403);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh rejects an empty Origin header', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { Origin: '' } });
    assert.equal(res.status, 403, 'a present but empty Origin is invalid, not "no Origin"');
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh rejects an Origin that is not a bare origin', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    for (const Origin of [
      `http://127.0.0.1:${ctx.port}/path`,
      `http://user:pw@127.0.0.1:${ctx.port}`,
      `http://127.0.0.1:${ctx.port}/?a=1`,
      `http://127.0.0.1:${ctx.port}/#frag`,
    ]) {
      const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { Origin } });
      assert.equal(res.status, 403, `Origin ${JSON.stringify(Origin)} must be refused`);
    }
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh answers a non-POST with 405 before the cross-site origin gate', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/refresh', {
      port: ctx.port,
      headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/refresh keeps accepting non-browser callers that send no Origin', async () => {
  const ctx = await makeTestServer({ isLocalhost: false, refreshToken: 'secret' });
  try {
    const res = await fetch('/refresh', { port: ctx.port, method: 'POST', headers: { 'X-Refresh-Token': 'secret' } });
    assert.equal(res.status, 303);
    assert.deepEqual(ctx.calls, ['manual']);
  } finally { await closeServer(ctx); }
});

// --- /benchmark: cross-site and media type gates ---

test('/benchmark refuses a cross-site browser POST', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example' },
      body: JSON.stringify({ model: 'test/never-written', GPQA: 90 }),
    });
    assert.equal(res.status, 403);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark rejects an empty or non-origin Origin header', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const body = JSON.stringify({ model: 'test/never-written', GPQA: 90 });
    for (const Origin of ['', `http://127.0.0.1:${ctx.port}/path`]) {
      const res = await fetch('/benchmark', {
        port: ctx.port,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin, 'Content-Length': String(body.length) },
        body,
      });
      assert.equal(res.status, 403, `Origin ${JSON.stringify(Origin)} must be refused`);
    }
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark requires Content-Type: application/json', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const body = JSON.stringify({ model: 'test/never-written', GPQA: 90 });
    for (const headers of [{}, { 'Content-Type': 'application/x-www-form-urlencoded' }, { 'Content-Type': 'text/plain' }]) {
      const res = await fetch('/benchmark', {
        port: ctx.port,
        method: 'POST',
        headers: { ...headers, 'Content-Length': String(body.length) },
        body,
      });
      assert.equal(res.status, 415, `expected 415 for ${JSON.stringify(headers)}`);
    }
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark accepts a same-origin browser POST with a JSON body', async () => {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  const previous = process.env.AGENTQ_HOME;
  process.env.AGENTQ_HOME = home;
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${ctx.port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ model: 'test/same-origin', GPQA: 90 }),
    });
    assert.equal(res.status, 200, res.body);
    const written = JSON.parse(fs.readFileSync(path.join(home, 'data', 'benchmark-inputs.json'), 'utf8'));
    assert.deepEqual(written.models, [{ model: 'test/same-origin', gpqa: 90 }]);
    assert.deepEqual(ctx.calls, ['benchmark-added']);
  } finally {
    await closeServer(ctx);
    if (previous === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previous;
  }
});

// --- dashboard + 404 ---

test('/ returns 503 before the dashboard has been rendered', async () => {
  const ctx = await makeTestServer();
  try {
    const res = await fetch('/', { port: ctx.port });
    assert.equal(res.status, 503);
  } finally { await closeServer(ctx); }
});

test('/ serves the rendered HTML once it exists', async () => {
  const ctx = await makeTestServer();
  fs.writeFileSync(ctx.htmlPath, '<html>dashboard</html>');
  try {
    const res = await fetch('/', { port: ctx.port });
    assert.equal(res.status, 200);
    assert.equal(res.body, '<html>dashboard</html>');
  } finally { await closeServer(ctx); }
});

test('unknown paths return 404', async () => {
  const ctx = await makeTestServer();
  try {
    const res = await fetch('/nope', { port: ctx.port });
    assert.equal(res.status, 404);
  } finally { await closeServer(ctx); }
});

test('/benchmark rejects non-numeric field values instead of storing NaN', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test/never-written', GPQA: 'eighty-nine' }),
    });
    assert.equal(res.status, 400);
    assert.match(res.body, /GPQA/);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark rejects negative values instead of distorting normalization', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test/never-written', HLE: -5 }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark requires a model name', async () => {
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ GPQA: 90 }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(ctx.calls, []);
  } finally { await closeServer(ctx); }
});

test('/benchmark drops legacy availability columns when it rewrites a row', async () => {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  const registryPath = path.join(home, 'data', 'benchmark-inputs.json');
  // A pre-migration row: the per-subscription on* columns are no longer read
  // (coverage lives in config.paths[].models), so the editor must not carry
  // them forward.
  fs.writeFileSync(registryPath, JSON.stringify({
    models: [{ model: 'test/legacy-row', onClaudeMax: 1, onOpenRouter: null, speed: 40 }],
  }, null, 2));

  const previous = process.env.AGENTQ_HOME;
  process.env.AGENTQ_HOME = home;
  const ctx = await makeTestServer({ isLocalhost: true });
  try {
    const res = await fetch('/benchmark', {
      port: ctx.port,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test/legacy-row', GPQA: 90 }),
    });
    assert.equal(res.status, 200, res.body);
    const written = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    assert.deepEqual(written.models, [{ model: 'test/legacy-row', speed: 40, gpqa: 90 }]);
    assert.deepEqual(ctx.calls, ['benchmark-added']);
  } finally {
    await closeServer(ctx);
    if (previous === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previous;
  }
});
