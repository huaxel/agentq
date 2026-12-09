/**
 * tokscale adapter
 *
 * Reads token usage via the `tokscale` CLI (JSON output) and normalizes it
 * into per-model-per-provider records. Unlike ccusage's modelBreakdowns —
 * which drop the provider field entirely (the reason pi-session-scanner.js
 * exists) — tokscale reports `provider` per entry, so this is the provider-
 * attribution source and a second opinion on per-model spend.
 *
 * IMPORTANT: tokscale `--json` aggregates over the whole date range — there
 * is NO per-day `date` field (the TUI has a Daily view, the CLI JSON doesn't).
 * That means these records cannot feed `days` counting (usage.js) or the
 * per-date value-run strategies (pipeline dateFilteredValueRun). Keep ccusage
 * for daily-granular numbers; use this for provider/aggregate views and diffs.
 *
 * tokscale entry shape (verified 4.9.0):
 *   { client, mergedClients, model, provider, input, output, cacheRead,
 *     cacheWrite, reasoning, messageCount, cost, performance }
 */

const { runTokscaleJson, runTokscaleJsonAsync } = require('../lib/tokscale-runner.js');
const { modelKey } = require('../lib/model-key.js');
const { normalizeSinceDate } = require('../lib/since.js');
const { addTokenCounts } = require('./usage-tokens.js');

// tokscale accepts YYYY-MM-DD (and we verified it); normalize from the repo's
// dash-free convention (20260501) to the dash form.
function toTokscaleDate(since) {
  const input = String(since);
  let clean;
  try {
    clean = normalizeSinceDate(input);
  } catch {
    throw new Error(`Invalid date for tokscale --since: "${input}"`);
  }
  return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
}

function tokscaleArgs(since, opts = {}) {
  const groupBy = opts.groupBy || 'client,provider,model';
  const args = ['--json', '--no-spinner', '--group-by', groupBy];
  if (since) args.push('--since', toTokscaleDate(since));
  const clients = opts.clients;
  if (clients && clients.length) args.push('--client', clients.join(','));
  return args;
}

// Aggregate entries and graph clients differ on the wire, but share this
// normalized shape. Only the graph parser adds a date.
function normalizeTokscaleRecord({ client, provider, model, tokens, messageCount, cost }) {
  return {
    client: client || 'unknown',
    provider: provider || 'unknown',
    model,
    modelKey: modelKey(model),
    inputTokens: tokens?.input || 0,
    outputTokens: tokens?.output || 0,
    cacheReadTokens: tokens?.cacheRead || 0,
    cacheWriteTokens: tokens?.cacheWrite || 0,
    reasoningTokens: tokens?.reasoning || 0,
    messageCount: messageCount || 0,
    cost: cost || 0,
  };
}

/**
 * Parse an already-loaded tokscale JSON object into normalized records.
 * @param {object} json  from `tokscale --json` (groupBy client,provider,model)
 * @returns {Array<{client, provider, model, modelKey, inputTokens, outputTokens,
 *   cacheReadTokens, cacheWriteTokens, reasoningTokens, messageCount, cost}>}
 */
function parseTokscaleJson(json) {
  const entries = Array.isArray(json?.entries) ? json.entries : [];
  const records = [];
  for (const e of entries) {
    if (!e || typeof e.model !== 'string' || !e.model) continue;
    records.push(normalizeTokscaleRecord({ ...e, tokens: e }));
  }
  return records;
}

/**
 * Aggregate records per model (providers merged) and for the whole report.
 */
function aggregateRecords(records) {
  const models = {};
  const totals = {
    cost: 0, tokens: 0, messages: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  };
  for (const r of records) {
    // Prefer the record's own modelKey (parseTokscaleJson sets it); fall back to
    // re-deriving so callers can pass raw/synthetic records without the field.
    const key = r.modelKey || modelKey(r.model);
    const m = (models[key] ??= {
      model: r.model,
      providers: new Set(),
      cost: 0,
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      messageCount: 0,
    });
    m.providers.add(r.provider);
    const cost = r.cost || 0;
    const messages = r.messageCount || 0;
    m.cost += cost;
    m.messageCount += messages;
    addTokenCounts(m, r);
    totals.cost += cost;
    totals.messages += messages;
    totals.reasoningTokens += r.reasoningTokens || 0;
    addTokenCounts(totals, r);
  }
  for (const m of Object.values(models)) {
    m.providers = [...m.providers].sort();
    m.cost = Math.round(m.cost * 100) / 100;
  }
  totals.cost = Math.round(totals.cost * 100) / 100;
  return { models, totals };
}

