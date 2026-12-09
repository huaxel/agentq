#!/usr/bin/env node
'use strict';

/**
 * Orchestrator lifecycle characterization — what `main` does before it binds,
 * while it is up, and when it shuts down.
 *
 * The handler tests (orchestrator-http.test.js) cover routing; these cover the
 * process lifecycle the handlers sit in: refusing a non-loopback bind without
 * AUTH_TOKEN before the DB is opened, the periodic recovery tick, and a
 * shutdown that clears the timer and releases the socket and the DB.
 *
 * Everything is driven through main()'s `control` seam. The interval, the stop
 * signals and process exit are fakes, so no real signal is sent and nothing
 * sleeps or polls. The periodic and shutdown cases use a real listener, but
 * only on a loopback ephemeral port. The refusal case opens no socket at all:
 * it injects a recording server, so a regression that constructs a server or
 * reaches listen is visible directly instead of being inferred from a port.
 *
 * The last section claims over that same real listener: it pins which routing
 * inputs `main`'s resolver is built from (the candidate's stored tier, and the
 * track records read against the recommendation's own runnables), because a
 * handler test that calls createServer directly cannot see the resolver `main`
 * installs.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const { main, createServer } = require('../src/interfaces/http/server.js');
const { openDb, createTask, getTask, addReview } = require('../src/queue/db.js');
const { writeRoutingFixture, CHEAP_MODEL, STRONG_MODEL, UNSCORED_MODEL, FRESH } = require('./helpers/routing-fixture.js');

// --- Fixtures ---

/**
 * A throwaway state root with a home that holds no operator config, so nothing
 * here reads or writes the active operator's agentq home.
 *
 * `config/runnables.json` is the one file startup insists on — an empty list
 * keeps the catalog build honest without importing any personal setup.
 */
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-server-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'runnables.json'),
    JSON.stringify({ schemaVersion: 1, runnables: [] }));
  const previousHome = process.env.AGENTQ_HOME;
  process.env.AGENTQ_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    dbPath: path.join(root, 'data', 'orchestrator.sqlite'),
    quotaPath: path.join(root, 'data', 'quota.json'),
  };
}

/**
 * main()'s control seam, faked. Intervals are recorded instead of scheduled
 * (so a tick is a function call, not a wait), signals are captured instead of
 * installed (so the test process keeps its own handlers), and exit is recorded
 * instead of terminating the runner. `cleared` only counts clears of a timer
 * that was actually scheduled, so "cleared once" means the shutdown cleared it
 * and the `close` handler's redundant clear did not.
 */
function harness({ env = {} } = {}) {
  const intervals = new Map();
  const cleared = [];
  const opened = [];
  const created = [];
  const signals = new Map();
  const exits = [];
  const exitCodes = [];
  let nextTimerId = 1;

  const control = {
    env,
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => { if (intervals.delete(id)) cleared.push(id); },
    openDb: (dbPath) => {
      const db = openDb(dbPath);
      opened.push(db);
      return db;
    },
    createServer: (db, resolveAutoModel) => {
      const server = createServer(db, resolveAutoModel);
      created.push(server);
      return server;
    },
    onSignal: (signal, handler) => { signals.set(signal, handler); },
    setExitCode: (code) => exitCodes.push(code),
    exit: (code) => exits.push(code),
  };

  const timers = {
    intervals,
    cleared,
    tick: (id) => intervals.get(id).fn(),
  };
  return { control, timers, opened, created, signals, exits, exitCodes };
}

/** Release whatever the run left behind, so a failed assertion leaks nothing. */
async function release({ opened, created, timers }) {
  timers.intervals.clear();
  await Promise.all(created.map((server) => (server.listening
    ? new Promise((resolve) => server.close(resolve))
    : null)));
  for (const db of opened) {
    try { db.close(); } catch { /* shutdown already closed it */ }
  }
}

/**
 * A server-shaped recorder. `listen` records the requested address and calls
 * back without binding, so a case can observe the listen step without opening
 * a socket.
 */
function fakeServer(listens) {
  return {
    listening: false,
    listen(port, host, callback) {
      listens.push({ port, host });
      callback();
    },
    on() {},
    close(callback) { if (callback) callback(); },
    closeAllConnections() {},
  };
}

function listening(server) {
  return server.listening ? Promise.resolve(server) : once(server, 'listening').then(() => server);
}

