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
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const { main, createServer } = require('../src/interfaces/http/server.js');
const { openDb, createTask, getTask } = require('../src/queue/db.js');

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
