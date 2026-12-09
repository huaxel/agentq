'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { hostname, tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseCcusageJson } = require('../src/roi-tracker/ccusage-adapter.js');
const {
  collectAsync,
  collectModelPatternsFromRecords,
  valueRunSource,
} = require('../src/roi-tracker/collect/value-run.js');

test('source selection preserves graph mode from flags or environment', () => {
  assert.equal(valueRunSource([], {}), 'ccusage');
  assert.equal(valueRunSource(['--daily'], {}), 'ccusage');
  assert.equal(valueRunSource(['--tokscale'], {}), 'tokscale');
  assert.equal(valueRunSource(['--tokscale', '--daily'], {}), 'tokscale-graph');
  assert.equal(valueRunSource(['--daily'], { VALUE_RUN_SOURCE: 'tokscale' }), 'tokscale-graph');
  assert.equal(valueRunSource([], { VALUE_RUN_SOURCE: 'tokscale-graph' }), 'tokscale-graph');
});

test('machine collection falls back coherently when either Tokscale mode is empty', (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), 'agentq-graph-source-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(join(home, 'config'));
  fs.mkdirSync(join(home, 'data'));
  fs.writeFileSync(join(home, 'config', 'roi.config.json'), JSON.stringify({
    providerPathMap: { fixture: 'fixture' },
    modelPathPatterns: { gemini: [{ match: 'test-model', path: 'fixture' }] },
  }));
  const writeCli = (name, body) => fs.writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const output = JSON.stringify({ contributions: [{
    date: '2026-06-02', clients: [{ client: 'pi', modelId: 'test-model', providerId: 'fixture', cost: 2 }],
  }] });
  const writeTokscale = (graph, entries = [], cursor = [{ client: 'cursor', model: 'cursor-model', cost: 5 }]) => writeCli('tokscale', `case "$*" in
    graph*) printf '%s\\n' '${graph}' ;;
    *'--client cursor'*) printf '%s\\n' '${JSON.stringify({ entries: cursor })}' ;;
    *) printf '%s\\n' '${JSON.stringify({ entries })}' ;;
  esac`);
  writeTokscale(output);
  const opts = { env: { AGENTQ_HOME: home, HOME: home, PATH: home, VALUE_RUN_SOURCE: 'tokscale-graph' }, timeout: 5000 };
  for (const script of ['value-run.js', 'machine.js']) {
    execFileSync(process.execPath, [join(__dirname, '../src/roi-tracker/collect', script), '--since', '20260601'], opts);
  }
  const valueRun = JSON.parse(fs.readFileSync(join(home, 'data', 'value-run.json'), 'utf8'));
  const bundlePath = join(home, 'data', 'usage-imports', `${hostname().replace(/[^\w.-]/g, '_')}.json`);
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  assert.match(valueRun._meta.source, /^tokscale graph\b/);
  assert.equal(valueRun.fixture, 2);
  assert.deepEqual(bundle.valueRun, { fixture: 2 });
  assert.equal(bundle.providerUsageSource, 'tokscale');
  assert.equal(bundle.valueRunSource, 'tokscale-graph');
  assert.equal(bundle.usageRecords[0].date, '2026-06-02');
  assert.equal(bundle.usageRecords[0].agent, 'pi');
  assert.deepEqual(bundle.providerUsageRecords.map(r => r.origin), ['tokscale']);

  writeTokscale('{"contributions":[]}');
  writeCli('ccusage', `
    [ "$1" = daily ] || exit 1
    printf 'scan\\n' >> "$HOME/ccusage.calls"
    printf '%s\\n' '{"daily":[{"date":"2026-06-03","modelBreakdowns":[{"modelName":"[gemini] test-model","cost":3}]}]}'
  `);
  execFileSync(process.execPath, [join(__dirname, '../src/roi-tracker/collect/machine.js'), '--since', '20260601'], opts);
  const fallback = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  assert.equal(fallback.providerUsageSource, undefined);
  assert.equal(fallback.valueRunSource, 'ccusage');
  assert.deepEqual(fallback.valueRun, { fixture: 3 });
  assert.equal(fallback.usageRecords[0].date, '2026-06-03');
  assert.deepEqual(fallback.providerUsageRecords.map(r => [r.origin, r.cost]), [['cursor', 5]]);

  const collectWithCache = () => execFileSync(process.execPath, [
    join(__dirname, '../src/roi-tracker/collect/machine.js'), '--since', '20260601', '--max-age-min', '60',
  ], opts);
  writeTokscale(output);
  collectWithCache();
  const recovered = fs.readFileSync(bundlePath, 'utf8');
  assert.equal(JSON.parse(recovered).valueRunSource, 'tokscale-graph');
  writeTokscale('{"contributions":[]}');
  collectWithCache();
  assert.equal(fs.readFileSync(bundlePath, 'utf8'), recovered, 'reuse a matching graph bundle');

  const scansPath = join(home, 'ccusage.calls');
  fs.writeFileSync(scansPath, '');
  const collectAggregate = () => execFileSync(process.execPath, [join(__dirname, '../src/roi-tracker/collect/machine.js'), '--since', '20260601'], {
    ...opts, env: { ...opts.env, VALUE_RUN_SOURCE: 'tokscale' },
  });
  collectAggregate();
  const aggregateFallback = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  assert.equal(aggregateFallback.valueRunSource, 'ccusage');
  assert.deepEqual(aggregateFallback.valueRun, fallback.valueRun);
  assert.deepEqual(aggregateFallback.providerUsageRecords, fallback.providerUsageRecords);
  assert.equal(fs.readFileSync(scansPath, 'utf8'), 'scan\n');

  writeTokscale(output, [{ client: 'pi', model: 'test-model', provider: 'fixture', cost: 2 }]);
  collectAggregate();
  const aggregate = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  assert.equal(aggregate.valueRunSource, 'tokscale');
  assert.equal(aggregate.providerUsageSource, 'tokscale');
  assert.deepEqual(aggregate.valueRun, { fixture: 2 });
  assert.equal(aggregate.usageByModel['test-model'].cost, 2);
  assert.deepEqual(aggregate.providerUsageRecords.map(r => [r.date, r.origin]), [[null, 'tokscale']]);
  assert.deepEqual(aggregate.usageRecords.map(r => [r.date, r.cost]), [['2026-06-03', 3]]);

  const previous = fs.readFileSync(bundlePath, 'utf8');
  writeTokscale('{"contributions":[]}', [], []);
  writeCli('ccusage', `printf '%s\\n' '{"daily":[]}'`);
  assert.throws(collectAggregate, err => err.status === 1 && /no usage collected/.test(err.stderr));
  assert.equal(fs.readFileSync(bundlePath, 'utf8'), previous);
});