/** A closed node:sqlite handle rejects any further use. */
function assertClosed(db) {
  assert.throws(() => db.prepare('SELECT 1'), { code: 'ERR_INVALID_STATE' }, 'expected a closed DB handle');
}

// --- Startup refusal ---

test('a non-loopback bind without AUTH_TOKEN refuses before opening the DB or binding', async (t) => {
  const fixture = tempRoot(t);
  const h = harness({ env: {} });
  const constructions = [];
  const listens = [];
  // Construction is recorded at the call, not at listen, so a regression that
  // builds a server and then fails before binding still shows up here.
  h.control.createServer = (...args) => {
    constructions.push(args);
    return fakeServer(listens);
  };
  const errors = [];
  t.mock.method(console, 'error', (message) => errors.push(String(message)));
  t.mock.method(console, 'log', () => {});

  try {
    main(['--host', '0.0.0.0', '--port', '8080', '--db', fixture.dbPath], h.control);

    assert.deepEqual(errors, ['Refusing to bind orchestrator beyond localhost without AUTH_TOKEN']);
    assert.deepEqual(h.exitCodes, [1], 'refusal asks for a failing exit code');
    assert.deepEqual(h.exits, [], 'refusal returns instead of exiting');
    assert.equal(h.opened.length, 0, 'the DB must not be opened before the auth check');
    assert.equal(constructions.length, 0, 'no server is constructed before the auth check');
    assert.deepEqual(listens, [], 'nothing listens before the auth check');
    assert.equal(h.timers.intervals.size, 0, 'the recovery timer must not start');
    assert.deepEqual([...h.signals.keys()], [], 'no stop signal handlers are installed');
    assert.equal(fs.existsSync(path.dirname(fixture.dbPath)), false, 'refusal creates no data directory');
  } finally {
    await release(h);
  }
});

test('a non-loopback bind with AUTH_TOKEN is allowed and listens on the configured host', async (t) => {
  const fixture = tempRoot(t);
  const h = harness({ env: { AUTH_TOKEN: 'test-token' } });
  const listens = [];
  // The fake server never binds, so the public address below is never used.
  h.control.createServer = () => fakeServer(listens);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  try {
    main(['--host', '0.0.0.0', '--port', '8099', '--db', fixture.dbPath, '--quota', fixture.quotaPath], h.control);

    assert.deepEqual(h.exitCodes, [], 'the auth-conditional guard stays conditional');
    assert.equal(h.opened.length, 1, 'the accepted configuration opens the DB');
    assert.deepEqual(listens, [{ port: 8099, host: '0.0.0.0' }]);
    assert.equal(h.timers.intervals.size, 1, 'the recovery timer starts once listening is set up');
  } finally {
    await release(h);
  }
});

// --- Periodic recovery ---

test('the recovery timer re-pends expired running tasks and stays scheduled', async (t) => {
  const fixture = tempRoot(t);
  const h = harness({ env: {} });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  try {
    main(['--port', '0', '--db', fixture.dbPath, '--quota', fixture.quotaPath,
      '--cleanup-interval-minutes', '2'], h.control);
    assert.deepEqual(h.exitCodes, [], 'startup must not fail before the listen step');
    const [server] = h.created;
    const [db] = h.opened;
    await listening(server);

    assert.deepEqual([...h.timers.intervals.values()].map((timer) => timer.ms), [120_000],
      'the tick interval follows --cleanup-interval-minutes');

    const task = createTask(db, { kind: 'prompt', prompt: 'stale task' });
    db.prepare(`UPDATE tasks SET status = 'running', claimed_by = 'worker-1',
      lease_expires_at = '2020-01-01T00:00:00.000Z',
      started_at = '2020-01-01T00:00:00.000Z'
      WHERE id = ?`).run(task.id);
    assert.equal(getTask(db, task.id).status, 'running');

    const [timerId] = h.timers.intervals.keys();
    h.timers.tick(timerId);

    const recovered = getTask(db, task.id);
    assert.equal(recovered.status, 'pending', 'an expired running task is re-pended, not left stuck');
    assert.equal(recovered.claimed_by, null);
    assert.deepEqual(h.timers.cleared, [], 'a tick does not cancel the periodic timer');
    assert.equal(h.timers.intervals.size, 1);
  } finally {
    await release(h);
  }
});

// --- Shutdown ---

