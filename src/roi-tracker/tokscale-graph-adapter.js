/**
 * tokscale graph adapter — per-DAY provider attribution.
 *
 * The base tokscale adapter uses `tokscale --json --group-by client,provider,model`
 * which AGGREGATES over the whole date range (no per-day `date`). That's why the
 * aggregate path can't feed Strategy A date-filtering or `usageRecords`.
 *
 * tokscale `graph --json` is different: it exports the contribution-graph data
 * with per-DAY records carrying client/provider/model/token/cost. This is the
 * same shape ccusage `daily` provides, PLUS the `provider` field ccusage's
 * modelBreakdowns drop. So this adapter unlocks the full pipeline (dated
 * usageByModel, dated providerRecords → Strategy A, dated usageRecords → CSV).
 *
 * entry shape (verified 4.9.0 `graph --json`):
 *   contributions: [ { date, totals, intensity, tokenBreakdown, clients, activeTimeMs } ]
 *   clients: [ { client, modelId, providerId, tokens:{input,output,cacheRead,cacheWrite,reasoning}, cost, messages } ]
 */
const { runTokscaleJsonAsync } = require('../lib/tokscale-runner.js');
const { toTokscaleDate, normalizeTokscaleRecord } = require('./tokscale-adapter.js');

/**
 * @param {string} [since]  YYYYMMDD or YYYY-MM-DD lower bound (inclusive).
 * @param {object} [opts]   { clients?: string[] }
 * @returns {string[]} CLI args for `tokscale graph`.
 */
function graphArgs(since, opts = {}) {
  // NOTE: `graph` does NOT accept the top-level --json flag (it always emits
  // JSON); passing it makes tokscale error with "unexpected argument '--json'".
  const args = ['graph', '--no-spinner'];
  if (since) args.push('--since', toTokscaleDate(since));
  const clients = opts.clients;
  if (clients && clients.length) args.push('--client', clients.join(','));
  return args;
}

/**
 * Parse an already-loaded `tokscale graph --json` object into dated records.
 * @param {object} json
 * @returns {Array<{date, client, provider, model, modelKey, inputTokens,
 *   outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
 *   messageCount, cost}>}
 */
function parseGraphJson(json) {
  const records = [];
  const days = Array.isArray(json?.contributions) ? json.contributions : [];
  for (const day of days) {
    const date = day.date;
    if (!date) continue;
    const clients = Array.isArray(day.clients) ? day.clients : [];
    for (const e of clients) {
      if (!e || typeof e.modelId !== 'string' || !e.modelId) continue;
      records.push({
        date,
        ...normalizeTokscaleRecord({
          client: e.client,
          provider: e.providerId,
          model: e.modelId,
          tokens: e.tokens,
          messageCount: e.messages,
          cost: e.cost,
        }),
      });
    }
  }
  return records;
}

/**
 * Read dated rows. The collector computes totals after applying price overrides.
 */
async function getTokscaleGraphAsync(since, opts = {}) {
  let json;
  try {
    json = await runTokscaleJsonAsync(graphArgs(since, opts));
  } catch (err) {
    return { available: false, records: [], error: err.message };
  }
  return { available: true, records: parseGraphJson(json) };
}

module.exports = { getTokscaleGraphAsync, parseGraphJson, graphArgs };
