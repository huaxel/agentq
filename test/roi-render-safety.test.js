'use strict';
/**
 * Safety tests for the ROI dashboard's benchmark editor.
 *
 * The project has no browser and no jsdom, so these tests run the dashboard's
 * inline client script (extracted from page(), exactly as shipped) inside
 * node:vm against a hand-written fake DOM. What that proves, and what it does
 * not:
 *
 *  - it records every write to innerHTML / insertAdjacentHTML and every
 *    textContent / .value assignment, so it can show *which sink* the script
 *    used for editor data — a data value must reach textContent or .value,
 *    never an HTML string;
 *  - it does not parse HTML, compute styles, match selectors or dispatch real
 *    events: innerHTML is kept as a string, and "clicking" is calling the
 *    bound .onclick. The assertions are therefore about the script's
 *    behaviour, not about how a browser paints the page. querySelectorAll
 *    returns nothing (the script only uses it for other tables), and
 *    getElementById invents an element on demand, so a node missing from the
 *    real HTML is not detected here.
 *
 * Deliberately no markup or script payloads: the data below is inert text
 * (an apostrophe and angle comparisons) so the tests describe rendering, not
 * an attack.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { page } = require('../src/roi-tracker/render-html.js');

// A model name a registry or usage bundle could legitimately contain: an
// apostrophe and comparison operators, none of which may become markup.
const MODEL = "Model O'Brien <2 >1";

function fixtureData() {
  return {
    generatedAt: '2026-01-02T03:04:05Z',
    models: [{
      model: MODEL,
      registered: false,
      complete: false,
      mtok: 12,
      usage: { cost: 3.5, tokens: 9_000_000 },
    }],
    economics: [],
    subscriptions: { subs: [], totals: { feePerMonth: 0, valuePerMonth: 0, net: 0 }, windowMonths: 1 },
    values: [],
    trend: [],
    alerts: [],
  };
}

function element(tag, htmlWrites) {
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    type: '',
    value: '',
    placeholder: '',
    disabled: false,
    colSpan: 0,
    style: {},
    dataset: {},
    children: [],
    _text: '',
    _html: '',
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    insertAdjacentHTML(position, html) {
      htmlWrites.push({ id: this.id, tag: this.tagName, position, html: String(html) });
    },
    addEventListener() {},
  };
  Object.defineProperty(el, 'textContent', {
    get() {
      return this.children.length ? this.children.map(child => child.textContent).join('') : this._text;
    },
    set(value) {
      this._text = String(value);
      this.children.length = 0;
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html; },
    set(value) {
      const html = String(value);
      // Clearing a container carries no data; only record real writes.
      if (html !== '') htmlWrites.push({ id: this.id, tag: this.tagName, position: 'innerHTML', html });
      this._html = html;
      this.children.length = 0;
    },
  });
  return el;
}

/**
 * Run the shipped dashboard script against the fake DOM. `benchmarkInputs` is
 * what GET /benchmark-models answers, `saveResult` what POST /benchmark does.
 */
function runDashboard({ benchmarkInputs = [], saveResult = { ok: true, model: MODEL } } = {}) {
  const html = page(fixtureData());
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

  const htmlWrites = [];
  const requests = [];
  const timers = [];
  const reloads = [];
  const byId = new Map();
  const bySelector = new Map();

  const document = {
    getElementById(id) {
      if (!byId.has(id)) {
        const el = element('div', htmlWrites);
        el.id = id;
        byId.set(id, el);
      }
      return byId.get(id);
    },
    createElement: tag => element(tag, htmlWrites),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    querySelector(selector) {
      if (!bySelector.has(selector)) {
        const el = element('div', htmlWrites);
        el.id = selector;
        bySelector.set(selector, el);
      }
      return bySelector.get(selector);
    },
    querySelectorAll: () => [],
  };

  const location = { search: '', reload() { reloads.push(true); } };
  const sandbox = {
    document,
    window: { location },
    location,
    URLSearchParams,
    prompt: () => null,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      if (url === '/benchmark-models') return { status: 200, json: () => benchmarkInputs };
      if (url === '/benchmark') return { status: saveResult.ok ? 200 : 400, json: () => saveResult };
      throw new Error(`unexpected fetch ${url}`);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);

  return { htmlWrites, requests, timers, reloads, document, table: document.querySelector('#benchmarks tbody') };
}