test('shutdown clears the recovery timer, closes the listener and the DB, and exits once', async (t) => {
  const fixture = tempRoot(t);
  const h = harness({ env: {} });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  try {
    main(['--port', '0', '--db', fixture.dbPath, '--quota', fixture.quotaPath], h.control);
    assert.deepEqual(h.exitCodes, [], 'startup must not fail before the listen step');
    const [server] = h.created;
    const [db] = h.opened;
    await listening(server);

    assert.deepEqual([...h.signals.keys()], ['SIGINT', 'SIGTERM'], 'both stop signals are handled');
    assert.deepEqual([...h.timers.intervals.values()].map((timer) => timer.ms), [300_000],
      'the default tick interval is five minutes');
    const [timerId] = h.timers.intervals.keys();

    const closed = once(server, 'close');
    h.signals.get('SIGTERM')();
    await closed;

    assert.deepEqual(h.timers.cleared, [timerId], 'the periodic timer is cleared exactly once');
    assert.equal(h.timers.intervals.size, 0);
    assert.equal(server.listening, false, 'the listener is closed');
    assertClosed(db);
    assert.deepEqual(h.exits, [0], 'shutdown exits 0 after the cleanup');

    // A second signal during shutdown must not close, clear or exit again.
    h.signals.get('SIGINT')();
    assert.deepEqual(h.exits, [0]);
    assert.deepEqual(h.timers.cleared, [timerId]);
  } finally {
    await release(h);
  }
});

// --- Routing inputs on a real claim ---
//
// These go through main()'s seam instead of createServer directly, because the
// resolver is built inside main: the tier comes from the candidate row and the
// track records come from the queue the server owns. A handler test cannot
// observe either input.

/**
 * The model key the unlock fixture declares for its unscored runnable. It is
 * deliberately NOT what the id derives (`gpt-5-6-sol`), so a record resolved
 * against any other runnables file is filed under the derived key and unlocks
 * nothing.
 */
const REVIEWED_KEY = 'codex-sol-reviewed';

/**
 * A routing fixture home for main() to boot against. AGENTQ_HOME is the temp
 * dir, so the server resolves the fixture's runnables, ROI scores, setup and
 * quota instead of the operator's. Config layering is the real one: a null
 * `--config` means the method defaults merged with `<home>/config/roi.config.json`,
 * and routing reads that same effective config.
 */
function routingHome(t, options = {}) {
  const fixture = writeRoutingFixture(options);
  const previousHome = process.env.AGENTQ_HOME;
  process.env.AGENTQ_HOME = fixture.root;
  t.after(() => {
    if (previousHome === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previousHome;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });
  return { ...fixture, dbPath: path.join(fixture.root, 'data', 'orchestrator.sqlite') };
}

/**
 * Boot through the seam and claim over the wire. Only the timer, the signals
 * and exit are faked: the DB, the listener, the handler, `claimNextTask` and
 * the resolver are the production ones, on a loopback ephemeral port.
 */
async function boot(t, fixture) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const h = harness({ env: {} });
  main(['--port', '0', '--db', fixture.dbPath, '--quota', fixture.quotaPath], h.control);
  assert.deepEqual(h.exitCodes, [], 'startup must not fail before the listen step');
  const [server] = h.created;
  await listening(server);
  return { h, db: h.opened[0], port: server.address().port };
}

/**
 * POST /api/tasks/next on the loopback listener: claiming mutates the queue,
 * so the endpoint is POST-only and the request is bodyless. `agent: false`
 * keeps the socket out of the global keep-alive pool, so teardown never waits
 * on it.
 */
function claim(port) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/tasks/next', method: 'POST', agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, task: body ? JSON.parse(body) : null }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function autoTask(db, { tier, priority, prompt }) {
  return createTask(db, {
    kind: 'prompt',
    prompt,
    model: 'auto',
    priority,
    routing_policy: tier ? { tier } : null,
  });
}