const config = {
  agentPathMap: {},
  modelPathPatterns: {
    gemini: [
      { match: 'accounts/fireworks/', path: 'firepass' },
      { match: 'umans-', path: 'umans' },
    ],
  },
};

const records = [
  { model: '[gemini] accounts/fireworks/kimi-k2', cost: 1.25 },
  { model: '[gemini] umans-coder', cost: 2.5 },
  { model: '[claude] accounts/fireworks/ignored', cost: 99 },
];

test('collectModelPatternsFromRecords prices zero-cost records via priceOverrides', () => {
  const cfg = {
    ...config,
    modelPathPatterns: {
      gemini: [{ match: 'accounts/fireworks/', path: 'firepass' }],
    },
    priceOverrides: {
      'accounts/fireworks/routers/kimi-k2p6-turbo': { input: 2.0, output: 8.0, cache: 0.3 },
    },
  };
  const recs = parseCcusageJson({
    daily: [{
      date: '20260601',
      modelBreakdowns: [{
        modelName: '[gemini] accounts/fireworks/routers/kimi-k2p6-turbo',
        cost: 0,
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheCreationTokens: 1_000_000,
      }],
    }],
  });
  const result = collectModelPatternsFromRecords(recs, cfg);
  // $2 input + $8 output + $0.30 cache read + $2 cache write.
  assert.deepEqual(result.perPath, { firepass: 12.3 });
});

