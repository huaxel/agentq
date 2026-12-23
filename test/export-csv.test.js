'use strict';
/**
 * Unit tests for export-csv.js and the ccusage-adapter parse helper it uses.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');

const { parseCcusageJson } = require('../src/roi-tracker/ccusage-adapter.js');
const { aggregateRecords } = require('../src/roi-tracker/collect/usage.js');
const { classifyFromRecords, typeToClass, attributePath, summarizeAttribution, csvLine, readDailySources } = require('../src/roi-tracker/export-csv.js');

test('parseCcusageJson reads daily model breakdowns with cacheCreationTokens', () => {
  const json = {
    daily: [{
      date: '20260628',
      metadata: { agents: ['pi'] },
      modelBreakdowns: [
        { modelName: 'claude-opus-4-8', inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheCreationTokens: 1, cost: 2.5 },
      ],
    }],
  };
  const recs = parseCcusageJson(json);
  assert.equal(recs.length, 1);
  assert.deepEqual(recs[0], {
    date: '20260628', model: 'claude-opus-4-8', agent: 'pi',
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 1, cost: 2.5,
  });
});

test('parseCcusageJson ignores synthetic unknown rollups', () => {
  const recs = parseCcusageJson({
    daily: [{ date: '20260628', modelBreakdowns: [{ modelName: 'unknown' }] }],
  });
  assert.equal(recs.length, 0);
});

test('classifier uses actual agent records before falling back to bestPath', () => {
  const config = {
    paths: [{ id: 'openrouter', name: 'OpenRouter', type: 'Metered' }],
    agentPathMap: { pi: 'openrouter' },
  };
  assert.equal(typeToClass('Metered'), 'metered');
  // Records win over bestPath.
  assert.equal(classifyFromRecords(config, [{ agent: 'pi' }], { bestPath: '' }, { Local: 'local' }), 'metered');
  // Falls back to the recorded label when the row carries no id and no records speak.
  assert.equal(classifyFromRecords(config, [], { bestPath: 'OpenRouter' }, { OpenRouter: 'openrouter' }), 'metered');
  // Unknown when nothing matches.
  assert.equal(classifyFromRecords(config, [], { bestPath: '' }, {}), 'unknown');
});

test('the recorded path id outranks any label, stale or renamed', () => {
  // Two paths, and a label map that would send "Atlas Max" to the wrong one: the
  // setup may rename a path (or reuse a name), so a name cannot identify it.
  const config = {
    paths: [
      { id: 'claudemax', name: 'Atlas Max', type: 'Wallet' },
      { id: 'openrouter', name: 'OpenRouter', type: 'Metered' },
    ],
    agentPathMap: {},
  };
  const staleMap = { 'Atlas Max': 'openrouter', ClaudeMax: 'openrouter' };

  // With the id on the row, the stale map never runs.
  assert.equal(classifyFromRecords(config, [], { bestPathId: 'claudemax', bestPath: 'Atlas Max' }, staleMap), 'sub');
  // Without the id (an export written before it), the label still resolves.
  assert.equal(classifyFromRecords(config, [], { bestPath: 'Atlas Max' }, { 'Atlas Max': 'claudemax' }), 'sub');
  // A renamed path is the case the label can never win: the id is the only truth.
  assert.equal(classifyFromRecords(config, [], { bestPathId: 'claudemax', bestPath: 'Something Else' }, { 'Something Else': 'openrouter' }), 'sub');
});

test('attributePath prefers model/provider clues before agent fallback', () => {
  const config = {
    paths: [
      { id: 'openrouter', name: 'OpenRouter', type: 'Metered' },
      { id: 'firepass', name: 'Firepass', type: 'Wallet' },
      { id: 'umans', name: 'Umans', type: 'Wallet' },
    ],
    providerPathMap: { fireworks: 'firepass', umans: 'umans', 'cline-pass': 'openrouter' },
    agentPathMap: { pi: 'openrouter' },
    modelPathPatterns: { kilo: [{ match: 'accounts/fireworks/', path: 'firepass' }] },
  };

  assert.deepEqual(attributePath(config, '[pi] accounts/fireworks/routers/kimi-k2p6-turbo', 'pi'), {
    pathId: 'firepass',
    source: 'model-pattern:any:accounts/fireworks/',
  });
  assert.deepEqual(attributePath(config, '[pi] umans-glm-5.2', 'pi'), {
    pathId: 'umans',
    source: 'provider:umans',
  });
  assert.deepEqual(attributePath(config, '[pi] cline-pass/deepseek-v4-flash', 'pi'), {
    pathId: 'openrouter',
    source: 'provider:cline-pass',
  });
});

test('summarizeAttribution reports mixed path token breakdowns', () => {
  const config = {
    paths: [
      { id: 'openrouter', name: 'OpenRouter', type: 'Metered' },
      { id: 'firepass', name: 'Firepass', type: 'Wallet' },
    ],
    providerPathMap: { fireworks: 'firepass' },
    agentPathMap: { pi: 'openrouter' },
    modelPathPatterns: {},
  };
  const summary = summarizeAttribution(config, [
    { model: '[pi] accounts/fireworks/routers/kimi-k2p6-turbo', agent: 'pi', inputTokens: 10 },
    { model: '[pi] deepseek-v4-flash', agent: 'pi', inputTokens: 5, cacheReadTokens: 5 },
  ], 'kimi-k2p6');
  assert.equal(summary.pathId, 'mixed');
  assert.equal(summary.pathName, 'Mixed');
  assert.equal(summary.breakdown, 'firepass:10;openrouter:10');
});

test('aggregateRecords keeps token-type breakdowns', () => {
  const { models, total } = aggregateRecords([
    { date: '20260628', model: 'anthropic/claude-opus-4-8', inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 1, cost: 2 },
    { date: '20260629', model: 'anthropic/claude-opus-4-8', inputTokens: 20, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 1 },
  ]);
  assert.equal(total, 3);
  const k = models['claude-opus-4-8'];
  assert.equal(k.tokens, 136);
  assert.equal(k.inputTokens, 30);
  assert.equal(k.outputTokens, 5);
  assert.equal(k.cacheReadTokens, 100);
  assert.equal(k.cacheWriteTokens, 1);
  assert.equal(k.days, 2);
});

test('csvLine neutralizes formula-leading values so unquoting cannot execute them', () => {
  for (const dangerous of ['=SUM(A1:A2)', '+1+1', '-1+1', '@SUM(A1)']) {
    const line = csvLine([dangerous, 'safe']);
    const [first] = line.split(',');
    const unquoted = first.startsWith('"') ? first.slice(1, -1).replace(/""/g, '"') : first;
    assert.ok(!/^[=+\-@]/.test(unquoted), `"${unquoted}" still starts with a formula trigger`);
    assert.ok(unquoted.startsWith(`'${dangerous}`), `expected a leading-quote prefix, got "${unquoted}"`);
  }
});

test('csvLine still quotes fields containing commas/quotes/newlines', () => {
  assert.equal(csvLine(['a,b']), '"a,b"');
  assert.equal(csvLine(['say "hi"']), '"say ""hi"""');
  assert.equal(csvLine(['plain']), 'plain');
  assert.equal(csvLine([null]), '');
});

test('readDailySources rejects invalid bundle numbers before exporting', (t) => {
  const { join } = require('node:path');
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'csv-invalid-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, 'bad-host.json'), JSON.stringify({
    usageRecords: [{ date: '2026-06-28', model: 'test-model', cost: 'not-a-number' }],
  }));
  assert.throws(() => readDailySources([], {}, dir), /bad-host\.json: usageRecords contains a non-finite numeric field/);
});

test('readDailySources treats absent and empty usage-imports directories as no imports', (t) => {
  const { join } = require('node:path');
  const parent = fs.mkdtempSync(join(os.tmpdir(), 'csv-discovery-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const absent = join(parent, 'absent');
  const empty = join(parent, 'empty');
  fs.mkdirSync(empty);

  for (const dir of [absent, empty]) {
    const out = readDailySources([], {}, dir);
    assert.deepEqual(out.rows, []);
  }
});

test('readDailySources reports a usage-imports path that is not a directory', (t) => {
  const { join } = require('node:path');
  const parent = fs.mkdtempSync(join(os.tmpdir(), 'csv-discovery-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const notDirectory = join(parent, 'not-a-directory');
  fs.writeFileSync(notDirectory, 'not a directory');

  assert.throws(() => readDailySources([], {}, notDirectory), (error) => {
    assert.match(error.message, /not-a-directory/);
    assert.equal(error.cause?.code, 'ENOTDIR');
    return true;
  });
});

test('readDailySources does not duplicate covered Claude provider rows in pathRows', () => {
  const dir = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'csv-imports-'));
  try {
    fs.writeFileSync(require('node:path').join(dir, 'host.json'), JSON.stringify({
      usageRecords: [
        { date: '2026-06-28', model: 'claude-opus-5', agent: 'claude', cost: 12, inputTokens: 10 },
        // Provider covers only part of this model/date, so usage wins.
        { date: '2026-06-28', model: 'gpt-5.5', agent: 'claude', cost: 10, inputTokens: 100 },
        // This low-cost stub must not be added alongside its provider row.
        { date: '2026-06-29', model: 'claude-sonnet-5', agent: 'claude', cost: 0, inputTokens: 1 },
      ],
      providerUsageRecords: [
        { date: '2026-06-28', model: 'claude-opus-5', provider: 'claude', pathId: 'claudemax', cost: 8, inputTokens: 10 },
        { date: '2026-06-28', model: 'gpt-5.5', provider: 'openai-codex', pathId: 'codex', cost: 5, inputTokens: 50 },
        { date: '2026-06-29', model: 'claude-sonnet-5', provider: 'claude', pathId: 'claudemax', cost: 4, inputTokens: 100 },
        // Aggregate-only row is suppressed because this model has dated data.
        { date: null, model: 'claude-opus-5', provider: 'claude', pathId: 'claudemax', cost: 8, inputTokens: 10 },
        // Aggregate-only model remains available as a fallback path row.
        { date: null, model: 'claude-opus-4-8', provider: 'claude', pathId: 'claudemax', cost: 7, tokens: 25, inputTokens: 20 },
      ],
    }));
    const config = {
      paths: [{ id: 'claudemax', name: 'Claude Max', type: 'Wallet' }],
      providerPathMap: { claude: 'claudemax' },
      agentPathMap: { claude: 'claudemax' },
      modelPathPatterns: {},
    };
    const out = readDailySources([], config, dir);
    assert.equal(out.pathRows.length, 4);
    // Full provider coverage wins for opus-5; partial coverage leaves the
    // ccusage row; the stub is replaced by provider; aggregate-only opus-4-8
    // remains as a fallback row.
    assert.deepEqual(out.pathRows.map(r => [r.model, r.cost, r.provider]).sort(), [
      ['claude-opus-4-8', 7, 'claude'],
      ['claude-opus-5', 8, 'claude'],
      ['claude-sonnet-5', 4, 'claude'],
      ['gpt-5.5', 10, ''],
    ]);
    const aggregate = out.pathRows.find(r => r.model === 'claude-opus-4-8');
    assert.equal(aggregate.host, 'host.json');
    assert.equal(aggregate.tokens, 25);
    assert.equal(aggregate.pathSource, 'provider:claude');
    assert.ok(out.records.some(r => r.model === 'claude-opus-4-8'));
    assert.deepEqual(out.rows.map(r => [r.model, r.cost]).sort(), [
      ['claude-opus-5', 8],
      ['claude-sonnet-5', 4],
      ['gpt-5.5', 10],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