/**
 * Diff tokscale aggregate vs ccusage's usage-by-model.
 *
 * ccusage's stored object keys are not reliably modelKey-normalized (the
 * machine bundle may key by raw model string, e.g. "[pi] gpt-5.5" or
 * "kimi-k2p5"), so both sides are re-keyed through modelKey() from their
 * `model` field before comparing. Same model served by different providers
 * sums into one comparison row.
 *
 * @param {Object} tokscaleModels  from aggregateRecords(models)
 * @param {Object} ccusageModels   data/usage-by-model.json `models` map
 * @returns {{ccusageTotal: number, tokscaleTotal: number, pctDiff: number|null,
 *   modelsOnlyInCcusage: string[], modelsOnlyInTokscale: string[],
 *   perModel: Object<string, {ccusageCost, tokscaleCost, pctDiff, ccusageTokens, tokscaleTokens}>}}
 */
function diffUsage(tokscaleModels, ccusageModels) {
  const perModel = {};
  const tsKeys = new Set(Object.keys(tokscaleModels || {}));
  let ccusageTotal = 0;
  let tokscaleTotal = 0;

  // Re-key ccusage entries through modelKey(model) for apples-to-apples keys.
  const ccNormalized = {};
  for (const v of Object.values(ccusageModels || {})) {
    if (!v || typeof v.model !== 'string' || !v.model) continue;
    const k = modelKey(v.model);
    const e = (ccNormalized[k] ??= { cost: 0, tokens: 0 });
    e.cost += v.cost || 0;
    e.tokens += v.tokens || 0;
  }

  const ccKeys = new Set(Object.keys(ccNormalized));
  for (const [k, v] of Object.entries(ccNormalized)) {
    ccusageTotal += v.cost;
    const tv = tokscaleModels?.[k];
    const tc = tv?.cost ?? 0;
    perModel[k] = {
      ccusageCost: Math.round(v.cost * 100) / 100,
      tokscaleCost: Math.round(tc * 100) / 100,
      pctDiff: v.cost > 0 ? Math.round(((tc - v.cost) / v.cost) * 1000) / 10 : null,
      ccusageTokens: v.tokens,
      tokscaleTokens: tv?.tokens ?? 0,
    };
  }
  for (const [k, v] of Object.entries(tokscaleModels || {})) {
    tokscaleTotal += v.cost || 0;
    if (!perModel[k]) {
      perModel[k] = {
        ccusageCost: 0,
        tokscaleCost: Math.round((v.cost || 0) * 100) / 100,
        pctDiff: null,
        ccusageTokens: 0,
        tokscaleTokens: v.tokens || 0,
      };
    }
  }
  const onlyCc = [...ccKeys].filter(k => !tsKeys.has(k)).sort();
  const onlyTs = [...tsKeys].filter(k => !ccKeys.has(k)).sort();
  return {
    ccusageTotal: Math.round(ccusageTotal * 100) / 100,
    tokscaleTotal: Math.round(tokscaleTotal * 100) / 100,
    pctDiff: ccusageTotal > 0 ? Math.round(((tokscaleTotal - ccusageTotal) / ccusageTotal) * 1000) / 10 : null,
    modelsOnlyInCcusage: onlyCc,
    modelsOnlyInTokscale: onlyTs,
    perModel,
  };
}

/**
 * @param {string} [since]  ISO date (YYYY-MM-DD) or YYYYMMDD lower bound.
 * @param {object} [opts]   { clients?: string[], groupBy?: string }
 * @returns {{ available: boolean, records: Array, models: Object, totals: Object, error?: string }}
 */
function getTokscaleUsage(since, opts = {}) {
  let json;
  try {
    json = runTokscaleJson(tokscaleArgs(since, opts));
  } catch (err) {
    return { available: false, records: [], models: {}, totals: {}, error: err.message };
  }
  const records = parseTokscaleJson(json);
  return { available: true, records, ...aggregateRecords(records) };
}

// Async consumers need records only: the machine collector reads Cursor rows
// directly, and value-run computes totals after applying price overrides.
async function getTokscaleRecords(since, opts = {}) {
  let json;
  try {
    json = await runTokscaleJsonAsync(tokscaleArgs(since, opts));
  } catch (err) {
    return { available: false, records: [], error: err.message };
  }
  return { available: true, records: parseTokscaleJson(json) };
}

module.exports = {
  getTokscaleUsage,
  getTokscaleRecords,
  parseTokscaleJson,
  normalizeTokscaleRecord,
  aggregateRecords,
  diffUsage,
  tokscaleArgs,
  toTokscaleDate,
};
