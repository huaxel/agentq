'use strict';
/**
 * Behavioural tests for the dashboard's live-update client. The page has no
 * build step and no imports, so these evaluate the real <script> out of
 * dashboard-html.js inside a vm context with a fake DOM, fetch, storage and
 * clock: the same script the browser runs, with the network replaced by
 * scripted responses. Nothing here opens a socket or needs a credential.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const DASHBOARD_HTML = require('../src/interfaces/http/dashboard-html.js');

const SCRIPT = DASHBOARD_HTML.match(/<script>([\s\S]*)<\/script>/)[1];

const ABORT_ERROR = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

/** Resolve everything the client has queued: microtasks and one macrotask. */
async function settle() {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
    body: null,
  };
}

/** The five reads the dashboard makes on load, with empty payloads. */
function defaultDataResponse(url) {
  if (url.startsWith('/api/tasks?limit=')) return jsonResponse([]);
  if (url === '/api/workers') return jsonResponse([]);
  if (url.startsWith('/api/usage')) return jsonResponse({ total_cost: 0, total_input: 0, total_output: 0 });
  if (url.startsWith('/api/rate-limits')) return jsonResponse([]);
  if (url.startsWith('/api/utilization')) return jsonResponse([]);
  return null;
}

/**
 * An event-stream body the test feeds by hand, so a frame can be delivered in
 * pieces: push() resolves the pending read with one chunk, end() answers EOF,
 * and an abort rejects whatever read is waiting (as a real stream does).
 */
function manualStream() {
  const state = { aborted: false, rejected: false, queue: [], waiting: null };
  const reader = {
    read() {
      if (state.aborted) return Promise.reject(ABORT_ERROR());
      if (state.queue.length) return Promise.resolve(state.queue.shift());
      return new Promise((resolve, reject) => { state.waiting = { resolve, reject }; });
    },
    cancel: () => Promise.resolve(),
  };
  const deliver = (item) => {
    if (!state.waiting) { state.queue.push(item); return; }
    const { resolve } = state.waiting;
    state.waiting = null;
    resolve(item);
  };
  return {
    response: { ok: true, status: 200, body: { getReader: () => reader }, json: async () => ({}), text: async () => '' },
    state,
    push(text) { deliver({ value: new TextEncoder().encode(text), done: false }); },
    end() { deliver({ value: undefined, done: true }); },
    abort() {
      state.aborted = true;
      if (!state.waiting) return;
      const { reject } = state.waiting;
      state.waiting = null;
      state.rejected = true;
      reject(ABORT_ERROR());
    },
  };
}

