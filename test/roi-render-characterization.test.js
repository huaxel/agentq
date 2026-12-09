'use strict';
/**
 * ROI dashboard renderer — the page `page(data)` produces for a canonical
 * pipeline payload.
 *
 * `page` is a pure string function over the pipeline JSON: everything the
 * browser draws comes from the payload embedded in the document, so the
 * characterizable part is the document skeleton, the payload itself, and the
 * one transformation applied on the way in — `<` is escaped so a value can
 * never close the script element.
 *
 * The payload below is synthetic. Text values carry ordinary punctuation
 * (apostrophe, em dash, percent, parentheses, a bare comparison) to show that
 * harmless characters survive intact.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { page } = require('../src/roi-tracker/render-html.js');

const SUBSCRIPTION_NAME = "Ada's plan (v2) — rate < threshold, 50% off";

function fixture() {
  return {
    generatedAt: '2026-01-05T12:00:00.000Z',
    profiles: ['Tax', 'Hobby'],
    coverage: { scored: 1, unscoredActionable: 0, unscoredSpend: 0, incomplete: 0 },
    subscriptions: {
      windowMonths: 3,
      subs: [
        {
          id: 'claude',
          name: SUBSCRIPTION_NAME,
          fee: 20,
          valuePerMonth: 41.5,
          roi: 2.08,
          quotaRoi: null,
          usedPct: 100,
          usedSource: 'allowance',
          verdict: 'keep',
          endDate: '2026-06-01',
        },
      ],
      totals: { feePerMonth: 20, valuePerMonth: 41.5, net: 21.5 },
    },
    economics: [
      {
        name: 'Claude Max',
        type: 'Flat-rate',
        fee: 20,
        valueRun: 41,
        covered: 41,
        util: 1,
        effMult: 1,
        roi: 2.05,
        status: 'paying off',
        quota: null,
        breakEven: null,
      },
    ],
    alerts: [],
    models: [
      {
        model: 'grok-4.5',
        registered: true,
        complete: true,
        capTax: 0.5,
        capHobby: 0.4,
        valTax: 0.3,
        valHobby: 0.2,
        tierTax: 'Mid',
        tierHobby: 'Low',
        mtok: 1.5,
        minCost: 1.5,
        bestPath: 'openrouter',
        speed: 60,
        list: { xlsx: 1.5, openrouter: 1.4, opencode: null },
        usage: { cost: 3.25, tokens: 1200000, inputTokens: 900000, outputTokens: 300000, cacheReadTokens: 0 },
      },
    ],
    values: [{ model: 'grok-4.5', perf: 0.62, cost: 1 }],
    pricing: { generatedAt: '2026-01-05T00:00:00.000Z', sources: ['openrouter'] },
    pathModelUsage: [
      {
        pathId: 'claude',
        model: 'claude-sonnet-4-6',
        cost: 3.25,
        tokens: 1200000,
        inputTokens: 900000,
        outputTokens: 300000,
        cacheReadTokens: 0,
      },
    ],
    trend: [
      { date: '2026-01-04', totalSpend: 1.25 },
      { date: '2026-01-05', totalSpend: 3.25 },
    ],
    usage: { machines: [], total: 3.25 },
  };
}

/** The payload the page hands to the browser. */
function embeddedData(html) {
  const marker = 'const DATA = ';
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, 'the page must embed its payload as `const DATA = ...`');
  const from = start + marker.length;
  const end = html.indexOf(';\nlet profile', from);
  assert.ok(end > from, 'the payload must end at the `let profile` statement');
  return JSON.parse(html.slice(from, end));
}

test('the page is one complete, self-contained dashboard document', () => {
  const html = page(fixture());

  assert.ok(html.startsWith('<!DOCTYPE html>'), 'the page needs a doctype');
  assert.ok(html.trimEnd().endsWith('</html>'));
  assert.ok(html.includes('<title>Sub ROI — Model & Path Dashboard</title>'));
  // The sections the browser script fills in.
  for (const id of [
    'alertBox',
    'rollup',
    'rollupTotals',
    'rollupWindow',
    'paths',
    'models',
    'profLabel',
    'trend',
    'trendSection',
    'scatter',
    'benchmarks',
    'benchToggle',
  ]) {
    assert.ok(html.includes('id="' + id + '"'), 'missing element id=' + id);
  }
  // Self-contained: no external stylesheet or script to fetch.
  assert.doesNotMatch(html, /<script[^>]+src=/);
  assert.doesNotMatch(html, /<link[^>]+href=/);

  // Rendering is a pure function of the payload.
  assert.equal(page(fixture()), html);
});

test('the embedded payload is the pipeline data, unchanged', () => {
  const data = fixture();
  const html = page(data);

  assert.deepEqual(embeddedData(html), data);

  const embedded = embeddedData(html);
  assert.equal(embedded.generatedAt, data.generatedAt);
  assert.equal(embedded.subscriptions.subs[0].valuePerMonth, 41.5);
  assert.equal(embedded.subscriptions.totals.net, 21.5);
  assert.equal(embedded.pathModelUsage[0].model, 'claude-sonnet-4-6');
  assert.equal(embedded.values[0].perf, 0.62);
  assert.equal(embedded.trend[1].totalSpend, 3.25);
});

test('literal text keeps its punctuation and cannot open a script boundary', () => {
  const html = page(fixture());

  // `<` inside a value is escaped on the way into the script element.
  assert.ok(html.includes('\\u003c'), 'expected the payload to escape <');
  assert.ok(!html.includes('rate < threshold'));
  // Exactly the template's own script element, no more.
  assert.equal((html.match(/<script/g) || []).length, 1);
  assert.equal((html.match(/<\/script>/g) || []).length, 1);

  // Everything harmless in the value survives verbatim.
  const embedded = embeddedData(html);
  assert.equal(embedded.subscriptions.subs[0].name, SUBSCRIPTION_NAME);
  assert.match(embedded.subscriptions.subs[0].name, /Ada's/);
  assert.match(embedded.subscriptions.subs[0].name, /—/);
  assert.match(embedded.subscriptions.subs[0].name, /50% off/);
});

test('a payload with no pricing, coverage, alerts or trend still renders', () => {
  const data = {
    generatedAt: '2026-01-05T12:00:00.000Z',
    subscriptions: { windowMonths: 1, subs: [], totals: { feePerMonth: 0, valuePerMonth: 0, net: 0 } },
    economics: [],
    models: [],
    values: [],
    pricing: null,
  };

  const html = page(data);

  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(html.trimEnd().endsWith('</html>'));
  assert.deepEqual(embeddedData(html), data);
  assert.ok(html.includes('const DATA = '));
});