test('an auto claim routes each candidate at its own stored tier inside one cache epoch', async (t) => {
  const fixture = routingHome(t);
  // One frozen clock for the whole case: every claim below observes the same
  // Date.now(), so they all share a single resolver cache epoch. A decision
  // cached per epoch rather than per tier answers the second claim with the
  // first claim's model, which is the regression this pins.
  t.mock.timers.enable({ apis: ['Date'], now: fixture.now });
  let h = null;
  try {
    const booted = await boot(t, fixture);
    h = booted.h;
    const { db, port } = booted;

    autoTask(db, { tier: 'small', priority: 3, prompt: 'small work' });
    autoTask(db, { tier: 'big', priority: 2, prompt: 'big work' });
    autoTask(db, { tier: 'small', priority: 1, prompt: 'small work again' });

    const first = await claim(port);
    assert.equal(first.status, 200);
    assert.deepEqual(JSON.parse(first.task.routing_policy), { tier: 'small' });
    assert.equal(first.task.model, CHEAP_MODEL, 'the small-tier candidate routes at small');
    assert.equal(first.task.provider, 'mistral');

    const second = await claim(port);
    assert.equal(second.status, 200);
    assert.deepEqual(JSON.parse(second.task.routing_policy), { tier: 'big' });
    assert.equal(second.task.model, STRONG_MODEL,
      'the big-tier candidate routes at big instead of reusing the cached small decision');
    assert.equal(second.task.provider, 'codex');

    const third = await claim(port);
    assert.equal(third.task.model, CHEAP_MODEL, 'the small decision is still its own after a big claim');
    assert.equal(third.task.provider, 'mistral');

    assert.equal(Date.now(), fixture.now, 'all three claims shared one cache epoch');

    const fourth = await claim(port);
    assert.equal(fourth.status, 204, 'nothing is left to claim');
    assert.equal(fourth.task, null);
  } finally {
    if (h) await release(h);
  }
});

test('an auto claim routes to a model its reviews unlocked, read from the recommendation\'s runnables', async (t) => {
  // No ROI rows at all: every runnable is unscored, so nothing is eligible
  // until a track record qualifies. The runnable declares a model key its id
  // does not derive, so records read against a different runnables file could
  // not match it: the claim only succeeds when the records are resolved with
  // the same runnables the recommendation ranks.
  const fixture = routingHome(t, { roi: { generatedAt: FRESH, models: [] } });
  fs.writeFileSync(fixture.runnablesPath, JSON.stringify({
    schemaVersion: 1,
    runnables: [{ id: UNSCORED_MODEL, path: 'codex', modelKey: REVIEWED_KEY, harness: 'pi' }],
  }));
  let h = null;
  try {
    const booted = await boot(t, fixture);
    h = booted.h;
    const { db, port } = booted;

    // Ten accepted verdicts: n >= minReviews (5) and the Wilson lower bound
    // (0.722) >= minLowerBound (0.7), so the record qualifies.
    for (let i = 0; i < 10; i += 1) {
      addReview(db, { model: UNSCORED_MODEL, tier: 'medium', verdict: 'accepted' });
    }
    autoTask(db, { priority: 1, prompt: 'unlocked work' });

    const claimed = await claim(port);
    assert.equal(claimed.status, 200, 'its reviews make an unscored model claimable');
    assert.equal(claimed.task.model, UNSCORED_MODEL);
    assert.equal(claimed.task.provider, 'codex');
  } finally {
    if (h) await release(h);
  }
});

test('an unscored model with no reviews stays unclaimable over HTTP', async (t) => {
  const fixture = routingHome(t, { roi: { generatedAt: FRESH, models: [] } });
  let h = null;
  try {
    const booted = await boot(t, fixture);
    h = booted.h;
    const { db, port } = booted;

    const task = autoTask(db, { priority: 1, prompt: 'unscored work' });

    const claimed = await claim(port);
    assert.equal(claimed.status, 204, 'no eligible model means no claim, not a silent fallback');
    assert.equal(claimed.task, null);
    assert.equal(getTask(db, task.id).status, 'pending', 'the refused candidate is left untouched');
  } finally {
    if (h) await release(h);
  }
});

test('an explicit model claim is kept as queued, whatever tier the task carries', async (t) => {
  const fixture = routingHome(t);
  let h = null;
  try {
    const booted = await boot(t, fixture);
    h = booted.h;
    const { db, port } = booted;

    // The stored tier is the one whose auto decision is the OTHER model, so a
    // resolver that routed by tier alone would replace the named model.
    const explicit = createTask(db, {
      kind: 'prompt',
      prompt: 'explicit work',
      model: STRONG_MODEL,
      priority: 5,
      routing_policy: { tier: 'small' },
    });
    autoTask(db, { tier: 'small', priority: 1, prompt: 'auto work' });

    const claimed = await claim(port);
    assert.equal(claimed.task.id, explicit.id);
    assert.equal(claimed.task.model, STRONG_MODEL, 'routing never replaces a model the task names');

    const auto = await claim(port);
    assert.equal(auto.task.model, CHEAP_MODEL, 'the explicit claim leaves tier routing intact');
    assert.equal(auto.task.provider, 'mistral');
  } finally {
    if (h) await release(h);
  }
});