function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const add = (fn, ms, repeat) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + ms, repeat });
    return id;
  };
  return {
    setTimeout: (fn, ms) => add(fn, ms, 0),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: (id) => { timers.delete(id); },
    clearInterval: (id) => { timers.delete(id); },
    size: () => timers.size,
    // Run every timer that comes due inside the window, one at a time, letting
    // the client react in between.
    async advance(ms) {
      const target = now + ms;
      await settle();
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.repeat) timer.at = now + timer.repeat;
        else timers.delete(id);
        timer.fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

/**
 * The dashboard script in a vm context. `events` returns a stream handle per
 * /api/events request (manualStream() or a jsonResponse() for the error
 * cases); `data` may override a JSON read by returning a response, and falls
 * back to empty payloads when it returns null.
 */
function createHarness(options = {}) {
  const clock = createClock();
  const requests = [];
  const prompts = [];
  const storageCalls = [];
  const elements = new Map();
  const listeners = new Map();
  const streams = [];
  const store = options.store || new Map();

  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, { id, style: {}, textContent: '', innerHTML: '', className: '', dataset: {} });
    }
    return elements.get(id);
  };

  const localStorage = options.denyStorage
    ? {
      getItem(key) { storageCalls.push(['getItem', key]); throw new Error('storage denied'); },
      setItem(key, value) { storageCalls.push(['setItem', key, value]); throw new Error('storage denied'); },
      removeItem(key) { storageCalls.push(['removeItem', key]); throw new Error('storage denied'); },
    }
    : {
      getItem(key) { storageCalls.push(['getItem', key]); return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { storageCalls.push(['setItem', key, value]); store.set(key, value); },
      removeItem(key) { storageCalls.push(['removeItem', key]); store.delete(key); },
    };

  let eventRequests = 0;
  const fetchFn = async (url, opts = {}) => {
    requests.push({ url, opts });
    if (url === '/api/events') {
      eventRequests++;
      const handle = options.events ? options.events(opts, eventRequests) : manualStream();
      const response = handle.response || handle;
      if (handle.state) {
        streams.push(handle);
        if (opts.signal) {
          if (opts.signal.aborted) handle.abort();
          else opts.signal.addEventListener('abort', () => handle.abort());
        }
      }
      return response;
    }
    const custom = options.data ? options.data(url, opts) : null;
    return custom || defaultDataResponse(url) || jsonResponse({ error: 'not found' }, 404);
  };

  const promptAnswer = options.promptAnswer;
  const context = vm.createContext({
    window: {
      addEventListener: (name, fn) => { listeners.set(name, [...(listeners.get(name) || []), fn]); },
      location: { origin: 'http://127.0.0.1:8090' },
    },
    document: {
      getElementById: element,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, click() {}, setAttribute() {} }),
    },
    localStorage,
    fetch: fetchFn,
    prompt: (message) => {
      prompts.push(message);
      return typeof promptAnswer === 'function' ? promptAnswer() : promptAnswer;
    },
    alert: () => {},
    confirm: () => true,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    AbortController,
    TextDecoder,
    TextEncoder,
    URL,
    Date,
    console,
  });

  return {
    clock,
    requests,
    prompts,
    storageCalls,
    streams,
    store,
    run() { vm.runInContext(SCRIPT, context); },
    fire(name, event = {}) {
      for (const fn of listeners.get(name) || []) fn(event);
    },
    status: () => element('sseStatus').textContent,
    element: (id) => element(id),
    dataRequests: () => requests.filter((request) => request.url !== '/api/events').length,
    eventRequests: () => requests.filter((request) => request.url === '/api/events'),
  };
}

/** The Authorization header a request carried, if any. */
const bearerOf = (opts = {}) => (opts.headers || {}).Authorization;

test('the dashboard ships no EventSource and no token URL', () => {
  assert.ok(!DASHBOARD_HTML.includes('new EventSource'));
  assert.ok(!DASHBOARD_HTML.includes('/api/events?token='));
  assert.ok(DASHBOARD_HTML.includes("fetch('/api/events'"));
  assert.ok(DASHBOARD_HTML.includes("redirect: 'error'"));
  // The legacy key is removed, never read back.
  assert.ok(DASHBOARD_HTML.includes("removeItem('orchestratorToken')"));
  assert.ok(!/getItem\('orchestratorToken'\)/.test(DASHBOARD_HTML));
});

test('the token travels in the Authorization header and never in a URL', async () => {
  const harness = createHarness({
    promptAnswer: 'sekret-token',
    // Like the server: a read is refused until the bearer token arrives.
    data: (url, opts) => (bearerOf(opts) ? null : jsonResponse({ error: 'Unauthorized' }, 401)),
  });
  harness.run();
  await settle();

  assert.equal(harness.prompts.length, 1, 'five parallel 401s must ask once');
  for (const request of harness.requests) {
    assert.ok(!request.url.includes('sekret-token'), `token leaked into ${request.url}`);
  }
  const authorized = harness.requests.filter((request) => bearerOf(request.opts) === 'Bearer sekret-token');
  assert.equal(authorized.length, 5, 'each refused read is retried with the header');
  const stream = harness.eventRequests();
  assert.equal(stream.length, 1);
  assert.equal(stream[0].url, '/api/events');
  assert.equal(stream[0].opts.redirect, 'error');
  // This one opened before any token was known; nothing about it carries one.
  assert.equal(bearerOf(stream[0].opts), undefined);
});

test('a token-free local install sends no Authorization header at all', async () => {
  const harness = createHarness();
  harness.run();
  await settle();

  assert.equal(harness.prompts.length, 0);
  assert.equal(harness.dataRequests(), 5, 'the initial refresh still runs');
  assert.equal(harness.eventRequests().length, 1);
  assert.equal(bearerOf(harness.eventRequests()[0].opts), undefined);
  assert.equal(harness.status(), 'Live');
});

