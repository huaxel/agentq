'use strict';

/**
 * Machine data — reading and normalizing per-host usage bundles. Owns the
 * authority/precedence rules that prevent double counting across sources.
 */

const { join } = require('node:path');
const { listUsageBundles, readUsageBundle } = require('./usage-bundle.js');
const { tokenCost } = require('./token-cost.js');
const { preferProviderUsage } = require('./usage-coverage.js');
const { tokensOf, addTokenCounts } = require('./usage-tokens.js');
const { modelKey } = require('../lib/model-key.js');
const { homeDataPath, homeLoad, homeLoadOptional, loadRoiConfig } = require('../lib/home.js');
const { round2 } = require('./pipeline-util.js');

const load = homeLoad;
const loadOptional = homeLoadOptional;

function isLegacyCursorAggregate(record, isTokscale) {
  const pathId = String(record?.pathId || '').toLowerCase();
  const origin = String(record?.origin || '').toLowerCase();
  return isTokscale && pathId === 'cursor' && !record?.date && origin !== 'tokscale';
}

// Usage is machine-local (ccusage reads each machine's own logs). To get an
// account-wide picture, each machine exports a per-host bundle into
// data/usage-imports/ (via `collect-machine`); this sums them. Each box has
// distinct session logs, so summing doesn't double-count. Falls back to the
// single-machine value-run.json / usage-by-model.json when no imports exist.
function mergeUsageModel(into, key, u) {
  const k = modelKey(key);
  const m = (into[k] ??= { model: u.model || key, cost: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  addUsageTotals(m, u);
}

// Accumulate raw; round only at the display boundary.
function addUsageTotals(target, row, cost = row.cost || 0) {
  target.cost += cost;
  addTokenCounts(target, row, row.tokens || 0);
  return target;
}

function normalizeUsageByModel(raw) {
  const usageByModel = {};
  for (const [k, u] of Object.entries(raw || {})) mergeUsageModel(usageByModel, k, u);
  return usageByModel;
}

function countRecordIds(target, records, seen) {
  for (const record of records) {
    if (typeof record.recordId !== 'string' || !record.recordId) {
      target.missing += 1;
      continue;
    }
    target.present += 1;
    if (seen.has(record.recordId)) target.duplicates += 1;
    seen.add(record.recordId);
  }
}

function incrementCount(target, key) {
  const safeKey = String(key);
  const value = (Object.hasOwn(target, safeKey) ? target[safeKey] : 0) + 1;
  Object.defineProperty(target, safeKey, { value, writable: true, enumerable: true, configurable: true });
}

function readMachineData(dir, { config, pricing = loadOptional('data/pricing.json') } = {}) {
  // Overridable so tests can point at a temp usage-imports dir; the default is
  // the one in AGENTQ_HOME.
  dir = dir || homeDataPath('usage-imports');
  const files = listUsageBundles(dir);

  if (!files.length) {
    const valueRunData = loadOptional('data/value-run.json');
    const usageData = loadOptional('data/usage-by-model.json');
    // No usage-imports bundles (single-machine setup) — still surface a
    // generatedAt so snapshotAndTrend can tell fresh data from stale.
    const generatedAt = [valueRunData?._meta?.generatedAt, usageData?.generatedAt].filter(Boolean).sort().pop() || null;
    return {
      valueRun: valueRunData || {},
      usageByModel: normalizeUsageByModel(usageData?.models),
      usageRecords: [],
      machines: generatedAt ? [{ host: 'local', since: null, generatedAt }] : [],
      reconciliation: {
        bundleCount: generatedAt ? 1 : 0,
        validBundleCount: generatedAt ? 1 : 0,
        skippedBundleCount: 0,
        source: generatedAt ? 'legacy-local-files' : 'none',
        usageModelRows: Object.keys(usageData?.models || {}).length,
        usageRecords: 0,
        providerRecords: 0,
        usageRecordIds: { present: 0, missing: 0, duplicates: 0 },
        providerRecordIds: { present: 0, missing: 0, duplicates: 0 },
        errors: [],
      },
    };
  }

  const valueRun = {}, usageByModel = {}, usageRecords = [], pathUsageRecords = [], machines = [];
  const reconciliation = {
    bundleCount: files.length,
    validBundleCount: 0,
    skippedBundleCount: 0,
    source: 'usage-imports',
    usageModelRows: 0,
    usageRecords: 0,
    providerRecords: 0,
    usageRecordIds: { present: 0, missing: 0, duplicates: 0 },
    providerRecordIds: { present: 0, missing: 0, duplicates: 0 },
    providerSources: {},
    schemaVersions: {},
    errors: [],
  };
  const seenUsageRecordIds = new Set();
  const seenProviderRecordIds = new Set();
  // Pricing for zero-cost providerUsageRecords
  const pricingModels = pricing?.models || {};
  const { modelPriceAliases = {}, priceOverrides = {} } = config ?? loadRoiConfig();
  const aliases = Object.entries(modelPriceAliases || {});
  function recomputeCost(usage) {
    // Exact-key overrides cover models not exposed by pricing feeds.
    const { model } = usage;
    const override = priceOverrides?.[model] || priceOverrides?.[model.toLowerCase()];
    if (override) return tokenCost(usage, override);
    for (const candidate of [model, model.replace(/^[^/]+\//, '')]) {
      const lower = candidate.toLowerCase();
      const dotted = lower.replace(/\./g, '-');
      const alias = aliases.find(([key]) => key.toLowerCase() === dotted || key.toLowerCase() === lower)?.[1];
      const pricing = pricingModels[alias || candidate];
      const price = pricing?.openrouter || pricing?.opencode;
      if (price) return tokenCost(usage, price);
    }
    return 0;
  }
  const pathModelUsage = {};
  for (const f of files) {
    let d;
    try {
      d = readUsageBundle(join(dir, f));
    } catch (err) {
      reconciliation.errors.push({ file: f, error: err.message });
      reconciliation.skippedBundleCount += 1;
      continue;
    }
    reconciliation.validBundleCount += 1;
    machines.push({ host: d.hostname || f, since: d.since || null, generatedAt: d.generatedAt || null });
    reconciliation.usageModelRows += Object.keys(d.usageByModel || {}).length;
    reconciliation.usageRecords += (d.usageRecords || []).length;
    reconciliation.providerRecords += (d.providerUsageRecords || []).length;
    countRecordIds(reconciliation.usageRecordIds, d.usageRecords || [], seenUsageRecordIds);
    countRecordIds(reconciliation.providerRecordIds, d.providerUsageRecords || [], seenProviderRecordIds);
    const providerSource = d.providerUsageSource || 'legacy';
    const schemaVersion = Number.isInteger(d.usageSchemaVersion) && d.usageSchemaVersion >= 0
      ? d.usageSchemaVersion
      : 0;
    incrementCount(reconciliation.schemaVersions, schemaVersion);
    incrementCount(reconciliation.providerSources, providerSource);
    for (const [k, v] of Object.entries(d.valueRun || {})) valueRun[k] = (valueRun[k] || 0) + v;
    for (const r of d.usageRecords || []) usageRecords.push({ date: r.date, model: r.model, cost: r.cost || 0 });

    // tokscale-mode bundles already carry the tokscale scan's per-model totals
    // in usageByModel (tokscale replaced ccusage daily as the single scan for
    // that machine), and its own provider records (origin 'tokscale') are the
    // SAME scan — merging them additively would double count. Older collectors
    // also appended a second aggregate Cursor scan with origin 'cursor'; the
    // main tokscale scan already includes the Cursor client, so discard those
    // legacy duplicates at import time.
    const isTokscale = d.providerUsageSource === 'tokscale';
    const providerRecords = (d.providerUsageRecords || [])
      .filter(record => !isLegacyCursorAggregate(record, isTokscale))
      .map(record => ({
        record,
        // Stale bundles can have zero-cost rows that current prices cover.
        cost: record.cost || recomputeCost(record),
      }));

    // Priced provider-records (pi/Claude scanners) are the AUTHORITATIVE
    // per-model cost for non-tokscale bundles: each session's logged cost or
    // a successful token-price recomputation. ccusage daily's usageByModel
    // (offline, under-priced for newer models) overlaps it for most models, so
    // adding both double-counts (kimi appeared in both). Unpriced provider
    // rows do not claim authority; their model remains eligible for ccusage
    // gap-fill.
    const providerCoverage = new Map();
    if (!isTokscale) {
      for (const { record: r, cost } of providerRecords) {
        if (cost <= 0) continue;
        const key = modelKey(r.model);
        let coverage = providerCoverage.get(key);
        if (!coverage) {
          coverage = { cost: 0, tokens: 0 };
          providerCoverage.set(key, coverage);
        }
        coverage.cost += cost;
        coverage.tokens += r.tokens || 0;
      }
    }

    const usageAuthorityKeys = new Set();
    for (const [k, u] of Object.entries(d.usageByModel || {})) {
      const key = modelKey(k);
      const coverage = providerCoverage.get(key);
      const preferProvider = preferProviderUsage({ cost: u.cost, tokens: u.tokens || tokensOf(u) }, coverage);
      if (!preferProvider && coverage?.cost > 0) usageAuthorityKeys.add(key);
      // Without competing provider coverage (including Tokscale), keep usage.
      if (!preferProvider || usageAuthorityKeys.has(key)) mergeUsageModel(usageByModel, k, u);
    }

    for (const { record: r, cost } of providerRecords) {
      // Skip date-less records for the per-date Strategy A path — a null date
      // would inflate totalAll while never matching totalDateRanged, silently
      // skewing the ratio. They still merge into per-model/per-path totals
      // below (tokscale provider records are date-less: no per-day JSON).
      // Date-range comparisons use the recorded cost, not today's prices.
      if (r.pathId && r.date) pathUsageRecords.push({ date: r.date, pathId: r.pathId, model: r.model, cost: r.cost || 0 });
      // Merge provider-level records into per-model totals (authoritative in
      // non-tokscale mode). For tokscale bundles, skip the scan's own records
      // (already in usageByModel); legacy Cursor duplicates were filtered above.
      const tsOwnRecord = isTokscale && r.origin === 'tokscale';
      const providerIsSuperseded = !isTokscale && usageAuthorityKeys.has(modelKey(r.model));
      if (!tsOwnRecord && !providerIsSuperseded) {
        mergeUsageModel(usageByModel, r.model, { ...r, cost });
      }
      // Path totals include records superseded in the model totals above.
      const key = r.pathId + '||' + r.model;
      const e = (pathModelUsage[key] ??= { pathId: r.pathId, model: r.model, cost: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, tokscale: false });
      addUsageTotals(e, r, cost);
      if (r.origin === 'tokscale') e.tokscale = true;
    }
  }
  // Re-price usageByModel entries that ccusage left at $0 or severely
  // undercounted. ccusage runs in offline mode by default and may not have
  // pricing for newer models (claude-sonnet-5, claude-opus-5). The pi scanner
  // prices its own records, but ccusage's usageByModel feeds model totals
  // too. We recompute from tokens whenever the per-million-token cost looks
  // unreasonably low (arbitrary threshold: < $0.10/Mtok for a model that
  // should cost >= $0.50/Mtok).
  const MIN_PLAUSIBLE_BLEND = 0.10;
  for (const u of Object.values(usageByModel)) {
    if (!u || !u.tokens || u.tokens < 10000) continue;
    const currentBlend = (u.cost || 0) / (u.tokens / 1_000_000);
    if (currentBlend >= MIN_PLAUSIBLE_BLEND) continue;
    // Recompute from the RAW model name (u.model, e.g. the slashed Fireworks
    // router path "accounts/fireworks/routers/kimi-k2p6-turbo"), not the
    // modelKey-normalized key — recomputeCost's priceOverride table is keyed
    // by the raw path, which modelKey() mangles into something that misses.
    const priced = recomputeCost(u);
    if (priced > u.cost) u.cost = Math.round(priced * 100) / 100;
  }
  // Supplement with fresh value-run.json for any paths the stale machine
  // imports missed (e.g. recently-added subscriptions like Helmcode/nan).
  // Existing keys from usage-imports take priority.
  const supplement = loadOptional('data/value-run.json');
  if (supplement) {
    for (const [k, v] of Object.entries(supplement)) {
      if (k === '_meta') continue;
      if (valueRun[k] == null && typeof v === 'number') valueRun[k] = v;
    }
  }
  // Upgrade valueRun from recomputed provider usage for any path where the
  // pi-session data tells a more complete story than the (possibly stale)
  // per-machine valueRun. This matters for providers like Helmcode/nan that
  // have no ccusage agent — the pi session scanner is the sole data source.
  // We only upgrade (never downgrade), so ccusage-heavy paths keep their data.
  // In tokscale-mode bundles the main tokscale records (origin 'tokscale') are
  // the SAME scan that already produced valueRun, so they must NOT participate
  // in the upgrade (would double count); only supplemental (e.g. cursor) records
  // may bump a path, and only in pi/non-tokscale bundles do main-scan records
  // upgrade at all.
  const pmuByPath = {};
  for (const e of Object.values(pathModelUsage)) {
    if (e.tokscale) continue; // already counted in valueRun for tokscale bundles
    pmuByPath[e.pathId] = (pmuByPath[e.pathId] || 0) + e.cost;
  }
  for (const [pathId, total] of Object.entries(pmuByPath)) {
    const cur = valueRun[pathId];
    if ((cur == null || total > cur) && total > 0) valueRun[pathId] = round2(total);
  }
  reconciliation.mergedModelRows = Object.keys(usageByModel).length;
  reconciliation.mergedPathModelRows = Object.keys(pathModelUsage).length;
  return { valueRun, usageByModel, usageRecords, pathUsageRecords, machines, pathModelUsage, reconciliation };
}

/**
 * Apply the fraction of recorded spend within [startDate, endDate) to the
 * path's authoritative value-run total. Use model prefixes only when provider
 * attribution is incomplete. Return null if no dated split can be computed.
 */
function dateFilteredValueRun(usageRecords, pathUsageRecords, usageByModel, path, valueRunTotal) {
  if (!path.startDate) return null;

  // filterStartDate overrides startDate for the filtering window, while
  // startDate continues to drive the duration (subMonths) calculation.
  const filterRaw = path.filterStartDate ? String(path.filterStartDate).replace(/-/g, '') : String(path.startDate).replace(/-/g, '');
  const endRaw = path.endDate ? String(path.endDate).replace(/-/g, '') : null;
  if (!/^\d{8}$/.test(filterRaw)) return null;
  if (endRaw && !/^\d{8}$/.test(endRaw)) return null;

  const startDate = `${filterRaw.slice(0, 4)}-${filterRaw.slice(4, 6)}-${filterRaw.slice(6, 8)}`;
  const endDate = endRaw
    ? `${endRaw.slice(0, 4)}-${endRaw.slice(4, 6)}-${endRaw.slice(6, 8)}`
    : null;

  // Reject placeholder dates: they sort after any ISO start date.
  function datedSpend(records, matches) {
    let total = 0;
    let inWindow = 0;
    for (const row of records) {
      if (typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(row.date) || !matches(row)) continue;
      const cost = row.cost || 0;
      total += cost;
      if (row.date >= startDate && (!endDate || row.date < endDate)) inWindow += cost;
    }
    return { total, inWindow };
  }

  const pathId = path.sourcePath || path.id;
  const provider = datedSpend(pathUsageRecords || [], row => row.pathId === pathId);
  const patterns = (path.costModels || []).map(p => p.toLowerCase());
  const matchesModel = model => {
    const key = String(model || '').toLowerCase();
    return patterns.some(pattern => key.startsWith(pattern));
  };
  const model = patterns.length
    ? datedSpend(usageRecords || [], row => matchesModel(row.model))
    : { total: 0, inWindow: 0 };

  // Prefer model dates when only a subset of usage has provider attribution.
  if (model.total > 0 && provider.total < model.total * 0.95) {
    const matchedTotal = valueRunTotal ?? Object.entries(usageByModel)
      .reduce((sum, [key, usage]) => sum + (matchesModel(key) ? usage?.cost || 0 : 0), 0);
    const reference = valueRunTotal ?? (matchedTotal || model.total);
    return round2(reference * (model.inWindow / model.total));
  }
  if (provider.total === 0) return null;
  return round2((valueRunTotal ?? provider.total) * (provider.inWindow / provider.total));
}

module.exports = {
  isLegacyCursorAggregate,
  mergeUsageModel,
  addUsageTotals,
  normalizeUsageByModel,
  readMachineData,
  dateFilteredValueRun,
};