test('collectModelPatternsFromRecords prefers record cost over priceOverrides', () => {
  const cfg = {
    ...config,
    modelPathPatterns: { gemini: [{ match: 'accounts/fireworks/', path: 'firepass' }] },
    priceOverrides: { 'accounts/fireworks/routers/kimi-k2p6-turbo': { input: 2.0, output: 8.0 } },
  };
  const recs = [
    { model: '[gemini] accounts/fireworks/routers/kimi-k2p6-turbo', cost: 25, inputTokens: 1000000, outputTokens: 1000000 },
  ];
  const result = collectModelPatternsFromRecords(recs, cfg);
  assert.deepEqual(result.perPath, { firepass: 25 });
});


test('collectAsync prices shared zero-cost rows from the supplied snapshot', async () => {
  const result = await collectAsync('20260601', {
    ...config,
    modelPriceAliases: { 'umans-coder': 'price-entry' },
  }, {
    source: 'ccusage',
    usagePromise: Promise.resolve({ available: true, records: [
      { model: '[gemini] umans-coder', cost: 0, inputTokens: 1_000_000, cacheReadTokens: 500_000 },
    ] }),
    pricingModels: { 'price-entry': { opencode: { input: 2, cache: 0.5 } } },
  });
  assert.deepEqual(result.perPath, { umans: 2.25 });
  assert.deepEqual(result.errors, []);
});

test('collectAsync reuses usage records for pattern agents without a second daily scan', async () => {
  const result = await collectAsync('20260601', config, {
    usagePromise: Promise.resolve({ available: true, records }),
  });

  assert.deepEqual(result.perPath, { firepass: 1.25, umans: 2.5 });
  assert.deepEqual(result.perAgent, { gemini: 3.75 });
  assert.deepEqual(result.errors, []);
});

test('explicit ccusage source wins over a tokscale-graph environment', async () => {
  // The graph-to-ccusage fallback pins source: 'ccusage' so a
  // VALUE_RUN_SOURCE=tokscale-graph environment cannot reselect the failed
  // graph collector for the retry.
  const prev = process.env.VALUE_RUN_SOURCE;
  process.env.VALUE_RUN_SOURCE = 'tokscale-graph';
  try {
    const result = await collectAsync('20260601', config, {
      source: 'ccusage',
      usagePromise: Promise.resolve({ available: true, records }),
    });
    assert.deepEqual(result.perPath, { firepass: 1.25, umans: 2.5 });
  } finally {
    if (prev === undefined) delete process.env.VALUE_RUN_SOURCE;
    else process.env.VALUE_RUN_SOURCE = prev;
  }
});

test('collectAsync reports shared usage scan errors without a duplicate fallback scan', async () => {
  for (const usage of [{ available: false, error: 'ccusage unavailable' }, { available: false }, { available: true }]) {
    const result = await collectAsync('20260601', config, {
      source: 'ccusage', usagePromise: Promise.resolve(usage),
    });
    assert.deepEqual(result.perPath, {});
    assert.deepEqual(result.perAgent, {});
    assert.match(result.errors[0], /shared usage scan unavailable/);
  }
});

test('resolveValueRunWrite writes when paths were collected', () => {
  const { resolveValueRunWrite } = require('../src/roi-tracker/collect/value-run.js');
  assert.equal(resolveValueRunWrite({ go: 1 }, { _meta: {}, go: 2 }), 'write');
  assert.equal(resolveValueRunWrite(null, { go: 2 }), 'write');
});

test('resolveValueRunWrite keeps last good data on an empty result', () => {
  const { resolveValueRunWrite } = require('../src/roi-tracker/collect/value-run.js');
  assert.equal(resolveValueRunWrite({ go: 1 }, { _meta: {} }), 'keep');
  assert.equal(resolveValueRunWrite({ go: 1 }, null), 'keep');
});

test('resolveValueRunWrite flags first-run emptiness instead of silently stubbing', () => {
  const { resolveValueRunWrite } = require('../src/roi-tracker/collect/value-run.js');
  assert.equal(resolveValueRunWrite(null, { _meta: {} }), 'empty');
  assert.equal(resolveValueRunWrite(null, null), 'empty');
});