test('the legacy stored token is dropped and never reused', async () => {
  const harness = createHarness({
    store: new Map([['orchestratorToken', 'legacy-secret'], ['orchestratorOperator', 'ada']]),
    promptAnswer: 'fresh-token',
    data: (url, opts) => (bearerOf(opts) ? null : jsonResponse({ error: 'Unauthorized' }, 401)),
  });
  harness.run();
  await settle();

  assert.deepEqual(harness.storageCalls.filter(([op]) => op === 'removeItem'), [['removeItem', 'orchestratorToken']]);
  assert.ok(!harness.storageCalls.some(([op, key]) => op === 'getItem' && key === 'orchestratorToken'), 'the credential is not read back');
  assert.equal(harness.store.has('orchestratorToken'), false, 'the key does not survive the page');
  assert.ok(harness.storageCalls.some(([op, key]) => op === 'getItem' && key === 'orchestratorOperator'), 'the operator name is not a secret');
  assert.equal(harness.prompts.length, 1, 'no stored token means the page still asks');
  assert.ok(harness.requests.every((request) => !String(bearerOf(request.opts)).includes('legacy-secret')));
  assert.ok(harness.requests.some((request) => bearerOf(request.opts) === 'Bearer fresh-token'));
});

test('a denied localStorage does not stop the dashboard', async () => {
  const harness = createHarness({ denyStorage: true });
  harness.run();
  await settle();

  assert.equal(harness.dataRequests(), 5);
  assert.equal(harness.eventRequests().length, 1);
  assert.ok(harness.storageCalls.some(([op, key]) => op === 'removeItem' && key === 'orchestratorToken'));
});

test('a cancelled prompt asks once and never loops', async () => {
  const harness = createHarness({
    promptAnswer: null,
    data: () => jsonResponse({ error: 'Unauthorized' }, 401),
    events: () => jsonResponse({ error: 'Unauthorized' }, 401),
  });
  harness.run();
  await settle();

  assert.equal(harness.prompts.length, 1);
  assert.equal(harness.dataRequests(), 5, 'a cancelled prompt is not retried against the same 401');
  await harness.clock.advance(60000);
  assert.equal(harness.prompts.length, 1, 'the poll fallback must not re-prompt');
  assert.ok(harness.dataRequests() > 5, 'the fallback poll keeps the table trying');
});

test('an unauthorized event stream asks once, then waits for a reload', async () => {
  const answered = createHarness({
    promptAnswer: 'sekret-token',
    events: () => jsonResponse({ error: 'Unauthorized' }, 401),
  });
  answered.run();
  await settle();

  assert.equal(answered.prompts.length, 1);
  const attempts = answered.eventRequests();
  assert.equal(attempts.length, 2, 'one refused attempt and one retry with the header');
  assert.equal(bearerOf(attempts[1].opts), 'Bearer sekret-token');
  assert.match(answered.status(), /Authentication required/);
  assert.equal(answered.clock.size(), 1, 'only the poll fallback stays armed');

  const before = answered.eventRequests().length;
  await answered.clock.advance(60000);
  assert.equal(answered.eventRequests().length, before, 'a refused stream is not reconnected in a loop');

  const cancelled = createHarness({
    promptAnswer: null,
    events: () => jsonResponse({ error: 'Unauthorized' }, 401),
  });
  cancelled.run();
  await settle();
  await cancelled.clock.advance(60000);
  assert.equal(cancelled.prompts.length, 1);
  assert.equal(cancelled.eventRequests().length, 1, 'a cancelled prompt is not retried either');
});

test('a token the server still refuses is not prompted for again', async () => {
  const harness = createHarness({
    promptAnswer: 'wrong-token',
    // Refused even with a header: the page typed the wrong secret.
    data: () => jsonResponse({ error: 'Unauthorized' }, 401),
    events: () => jsonResponse({ error: 'Unauthorized' }, 401),
  });
  harness.run();
  await settle();

  assert.equal(harness.prompts.length, 1);
  assert.equal(harness.dataRequests(), 10, 'the refused reads are retried once with the token');
  await harness.clock.advance(60000);
  assert.equal(harness.prompts.length, 1, 'a refused token does not become a prompt loop');
  assert.ok(harness.dataRequests() > 10, 'the fallback poll keeps trying in the background');
});

