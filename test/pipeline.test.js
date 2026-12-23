'use strict';
/**
 * Integration smoke test for the pipeline orchestrator. The scoring fidelity is
 * already pinned by `npm run verify` against the xlsx golden; this guards the
 * wiring — that run() joins config + benchmark inputs + machine usage into the
 * canonical output shape every renderer depends on. Reads committed data only
 * (optional pricing/quota files are absent in a fresh checkout). Run `npm test`.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const {
  run,
  buildRollup,
  isStaleSnapshot,
  readMachineData,
  subMonths,
  quotaWindowKind,
  quotaWindowMultiplier,
  unscorableModels,
  buildCoverage,
  findFreeScoredModels,
} = require('../src/roi-tracker/pipeline.js');
const { dateFilteredValueRun } = require('../src/roi-tracker/pipeline-machine.js');
const { readDailySources } = require('../src/roi-tracker/export-csv.js');

const ROOT = path.join(__dirname, '..');
// run() reads the agentq home, never the checkout. Copy the complete
// synthetic fixture home to a temp directory so test writes stay isolated.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-pipeline-home-'));
fs.cpSync(path.join(ROOT, 'testdata', 'home'), HOME, { recursive: true });
process.env.AGENTQ_HOME = HOME;

test('findFreeScoredModels flags complete models with no list price', () => {
  const models = [
    { model: 'priced', complete: true, mtok: 2.5 },
    { model: 'free-scored', complete: true, mtok: 0 },
    { model: 'no-price-field', complete: true },
    { model: 'incomplete', complete: false, mtok: 0 },
  ];
  assert.deepEqual(findFreeScoredModels(models).map(m => m.model), ['free-scored', 'no-price-field']);
});

test('buildCoverage counts actionable unscored usage with spend', () => {
  const models = [
    { model: 'claude-opus-5', registered: true, complete: true },
    { model: 'openai/gpt-5.6-luna', registered: true, complete: true },
    { model: 'composer-2-5-fast', registered: false, usage: { cost: 54.16 } },
    { model: 'kilo-auto/free', registered: false, usage: { cost: 0 } },
    { model: 'unknown', registered: false, usage: { cost: 0 } },
  ];
  const cov = buildCoverage(models, { unscorableModels: ['free', 'default', 'auto'] });
  assert.equal(cov.scored, 2);
  assert.equal(cov.unscored, 3);
  assert.equal(cov.unscoredActionable, 1);
  assert.equal(cov.unscoredSpend, 54.16);
  assert.equal(cov.incomplete, 0);
});

test('buildCoverage counts registered-but-incomplete models', () => {
  const models = [
    { model: 'openai/gpt-5.3-codex', registered: true, complete: false },
    { model: 'anthropic/claude-opus-4.6', registered: true, complete: false },
    { model: 'anthropic/claude-opus-5', registered: true, complete: true },
  ];
  const cov = buildCoverage(models, { unscorableModels: [] });
  assert.equal(cov.scored, 1);
  assert.equal(cov.incomplete, 2);
});

test('unscorableModels folds config placeholders and virtual rollups', () => {
  const policy = new Set(unscorableModels({ unscorableModels: ['free', 'Default'] }));
  assert.ok(policy.has('free'));
  assert.ok(policy.has('default'));
  assert.ok(policy.has('unknown'));
  assert.ok(policy.has('<synthetic>'));
  assert.ok(!policy.has('gpt-5-5'));
});

test('run() emits the canonical output shape', () => {
  const out = run();

  assert.ok(typeof out.generatedAt === 'string', 'has a generatedAt timestamp');
  assert.deepEqual(out.profiles, ['tax', 'hobby']);

  // One economics row per configured path, each with a derived effMult.
  assert.ok(Array.isArray(out.economics) && out.economics.length > 0);
  for (const p of out.economics) {
    assert.ok(typeof p.id === 'string');
    assert.ok(typeof p.effMult === 'number');
  }

  // Models carry the renderer contract: id, completeness flag, and the
  // list/usage join slots (which may be null but must be present).
  assert.ok(Array.isArray(out.models) && out.models.length > 0);
  for (const m of out.models) {
    assert.ok(typeof m.model === 'string');
    assert.equal(typeof m.complete, 'boolean');
    assert.ok('list' in m && 'usage' in m);
  }

  // Complete models get a numeric capability under both profiles.
  for (const m of out.models.filter(x => x.complete)) {
    assert.equal(typeof m.capTax, 'number');
    assert.equal(typeof m.capHobby, 'number');
  }

  // The cheapest path travels as a label for people and as an id for joins:
  // every priced row carries both, and the id is a configured path.
  const priced = out.models.filter(m => m.bestPath);
  assert.ok(priced.length > 0, 'the fixture prices some models');
  for (const m of priced) {
    assert.equal(typeof m.bestPathId, 'string');
    assert.ok(m.bestPathId, `${m.model} must carry the id its label names`);
    assert.ok(
      out.economics.some(p => p.id === m.bestPathId),
      `${m.model}: bestPathId ${m.bestPathId} must be a configured path, not a label`,
    );
  }
  // The fixture names its paths, so the label and the id differ: this is the
  // case a reader could only recover by guessing from the label before the id
  // was recorded.
  const named = out.models.find(m => m.bestPath === 'Orbit Go');
  assert.ok(named, 'the fixture prices a model on "Orbit Go"');
  assert.equal(named.bestPathId, 'go');
  assert.notEqual(named.bestPathId, named.bestPath, 'the id is not the label');

  // Registered-but-incomplete models must say which partitions are missing.
  for (const m of out.models.filter(x => x.registered && !x.complete)) {
    assert.ok(Array.isArray(m.missingPartitions) && m.missingPartitions.length > 0);
    for (const p of m.missingPartitions) {
      assert.ok(['agents', 'coding', 'general', 'scientific'].includes(p));
    }
  }

  assert.ok(out.usage && typeof out.usage.total === 'number');
  const modelUsageTotal = out.models.reduce((sum, m) => sum + (m.usage?.cost || 0), 0);
  assert.ok(Math.abs(modelUsageTotal - out.usage.total) <= 0.01, `model sum ${modelUsageTotal} differs from total ${out.usage.total}`);
});

test('standalone render writes a snapshot and embeds it in the trend', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-render-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, 'testdata', 'home'), dir, { recursive: true });
  const snapshots = path.join(dir, 'data', 'snapshots');
  fs.mkdirSync(snapshots);
  const older = { date: '2020-01-01', totalSpend: 10 };
  const newer = { date: '2020-01-03', totalSpend: 20 };
  fs.writeFileSync(path.join(snapshots, `${newer.date}.json`), JSON.stringify(newer));
  fs.writeFileSync(path.join(snapshots, '2020-01-02.json'), '{');
  fs.writeFileSync(path.join(snapshots, `${older.date}.json`), JSON.stringify(older));
  execFileSync(process.execPath, [path.join(ROOT, 'src', 'roi-tracker', 'render-html.js')], {
    env: { ...process.env, AGENTQ_HOME: dir },
  });
  const html = fs.readFileSync(path.join(dir, 'data', 'roi-dashboard.html'), 'utf8');
  const out = JSON.parse(html.match(/^const DATA = (.+);$/m)[1]);
  const date = out.generatedAt.slice(0, 10);
  const snapshot = JSON.parse(fs.readFileSync(path.join(snapshots, `${date}.json`), 'utf8'));
  assert.deepEqual(out.trend, [older, newer, snapshot]);
  assert.equal(snapshot.totalSpend, out.usage.total);
  assert.ok(!fs.existsSync(path.join(dir, 'data', 'roi-output.json')));
});

test('run uses config overrides for both bundle repricing and alias joins', (t) => {
  const { loadRequiredRoiConfig } = require('../src/lib/home.js');
  const config = loadRequiredRoiConfig();
  const bundlePath = path.join(HOME, 'data', 'usage-imports', 'override-fixture.json');
  fs.writeFileSync(bundlePath, JSON.stringify({
    providerUsageRecords: [
      { model: 'fixture-alias', pathId: 'go', cost: 0, tokens: 1_000_000, inputTokens: 1_000_000 },
      { model: 'other-alias', pathId: 'go', cost: 1, tokens: 150, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 },
    ],
  }), { flag: 'wx' });
  t.after(() => fs.unlinkSync(bundlePath));
  const out = run({
    ...config,
    modelPriceAliases: {
      ...config.modelPriceAliases,
      'fixture-alias': 'atlas-mini',
      'fixture.alias': 'atlas-flash', // Same normalized source; first alias wins.
      'other-alias': 'atlas-mini',
      'atlas-large': 'atlas-mini', // Direct benchmark match keeps its own usage.
    },
    priceOverrides: { ...config.priceOverrides, 'fixture-alias': { input: 3 } },
  });
  assert.equal(out.pathModelUsage.find(row => row.model === 'fixture-alias').cost, 3);
  assert.deepEqual(out.models.find(row => row.model === 'acme/atlas-mini').usage, {
    cost: 4, tokens: 1_000_150, inputTokens: 1_000_010, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40,
  });
  assert.equal(out.models.find(row => row.model === 'acme/atlas-flash').usage.cost, 7.75);
  assert.equal(out.models.find(row => row.model === 'acme/atlas-large').usage.cost, 18.2);
  assert.ok(!out.models.some(row => row.model === 'fixture-alias'));
});

test('a registered model pricing alias does not create another usage row', () => {
  const { loadRequiredRoiConfig } = require('../src/lib/home.js');
  const config = loadRequiredRoiConfig();
  const out = run({
    ...config,
    modelPriceAliases: { ...config.modelPriceAliases, 'atlas-large': 'pricing-only-atlas' },
  });
  assert.equal(out.models.find(row => row.model === 'acme/atlas-large').usage.cost, 18.2);
  assert.ok(!out.models.some(row => row.model === 'pricing-only-atlas'));
  const modelSpendCents = out.models.reduce((total, row) => total + Math.round((row.usage?.cost || 0) * 100), 0);
  assert.equal(modelSpendCents, Math.round(out.usage.total * 100));
});

test('a normalized-key collision attributes usage to exactly one scored row', (t) => {
  const { loadRequiredRoiConfig } = require('../src/lib/home.js');
  const previousHome = process.env.AGENTQ_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-collision-home-'));
  t.after(() => {
    process.env.AGENTQ_HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.cpSync(path.join(ROOT, 'testdata', 'home'), dir, { recursive: true });

  // Two registry IDs that normalize to the same join key ('atlas-mini').
  const inputsPath = path.join(dir, 'data', 'benchmark-inputs.json');
  const inputs = JSON.parse(fs.readFileSync(inputsPath, 'utf8'));
  const registry = inputs.models.find(row => row.model === 'acme/atlas-mini');
  const clone = { ...registry, model: 'z-fixture/atlas-mini' };
  const writeRegistry = models => fs.writeFileSync(inputsPath, JSON.stringify({ ...inputs, models }, null, 2) + '\n');

  // Direct usage under the shared key plus a synthetic model aliased onto it.
  fs.writeFileSync(path.join(dir, 'data', 'usage-imports', 'collision-fixture.json'), JSON.stringify({
    usageSchemaVersion: 1,
    hostname: 'collision-host',
    generatedAt: '2026-06-30T18:00:00.000Z',
    since: '20260601',
    providerUsageSource: 'pi',
    providerUsageRecords: [
      { model: 'atlas-mini', pathId: 'go', cost: 2.5, tokens: 1000, inputTokens: 600, outputTokens: 400 },
      { model: 'fixture-collision-alias', pathId: 'go', cost: 1.25, tokens: 500, inputTokens: 300, outputTokens: 200 },
    ],
  }), { flag: 'wx' });

  process.env.AGENTQ_HOME = dir;
  const config = loadRequiredRoiConfig();
  const aliasConfig = {
    ...config,
    modelPriceAliases: { ...config.modelPriceAliases, 'fixture-collision-alias': 'atlas-mini' },
  };
  const combinedUsage = {
    cost: 3.75, tokens: 1500, inputTokens: 900, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0,
  };

  for (const models of [[...inputs.models, clone], [clone, ...inputs.models]]) {
    writeRegistry(models);
    const out = run(aliasConfig);
    const owner = out.models.find(row => row.model === 'acme/atlas-mini');
    const other = out.models.find(row => row.model === 'z-fixture/atlas-mini');
    assert.ok(owner && other, 'both benchmark rows survive the collision');
    // The smallest full registry ID owns the key regardless of registry order.
    assert.deepEqual(owner.usage, combinedUsage);
    assert.equal(other.usage, null);
    assert.equal(owner.capTax, other.capTax);
    assert.equal(owner.capHobby, other.capHobby);
    // The alias must not reappear as its own unregistered usage row.
    assert.ok(!out.models.some(row => row.model === 'fixture-collision-alias'));
    assert.equal(out.models.filter(row => row.model.endsWith('atlas-mini')).length, 2);
    const modelSpendCents = out.models.reduce((total, row) => total + Math.round((row.usage?.cost || 0) * 100), 0);
    assert.equal(modelSpendCents, Math.round(out.usage.total * 100));
  }
});

test('isStaleSnapshot is false when a machine collected data on the snapshot date', () => {
  const stale = isStaleSnapshot('2026-07-05', [{ host: 'a', generatedAt: '2026-07-05T09:00:00Z' }]);
  assert.equal(stale, false);
});

test('isStaleSnapshot is true when the freshest collection was on an earlier day', () => {
  const stale = isStaleSnapshot('2026-07-05', [{ host: 'a', generatedAt: '2026-07-03T13:37:00Z' }]);
  assert.equal(stale, true);
});

test('isStaleSnapshot is true when there is no usage source at all', () => {
  assert.equal(isStaleSnapshot('2026-07-05', []), true);
  assert.equal(isStaleSnapshot('2026-07-05', undefined), true);
});

test('isStaleSnapshot uses the freshest of multiple machines', () => {
  const machines = [
    { host: 'b', generatedAt: '2026-07-04T22:30:00-02:00' }, // July 5 in UTC.
    { host: 'bad', generatedAt: 'not a timestamp' },
    { host: 'a', generatedAt: '2026-07-03T00:00:00Z' },
  ];
  assert.equal(isStaleSnapshot('2026-07-05', machines), false);
});

test('subMonths caps a future end date at the measurement time', () => {
  const now = Date.parse('2026-08-09T00:00:00Z');
  const months = subMonths({ startDate: '20260721', endDate: '20260821' }, 3, now);
  assert.ok(Math.abs(months - (19 / 30.44)) < 1e-9);
});

test('date filtering falls back to complete model records when provider attribution is partial', () => {
  const path = {
    id: 'claudemax',
    startDate: '20260610',
    endDate: '20260710',
    costModels: ['claude-'],
  };
  const value = dateFilteredValueRun(
    [
      { date: '2026-06-15', model: 'claude-opus-5', cost: 80 },
      { date: '2026-07-15', model: 'claude-opus-5', cost: 120 },
    ],
    // Only the post-window row has provider attribution. Using it alone would
    // incorrectly report zero value for the Max period.
    [{ pathId: 'claudemax', date: '2026-07-15', model: 'claude-opus-5', cost: 120 }],
    { 'claude-opus-5': { cost: 200 } },
    path,
    200,
  );
  assert.equal(value, 80);
});

test('date filtering prefers provider rows at 95% coverage and excludes the end date', () => {
  const startDate = '2026-06-10';
  const endDate = '2026-07-10';
  const path = { id: 'renewed-plan', sourcePath: 'original-plan', startDate, endDate, costModels: ['atlas-'] };
  const modelRows = [startDate, endDate].map(date => ({ date, model: 'atlas-large', cost: 50 }));
  const providerRows = [
    { date: startDate, pathId: 'original-plan', cost: 19 },
    { date: endDate, pathId: 'original-plan', cost: 76 },
  ];
  assert.equal(dateFilteredValueRun(modelRows, providerRows, {}, path, 100), 20);
  providerRows[1].cost = 75;
  assert.equal(dateFilteredValueRun(modelRows, providerRows, {}, path, 100), 50);
});

test('date filtering works with dated provider rows and no model rows', () => {
  const path = { id: 'go', startDate: '20260601', costModels: ['atlas-'] };
  const rows = [
    { date: '2026-05-01', pathId: 'go', cost: 75 },
    { date: '2026-06-01', pathId: 'go', cost: 25 },
  ];
  assert.equal(dateFilteredValueRun([], rows, {}, path, 200), 50);
  assert.equal(dateFilteredValueRun(undefined, rows, {}, { ...path, startDate: '20260701' }, 200), 0);
  assert.equal(dateFilteredValueRun([], [], {}, path, 200), null);
});

test('date filtering ignores date-less usage records in the split ratio', () => {
  const path = {
    id: 'claudemax',
    startDate: '20260610',
    endDate: '20260710',
    costModels: ['claude-'],
  };
  // A date-less record must not inflate the denominator while never
  // matching the window — without the guard the split would be 80/1000.
  const value = dateFilteredValueRun(
    [
      { date: '2026-06-15', model: 'claude-opus-5', cost: 80 },
      { date: '2026-07-15', model: 'claude-opus-5', cost: 120 },
      { date: null, model: 'claude-opus-5', cost: 800 },
    ],
    [],
    { 'claude-opus-5': { cost: 1000 } },
    path,
    1000,
  );
  assert.equal(value, 400); // 1000 * 80/200, not 1000 * 80/1000
});

test('date filtering rejects non-ISO placeholder dates in both strategies', () => {
  const path = {
    id: 'claudemax',
    startDate: '20260610',
    endDate: '20260710',
    costModels: ['claude-'],
  };
  // 'unknown' collates above any window start ('u' > '2') — without the
  // shape guard it would count as in-window with no endDate, or inflate
  // the denominator with one.
  const datedOnly = dateFilteredValueRun(
    [
      { date: '2026-06-15', model: 'claude-opus-5', cost: 80 },
      { date: '2026-07-15', model: 'claude-opus-5', cost: 120 },
      { date: 'unknown', model: 'claude-opus-5', cost: 800 },
    ],
    [],
    { 'claude-opus-5': { cost: 1000 } },
    path,
    1000,
  );
  assert.equal(datedOnly, 400);
});

test('quota windows normalize labels and convert weekly value to monthly value', () => {
  assert.equal(quotaWindowKind('weekly (sub-1)'), 'weekly');
  assert.equal(quotaWindowKind('5h'), '5-hour');
  assert.equal(quotaWindowMultiplier('monthly'), 1);
  assert.ok(Math.abs(quotaWindowMultiplier('weekly') - 30.44 / 7) < 1e-9);
});

test('buildRollup converts a weekly quota projection to monthly ROI', () => {
  const now = Date.parse('2026-08-09T12:00:00Z');
  const [row] = buildRollup([
    {
      id: 'codex', name: 'Codex', type: 'Wallet', fee: 20, valueRun: 100,
      months: 1, startDate: '20260602', quota: {
        windows: [{ label: 'weekly', usedPercent: 50, resetsAt: '2026-08-15T20:00:00Z' }],
      },
    },
  ], [{ since: '20260801', generatedAt: '2026-08-09T00:00:00Z' }], [
    { pathId: 'codex', date: '2026-08-08', cost: 10 },
  ], now).subs;
  assert.equal(row.usedPct, 50);
  assert.ok(Math.abs(row.quotaValuePerMonth - (20 * 30.44 / 7)) < 0.01);
  assert.ok(Math.abs(row.quotaRoi - (30.44 / 7)) < 0.01);
});

test('buildRollup keeps monthly quota value aligned with the monthly fee', () => {
  const now = Date.parse('2026-08-09T12:00:00Z');
  const [row] = buildRollup([
    {
      id: 'go', name: 'Go', type: 'Wallet', fee: 20, valueRun: 100,
      months: 1, startDate: '20260731', quota: {
        windows: [{ label: 'monthly (sub-1)', usedPercent: 50 }],
      },
    },
  ], [{ since: '20260801', generatedAt: '2026-08-09T00:00:00Z' }], [
    { pathId: 'go', date: '2026-08-01', cost: 10 },
  ], now).subs;
  assert.equal(row.usedPct, 50);
  assert.equal(row.quotaValuePerMonth, 20);
  assert.equal(row.quotaRoi, 1);
});

test('buildRollup monthly quota fallback uses per-month value, not the full window', () => {
  const now = Date.parse('2026-08-09T12:00:00Z');
  // No startDate => currentPeriodRun returns null for a monthly window, so the
  // projection must fall back to valuePerMonth (90) rather than valueTotal (270,
  // a 3-month window), which would overstate the quota ROI.
  const [row] = buildRollup([
    {
      id: 'nodate', name: 'NoDate', type: 'Wallet', fee: 20, valueRun: 270,
      months: 3, quota: {
        windows: [{ label: 'monthly', usedPercent: 50 }],
      },
    },
  ], [{ since: '20260501', generatedAt: '2026-08-09T00:00:00Z' }], [], now).subs;
  assert.equal(row.quotaValuePerMonth, 180); // 90 / 0.5
  assert.equal(row.quotaRoi, 9);
});

test('readMachineData skips corrupt bundles and reports reconciliation errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-corrupt-bundle-'));
  try {
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not-json');
    fs.writeFileSync(path.join(dir, 'wrong-shape.json'), JSON.stringify({
      hostname: 'wrong-shape',
      valueRun: { go: 99 },
      usageRecords: { not: 'an array' },
    }));
    fs.writeFileSync(path.join(dir, 'bad-record.json'), JSON.stringify({
      hostname: 'bad-record',
      valueRun: { go: 50 },
      providerUsageRecords: [{ cost: 2 }],
    }));
    fs.writeFileSync(path.join(dir, 'valid.json'), JSON.stringify({
      usageSchemaVersion: 1,
      providerUsageSource: '__proto__',
      hostname: 'valid-host',
      generatedAt: '2026-08-09T00:00:00Z',
      since: '20260501',
      valueRun: { go: 2 },
      usageByModel: { model: { model: 'model', cost: 2, tokens: 10 } },
      usageRecords: [
        { recordId: 'duplicate-id', date: '2026-08-09', model: 'model', cost: 1 },
        { recordId: 'duplicate-id', date: '2026-08-09', model: 'model', cost: 1 },
      ],
      providerUsageRecords: [],
    }));
    const result = readMachineData(dir);
    assert.equal(result.valueRun.go, 2);
    assert.equal(result.machines.length, 1);
    assert.equal(result.reconciliation.bundleCount, 4);
    assert.equal(result.reconciliation.validBundleCount, 1);
    assert.equal(result.reconciliation.skippedBundleCount, 3);
    assert.equal(result.reconciliation.errors.length, 3);
    assert.deepEqual(result.reconciliation.errors.map(error => error.file).sort(), [
      'bad-record.json', 'broken.json', 'wrong-shape.json',
    ]);
    assert.deepEqual(result.reconciliation.usageRecordIds, { present: 2, missing: 0, duplicates: 1 });
    assert.equal(Object.hasOwn(result.reconciliation.providerSources, '__proto__'), true);
    assert.equal(Reflect.get(result.reconciliation.providerSources, '__proto__'), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMachineData falls back for absent and empty usage-imports directories', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-discovery-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const absent = path.join(parent, 'absent');
  const empty = path.join(parent, 'empty');
  fs.mkdirSync(empty);

  const absentResult = readMachineData(absent);
  const emptyResult = readMachineData(empty);
  // A never-created or empty directory is normal: both are "no imports" and
  // select the same legacy/no-import fallback rather than a partial read.
  assert.deepEqual(absentResult, emptyResult);
  assert.equal(absentResult.reconciliation.source, 'none');
  assert.equal(absentResult.reconciliation.bundleCount, 0);
  assert.equal(absentResult.reconciliation.skippedBundleCount, 0);
  assert.deepEqual(absentResult.reconciliation.errors, []);
});

test('readMachineData reports a usage-imports path that is not a directory', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-discovery-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const notDirectory = path.join(parent, 'not-a-directory');
  fs.writeFileSync(notDirectory, 'not a directory');

  assert.throws(() => readMachineData(notDirectory), (error) => {
    assert.match(error.message, /not-a-directory/);
    assert.equal(error.cause?.code, 'ENOTDIR');
    return true;
  });
});

test('pipeline and CSV agree on the provider token-coverage boundary', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const date = '2026-08-09';
  const models = ['exact-coverage', 'partial-coverage', 'unpriced-provider', 'unpriced-usage'];
  const usageRecords = models.map((model, i) => ({ date, model, inputTokens: 100, cost: i === 3 ? 0 : 10 }));
  const providerUsageRecords = models.map((model, i) => ({
    date, model, pathId: 'go', tokens: [95, 94, 100, 50][i], cost: i === 2 ? 0 : 5,
  }));
  fs.writeFileSync(path.join(dir, 'host.json'), JSON.stringify({
    usageRecords,
    usageByModel: Object.fromEntries(usageRecords.map(row => [row.model, row])),
    providerUsageRecords,
  }));
  const { usageByModel } = readMachineData(dir);
  const csvCosts = new Map(readDailySources([], {}, dir).rows.map(row => [row.model, row.cost]));
  assert.deepEqual(models.map(model => usageByModel[model].cost), [5, 10, 10, 5]);
  assert.deepEqual(models.map(model => csvCosts.get(model)), [5, 10, 10, 5]);
});

test('readMachineData reprices totals without changing dated recorded costs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-reprice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const model = 'accounts/example/routers/example-mini';
  const date = '2026-08-09';
  const tokens = 4_000_000;
  fs.writeFileSync(path.join(dir, 'host.json'), JSON.stringify({
    usageByModel: { [model]: { model, cost: 0.25, tokens } },
    providerUsageRecords: [{
      date, pathId: 'go', model, tokens, cost: 0,
      inputTokens: 1_000_000, outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000,
    }],
  }));
  // Fixture override: $0.50 input and cache write, $2 output, $0.05 cache read per million.
  const data = readMachineData(dir);
  assert.equal(data.usageByModel['example-mini'].cost, 3.05);
  assert.equal(data.pathModelUsage[`go||${model}`].cost, 3.05);
  assert.equal(data.valueRun.go, 3.05);
  assert.deepEqual(data.pathUsageRecords, [{ date, pathId: 'go', model, cost: 0 }]);
});

test('readMachineData does not double-count tokscale-mode bundles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-usage-imports-'));
  try {
    // tokscale-mode bundle: usageByModel IS the tokscale scan's per-model
    // totals, and providerUsageRecords are the SAME scan (date-less records
    // routed to a path). Merging them additively would double count. Costs are
    // picked so the pipeline's reprice loop (MIN_PLAUSIBLE_BLEND) is a no-op:
    // $10 on 1200 tokens >> $0.10/Mtok.
    const tsBundle = {
      hostname: 'ts-box',
      since: '20260501',
      generatedAt: '2026-08-01T00:00:00Z',
      valueRun: { claudemax: 20, cursor: 3 },
      usageByModel: {
        'claude-opus-5': { model: 'claude-opus-5', cost: 20, tokens: 1200, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        'composer-2-5': { model: 'composer-2.5', cost: 3, tokens: 300, inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      usageRecords: [],
      providerUsageSource: 'tokscale',
      providerUsageRecords: [
        // tokscale's own aggregate scan record — date-less, origin tokscale,
        // already in usageByModel, must NOT be re-merged.
        { date: null, pathId: 'claudemax', origin: 'tokscale', provider: 'anthropic', model: 'claude-opus-5', cost: 20, tokens: 1200, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        // tokscale-graph mode emits DATED main-scan records — same origin, also
        // already in usageByModel, must NOT be re-merged either.
        { date: '2026-05-01', pathId: 'claudemax', origin: 'tokscale', provider: 'anthropic', model: 'claude-sonnet-5', cost: 15, tokens: 900, inputTokens: 700, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        // Main Cursor record is already in usageByModel.
        { date: null, pathId: 'cursor', origin: 'tokscale', provider: 'cursor', model: 'composer-2.5', cost: 3, tokens: 300, inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
        // Legacy Cursor aggregate record — metadata casing varies in old
        // bundles, but it is still a duplicate and must not merge.
        { date: null, pathId: 'Cursor', origin: 'CURSOR', provider: 'cursor', model: 'composer-2.5', cost: 2, tokens: 300, inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ],
    };
    // pi-mode bundle: providerUsageRecords (pi session scanner) are the
    // AUTHORITATIVE when its token coverage is comparable; ccusage-daily
    // usageByModel wins when provider records cover only a subset (gpt-5.5).
    // A model absent from provider records (claude-user) gets usageByModel.
    const piBundle = {
      hostname: 'pi-box',
      since: '20260501',
      generatedAt: '2026-08-01T00:00:00Z',
      valueRun: { openrouter: 5 },
      usageByModel: {
        'gpt-5-5': { model: 'gpt-5.5', cost: 10, tokens: 1200, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', cost: 7, tokens: 900, inputTokens: 700, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        // A provider record with no usable price must not suppress a valid
        // ccusage fallback for the same model.
        'claude-future-9': { model: 'claude-future-9', cost: 7, tokens: 12000, inputTokens: 10000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      usageRecords: [],
      providerUsageRecords: [
        { date: '2026-05-01', pathId: 'openrouter', provider: 'openai-codex', model: 'gpt-5.5', cost: 3, tokens: 300, inputTokens: 250, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { date: '2026-05-01', pathId: 'claudemax', provider: 'claude', model: 'claude-future-9', cost: 0, tokens: 12000, inputTokens: 10000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ],
    };
    fs.writeFileSync(path.join(dir, 'ts-box.json'), JSON.stringify(tsBundle));
    fs.writeFileSync(path.join(dir, 'pi-box.json'), JSON.stringify(piBundle));

    const m = readMachineData(dir);
    // tokscale claude-opus-5 counted ONCE (20) — its own date-less record
    // (20 + 20 would be 40) is skipped.
    assert.equal(m.usageByModel['claude-opus-5'].cost, 20);
    // tokscale-graph dated claude-sonnet-5 counted ONCE (15 — set in
    // usageByModel? no: only claude-opus-5 is in this bundle's usageByModel, so
    // sonnet-5 must come through as absent — it's a main-scan record skipped
    // from merging, so it does NOT appear in usageByModel). Assert absent, since
    // a real graph bundle would set it in usageByModel too; skipping the merge
    // keeps it out here.
    assert.equal(m.usageByModel['claude-sonnet-5'], undefined);
    // Main Cursor usage remains at its original cost; legacy aggregate rows
    // are skipped in tokscale bundles.
    assert.equal(m.usageByModel['composer-2-5'].cost, 3);
    // pi-mode: the provider record covers only part of gpt-5.5's tokens, so
    // the more complete ccusage source wins rather than dropping that usage.
    assert.equal(m.usageByModel['gpt-5-5'].cost, 10);
    // pi-mode model ABSENT from provider records is gap-filled from usageByModel.
    assert.equal(m.usageByModel['claude-sonnet-4-6'].cost, 7);
    // An unpriced provider record does not hide valid usageByModel data.
    assert.equal(m.usageByModel['claude-future-9'].cost, 7);
    // Two distinct machines => valueRun merges additively across machines.
    assert.equal(m.valueRun.claudemax, 20);
    assert.equal(m.valueRun.openrouter, 5);
    assert.equal(m.valueRun.cursor, 3);
    // tokscale aggregate records (date null) go to pathModelUsage but NOT
    // pathUsageRecords (Strategy A needs dates). The dated graph record and
    // pi records do; the legacy Cursor duplicate is filtered entirely.
    // claude-sonnet-4-6 is usageByModel-only, so it appears in usageByModel
    // but not pathModelUsage.
    assert.equal(Object.keys(m.pathModelUsage).length, 5);
    assert.equal(m.pathModelUsage['cursor||composer-2.5'].cost, 3);
    assert.equal(m.pathUsageRecords.length, 3);
    const rpcIds = new Set(m.pathUsageRecords.map(r => r.pathId));
    assert.deepEqual([...rpcIds].sort(), ['claudemax', 'openrouter']);
    // tokscale per-path model breakdown keeps 20 for claudemax.
    assert.equal(m.pathModelUsage['claudemax||claude-opus-5'].cost, 20);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