async function settle(predicate, label) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return null;
}

test('benchmark editor writes model names as inert text (fake DOM: script run in node:vm)', async () => {
  const dashboard = runDashboard({ benchmarkInputs: [{ model: MODEL, gpqa: 88, speed: 40 }] });
  await settle(() => dashboard.table.children.length === 1, 'benchmark row');

  const row = dashboard.table.children[0];
  assert.equal(row.children.length, 16, 'model, cost, tokens, 12 score fields, save');
  assert.equal(row.children[0].textContent, MODEL, 'the name is shown verbatim, not entity-encoded');
  assert.equal(row.children[0].innerHTML, '', 'the name never travels through an HTML sink');

  // The old editor shipped rows as concatenated HTML, where this name would
  // appear (escaped) as markup. No HTML sink may carry it in any encoding.
  for (const sink of dashboard.htmlWrites) {
    assert.ok(!sink.html.includes('Brien'), `HTML sink ${sink.id}/${sink.position} carried the model name: ${sink.html}`);
  }

  const gpqa = find(row, node => node.tagName === 'INPUT' && node.id.endsWith('_GPQA'));
  const int = find(row, node => node.tagName === 'INPUT' && node.id.endsWith('_INT'));
  assert.equal(gpqa.value, '88', 'a stored score pre-fills through .value');
  assert.equal(int.value, '', 'an absent score leaves the field empty');
});

test('benchmark editor round-trips a mock save with the same field payload (fake DOM: script run in node:vm)', async () => {
  const dashboard = runDashboard({ benchmarkInputs: [{ model: MODEL, gpqa: 88, speed: 40 }] });
  await settle(() => dashboard.table.children.length === 1, 'benchmark row');

  const row = dashboard.table.children[0];
  const save = find(row, node => node.tagName === 'BUTTON');
  assert.ok(save, 'the save button exists on the row it belongs to');
  assert.equal(typeof save.onclick, 'function', 'the handler is bound when the row is created, not by a later query');

  // A value the user typed, plus the two that came from the registry.
  find(row, node => node.tagName === 'INPUT' && node.id.endsWith('_INT')).value = '77';
  await save.onclick();

  const post = dashboard.requests.at(-1);
  assert.equal(post.url, '/benchmark');
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.headers['content-type'], 'application/json');
  assert.equal(post.options.body, JSON.stringify({ model: MODEL, INT: 77, GPQA: 88, speed: 40 }));

  const status = dashboard.document.getElementById('benchStatus');
  assert.equal(status.textContent, `\u2713 ${MODEL} saved — reloading...`);
  assert.equal(status.children[0].tagName, 'B', 'the green check mark is an element, not markup');
  assert.equal(status.children[0].className, 'spend');
  for (const sink of dashboard.htmlWrites) {
    assert.ok(!sink.html.includes('Brien'), `HTML sink ${sink.id}/${sink.position} carried the model name: ${sink.html}`);
  }

  assert.deepEqual(dashboard.timers.map(timer => timer.ms), [1500], 'a successful save schedules the reload');
  dashboard.timers.forEach(timer => timer.fn());
  assert.equal(dashboard.reloads.length, 1);
});

test('benchmark editor reports a refused save as text and re-enables the button (fake DOM: script run in node:vm)', async () => {
  const dashboard = runDashboard({ saveResult: { ok: false, error: 'model name required' } });
  await settle(() => dashboard.table.children.length === 1, 'benchmark row');

  const save = find(dashboard.table.children[0], node => node.tagName === 'BUTTON');
  await save.onclick();

  const status = dashboard.document.getElementById('benchStatus');
  assert.equal(status.textContent, 'Error: model name required');
  assert.equal(status.children.length, 0, 'the error is text, with no element or markup appended');
  assert.equal(save.disabled, false, 'a refused save leaves the button usable');
  assert.deepEqual(dashboard.timers.map(timer => timer.ms), [], 'no reload on a refusal');
});