/**
 * A response held open until the test releases it. The reads start together,
 * so this is how a 401 for a tokenless request is made to arrive *after* a
 * sibling has obtained the token.
 */
function heldResponse() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release: (response) => release(response) };
}

test('a 401 for a tokenless read is retried even when the token arrived first', async () => {
  const held = heldResponse();
  let heldOnce = false;
  const harness = createHarness({
    promptAnswer: 'sekret-token',
    data: (url, opts) => {
      if (bearerOf(opts)) return null;              // authorized: normal payloads
      if (!heldOnce) { heldOnce = true; return held.promise; }
      return jsonResponse({ error: 'Unauthorized' }, 401);
    },
  });
  harness.run();
  await settle();

  const authorized = () => harness.requests.filter((request) => bearerOf(request.opts) === 'Bearer sekret-token');
  assert.equal(harness.prompts.length, 1, 'the immediate refusals share one prompt');
  assert.equal(authorized().length, 4, 'four reads retried while the fifth was still in flight');
  assert.equal(harness.element('taskTable').innerHTML, '', 'nothing renders until every read answers');

  // The request that went out first carries no credential, so its 401 is a
  // request for one — not a refusal of the token this page now holds.
  held.release(jsonResponse({ error: 'Unauthorized' }, 401));
  await settle();
  assert.equal(authorized().length, 5, 'the late 401 is retried with the token in hand');
  assert.equal(harness.prompts.length, 1, 'and without asking again');
  assert.equal(harness.dataRequests(), 10);
  assert.match(harness.element('taskTable').innerHTML, /No tasks/, 'the refresh renders instead of half a page');
});

test('a 401 for a tokenless stream is retried even when the token arrived first', async () => {
  const held = heldResponse();
  const harness = createHarness({
    promptAnswer: 'sekret-token',
    data: (url, opts) => (bearerOf(opts) ? null : jsonResponse({ error: 'Unauthorized' }, 401)),
    events: (opts, attempt) => (attempt === 1 ? held.promise : manualStream()),
  });
  harness.run();
  await settle();
  assert.equal(harness.prompts.length, 1, 'the reads obtained the token');
  assert.match(harness.status(), /Connecting/, 'the stream is still waiting on its own answer');

  held.release(jsonResponse({ error: 'Unauthorized' }, 401));
  await settle();
  const attempts = harness.eventRequests();
  assert.equal(attempts.length, 2, 'it reconnects with the token instead of stopping');
  assert.equal(bearerOf(attempts[1].opts), 'Bearer sekret-token');
  assert.equal(harness.status(), 'Live');
  assert.equal(harness.streams.length, 1, 'one live connection');
});

test('a 401 that lands after pagehide/pageshow is dropped, not applied to the new stream', async () => {
  const held = heldResponse();
  const harness = createHarness({
    promptAnswer: 'sekret-token',
    data: (url, opts) => (bearerOf(opts) ? null : jsonResponse({ error: 'Unauthorized' }, 401)),
    events: (opts, attempt) => (attempt === 1 ? held.promise : manualStream()),
  });
  harness.run();
  await settle();
  assert.equal(harness.prompts.length, 1);

  // Frozen and restored while the first stream request is still in flight: the
  // restored page opens a connection of its own, this time with the token.
  harness.fire('pagehide');
  await settle();
  harness.fire('pageshow', { persisted: true });
  await settle();
  assert.equal(harness.eventRequests().length, 2);
  const restored = harness.streams[harness.streams.length - 1];
  assert.equal(harness.status(), 'Live');

  // The pre-freeze request now answers. It belongs to a connection that no
  // longer exists: the restored stream must stay live and reconnectable.
  held.release(jsonResponse({ error: 'Unauthorized' }, 401));
  await settle();
  assert.equal(harness.eventRequests().length, 2, 'the stale answer opens no new connection');
  assert.equal(harness.status(), 'Live', 'and does not mark the restored stream refused');
  assert.equal(harness.prompts.length, 1, 'nor prompt for a token the page already has');

  restored.end();
  await settle();
  assert.equal(harness.status(), 'Reconnecting...', 'the live connection still backs off and retries');
});

test('the parser reacts only to complete frames of known events', async () => {
  const stream = manualStream();
  const harness = createHarness({ events: () => stream });
  harness.run();
  await settle();
  assert.equal(harness.dataRequests(), 5, 'the initial refresh runs before any frame');

  stream.push('retry: 3000\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 5, 'retry is a hint about reconnecting, not an event');

  stream.push(': keep-alive\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 5, 'a comment is not a frame');

  stream.push('event: task-cre');
  await settle();
  assert.equal(harness.dataRequests(), 5, 'a half-delivered frame is not acted on');

  stream.push('ated\ndata: {"id":"t1"}\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 10, 'the completed frame refreshes once');

  stream.push('event: heartbeat\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 10, 'a frame with no data line is a keep-alive');

  stream.push('event: task-updated\ndata: not-json\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 15, 'the payload is not this page\'s to parse');

  stream.push('event: mystery\ndata: 1\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 15, 'an unknown event name is ignored');

  stream.push('event: task-completed\r');
  await settle();
  assert.equal(harness.dataRequests(), 15, 'a CRLF split across chunks is not a frame yet');

  stream.push('\ndata: {}\r\n\r\n');
  await settle();
  assert.equal(harness.dataRequests(), 20, 'CRLF terminates the frame like LF');

  stream.push('event: task-claimed\ndata: {}');
  await settle();
  assert.equal(harness.dataRequests(), 20, 'an incomplete frame at end of stream is not acted on');
});

test('a payload past the line cap refreshes instead of tearing the stream down', async () => {
  const stream = manualStream();
  const harness = createHarness({ events: () => stream });
  harness.run();
  await settle();
  assert.equal(harness.dataRequests(), 5);

  // A task event carries its whole body and can be well past the cap. The page
  // keeps none of it — it only has to learn that an event arrived.
  stream.push('event: task-updated\ndata: ' + 'x'.repeat(200 * 1024) + '\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 10, 'the large task event still refreshes');
  assert.equal(harness.status(), 'Live', 'and the stream it arrived on is still the same one');
  assert.equal(harness.eventRequests().length, 1);

  // Dropped, not buffered: the next frame on the same connection parses.
  stream.push('event: task-created\ndata: {}\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 15);
  assert.equal(harness.eventRequests().length, 1);
});

test('an unterminated over-long line is capped, and the parser resyncs after it', async () => {
  const stream = manualStream();
  const harness = createHarness({ events: () => stream });
  harness.run();
  await settle();

  stream.push('nonsense: ' + 'y'.repeat(300 * 1024));   // no newline yet
  await settle();
  assert.equal(harness.status(), 'Live', 'a line too long to buffer does not kill the stream');
  assert.equal(harness.dataRequests(), 5, 'and is not a frame by itself');

  stream.push('\n\nevent: task-updated\ndata: {}\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 10, 'the next complete frame still parses');
});

test('many data lines, empty or not, are one flag rather than storage', async () => {
  const stream = manualStream();
  const harness = createHarness({ events: () => stream });
  harness.run();
  await settle();

  // Twenty thousand empty values in one frame: the frame carries data, which
  // is all this page tracks, so it refreshes exactly once.
  stream.push('event: task-updated\n' + 'data:\n'.repeat(20000) + '\n');
  await settle();
  assert.equal(harness.dataRequests(), 10);
  assert.equal(harness.status(), 'Live');

  // A payload split over many lines is legitimate and longer than the cap; no
  // single line exceeds it. Every value is dropped, the event is not.
  stream.push('event: task-updated\n' + ('data: ' + 'w'.repeat(100) + '\n').repeat(2000) + '\n');
  await settle();
  assert.equal(harness.dataRequests(), 15, 'a multi-line payload still refreshes');

  // A 'data' line with no colon is a data line with an empty value.
  stream.push('event: task-claimed\ndata\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 20);
});

test('an event name past the cap is unknown rather than kept', async () => {
  const stream = manualStream();
  const harness = createHarness({ events: () => stream });
  harness.run();
  await settle();

  stream.push('event: ' + 'z'.repeat(200 * 1024) + '\ndata: {}\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 5, 'a name too long to keep cannot match a known event');
  assert.equal(harness.status(), 'Live');

  stream.push('event: task-updated\ndata: {}\n\n');
  await settle();
  assert.equal(harness.dataRequests(), 10, 'the next frame is unaffected');
});

test('EOF and a failed read reconnect with bounded backoff and one timer', async () => {
  const harness = createHarness({ events: () => manualStream() });
  harness.run();
  await settle();
  assert.equal(harness.eventRequests().length, 1);
  assert.equal(harness.streams.length, 1, 'one active connection');

  // Let the load-time poll fallback expire first: with a live stream it arms
  // nothing, so what is left on the clock afterwards is only the reconnect.
  await harness.clock.advance(10000);
  assert.equal(harness.status(), 'Live');
  assert.equal(harness.clock.size(), 0);

  harness.streams[0].end();
  await settle();
  assert.equal(harness.status(), 'Reconnecting...');
  assert.equal(harness.clock.size(), 1, 'one pending reconnect');

  await harness.clock.advance(999);
  assert.equal(harness.eventRequests().length, 1, 'no retry before the first backoff step');
  await harness.clock.advance(1);
  assert.equal(harness.eventRequests().length, 2, 'the retry opens a new stream');

  // Every further EOF doubles the wait: 2s, 4s, 8s, 16s, then the 30s cap.
  const waits = [];
  for (const expected of [2000, 4000, 8000, 16000]) {
    harness.streams[harness.streams.length - 1].end();
    await settle();
    const opened = harness.eventRequests().length;
    await harness.clock.advance(expected - 1);
    assert.equal(harness.eventRequests().length, opened, `no early retry at ${expected}ms`);
    await harness.clock.advance(1);
    assert.equal(harness.eventRequests().length, opened + 1, `retry after ${expected}ms`);
    waits.push(expected);
  }
  assert.deepEqual(waits, [2000, 4000, 8000, 16000]);

  harness.streams[harness.streams.length - 1].end();
  await settle();
  assert.equal(harness.clock.size(), 1, 'never more than one retry timer');
  const capped = harness.eventRequests().length;
  await harness.clock.advance(29999);
  assert.equal(harness.eventRequests().length, capped, 'the backoff is capped at 30s');
  await harness.clock.advance(1);
  assert.equal(harness.eventRequests().length, capped + 1);

  // A frame resets the wait: delivering means the stream works, so the next
  // drop starts from the bottom again rather than resuming a long backoff.
  const last = harness.streams[harness.streams.length - 1];
  last.push('event: task-updated\ndata: {}\n\n');
  await settle();
  last.end();
  await settle();
  const recovered = harness.eventRequests().length;
  await harness.clock.advance(1000);
  assert.equal(harness.eventRequests().length, recovered + 1, 'a delivered frame restarts the backoff');
});

test('pagehide aborts the stream and clears its timers; a bfcache pageshow reopens it', async () => {
  const harness = createHarness({ events: () => manualStream() });
  harness.run();
  await settle();
  const refreshes = harness.dataRequests();
  assert.equal(harness.streams.length, 1);

  harness.fire('pagehide');
  await settle();
  assert.equal(harness.streams[0].state.aborted, true, 'the connection is aborted');
  assert.equal(harness.streams[0].state.rejected, true, 'a read in flight is released');
  assert.equal(harness.clock.size(), 0, 'no retry timer or poll survives the page');

  harness.fire('pageshow', { persisted: true });
  await settle();
  assert.equal(harness.eventRequests().length, 2, 'a restored page reconnects');
  assert.equal(harness.streams.length, 2);
  assert.equal(harness.dataRequests(), refreshes + 5, 'and refreshes what it shows');

  // A pagehide that is not a bfcache freeze leaves nothing running either.
  harness.fire('pagehide');
  await settle();
  assert.equal(harness.clock.size(), 0);
});

test('a transient failure reconnects without stopping the page', async () => {
  let attempt = 0;
  const harness = createHarness({
    events: () => {
      attempt++;
      if (attempt === 1) throw new Error('network down');
      return manualStream();
    },
  });
  harness.run();
  await settle();
  assert.equal(harness.eventRequests().length, 1);
  assert.match(harness.status(), /reconnecting/);
  await harness.clock.advance(1000);
  assert.equal(harness.eventRequests().length, 2);
  assert.equal(harness.status(), 'Live');
});
