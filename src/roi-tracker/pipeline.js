#!/usr/bin/env node
/**
 * Pipeline orchestrator — the composable core.
 *
 *   collect (usage)  ->  economics (Paths)  ->  score (Score v2)  ->  canonical JSON
 *
 * Emits ONE canonical JSON that any renderer (html, gsheets, ...) consumes.
 * Stages are pure modules (economics.js, score.js); this wires them and does I/O.
 *
 * Value run per path (list-$ of usage you ran) is read from data/value-run.json
 * if present ({ "<pathId>": <usd>, ... }); otherwise wallets default to
 * Eff. mult 1 until you wire the usage collector. See docs/data-pipeline.md.
 *
 * Usage:
 *   node src/pipeline.js               # writes data/roi-output.json
 *   node src/pipeline.js --stdout      # also prints canonical JSON to stdout
 */

const fs = require('fs');
const path = require('path');
const { buildEconomics } = require('./economics.js');
const { buildScores } = require('./score.js');
const { buildValues } = require('./values.js');
const { modelKey } = require('../lib/model-key.js');
const { tryReadJson } = require('../lib/load.js');
const { agentqHome, homeDataPath, homeLoad, homeLoadOptional, loadRequiredRoiConfig, loadRoiConfig } = require('../lib/home.js');
const { validateConfig, configWarnings } = require('../lib/validate-config.js');
const { underwaterAlerts, breakEven } = require('../lib/alerts.js');
const { date8, round2 } = require('./pipeline-util.js');
const {
  mergeUsageModel,
  addUsageTotals,
  normalizeUsageByModel,
  readMachineData,
  dateFilteredValueRun,
} = require('./pipeline-machine.js');
const {
  quotaWindowKind,
  quotaWindowMultiplier,
  preferredQuotaWindow,
  windowMonths,
  subMonths,
  buildRollup,
} = require('./pipeline-rollup.js');

const load = homeLoad;
const loadOptional = homeLoadOptional;

function run(configOverride) {
  // A missing user setup is the common first-run failure. Say which file is
  // missing and how to create it instead of printing the validator's list of
  // every key the method defaults would have supplied.
  const config = validateConfig(
    configOverride || loadRequiredRoiConfig(),
    'roi.config.json',
  );
  const inputs = load('data/benchmark-inputs.json').models;
  // A `models` entry the registry does not have covers nothing, which is a
  // warning (the registry can lag a new subscription) rather than a failure.
  for (const warning of configWarnings(config, inputs)) console.error(`  ⚠ ${warning}`);
  const pricing = loadOptional('data/pricing.json');
  const machine = readMachineData(undefined, { config, pricing });

  // Attach value run to each path, then derive economics + effMults.
  // Pass each path's own window (via startDate, falling back to the global
  // collection window) so economics normalises valueRun to monthly using the
  // SAME per-sub window buildRollup uses — otherwise a sub with a late
  // startDate gets diluted over the full collection window in economics.rows
  // (understating covered/roi) while the rollup, using the correct shorter
  // window, reports the opposite verdict for the same subscription.
  const globalMonths = windowMonths(machine.machines);
  const filteredPaths = [];
  const paths = config.paths.map(p => {
    const valueRun = machine.valueRun[p.id] ?? null;
    const filtered = dateFilteredValueRun(machine.usageRecords, machine.pathUsageRecords, machine.usageByModel, p, valueRun);
    if (filtered != null) filteredPaths.push(p.id);
    return { ...p, valueRun: filtered ?? valueRun, months: subMonths(p, globalMonths) };
  });
  if (filteredPaths.length) console.error(`  date-range valueRun applied for: ${filteredPaths.join(', ')}`);
  const { rows: economics, effMults } = buildEconomics(paths);

  // Attach app-reported quota (rate-limit windows) and a break-even hint
  // (what it'd take to flip an underwater wallet) per path.
  const quota = loadOptional('data/quota.json');
  for (const row of economics) {
    row.quota = quota?.paths?.[row.id] ?? null;
    row.breakEven = breakEven(row);
  }

  // Per-subscription rollup — the "is this sub worth it?" summary.
  const subscriptions = buildRollup(economics, machine.machines, machine.pathUsageRecords);

  // Score models against the personalized effMults.
  const scored = buildScores(inputs, config, effMults);

  // Values view (cost-blind PERF vs COST) — independent of paths/profiles.
  let values = [];
  try {
    const vrows = load('data/values-inputs.json');
    values = buildValues(vrows, config.costBlend)
      .map(v => ({ model: v.model, perf: v.perf, cost: v.cost, speed: v.speed }));
  } catch { /* values-inputs.json optional */ }

  // Live list pricing joined per model on the shared key; usage is the merged
  // per-machine total.
  const usageByModel = machine.usageByModel;

  // Trim to a renderer-friendly shape.
  // modelKey() is a join key, not a unique registry ID: two registry rows can
  // normalize together. Elect one owner per key (smallest full ID, code-unit
  // order) so a shared key's usage is attributed once. That tie-break is
  // accounting only — not a preference about which model is the real provider.
  const usageOwners = new Map();
  for (const row of scored) {
    const k = modelKey(row.model);
    const owner = usageOwners.get(k);
    if (!owner || row.model < owner.model) usageOwners.set(k, row);
  }
  const seenModelKeys = new Set(usageOwners.keys());
  const registeredKeys = new Set(seenModelKeys);
  const usageShape = u => ({ cost: round2(u.cost || 0), tokens: u.tokens, inputTokens: u.inputTokens || 0, outputTokens: u.outputTokens || 0, cacheReadTokens: u.cacheReadTokens || 0, cacheWriteTokens: u.cacheWriteTokens || 0 });
  // Resolve aliased pricing/usage keys (e.g. umans/* -> base model).
  const aliases = Object.entries(config.modelPriceAliases || {});
  function resolveKey(k) {
    const alias = aliases.find(([ak]) => ak.toLowerCase() === k.toLowerCase())?.[1];
    return alias || k;
  }
  // Direct benchmark matches own their usage. For the remaining keys, the
  // first alias to a registered target claims the normalized usage key.
  const usageAliasesByTarget = new Map();
  for (const [rawKey, target] of aliases) {
    const targetKey = target.toLowerCase();
    const aliasKey = modelKey(rawKey);
    if (!registeredKeys.has(targetKey) || seenModelKeys.has(aliasKey)) continue;
    seenModelKeys.add(aliasKey);
    const keys = usageAliasesByTarget.get(targetKey) || [];
    keys.push(aliasKey);
    usageAliasesByTarget.set(targetKey, keys);
  }
  const models = scored.map(r => {
    const k = modelKey(r.model);
    const pp = pricing?.models?.[resolveKey(k)];
    // Identity, not key equality: on a normalized-key collision only the
    // elected row may join this key's direct and aliased usage.
    const ownsUsage = usageOwners.get(k) === r;
    let u = ownsUsage ? usageByModel[k] : undefined;
    if (ownsUsage) {
      for (const aliasKey of usageAliasesByTarget.get(k) || []) {
        const aliasUsage = usageByModel[aliasKey];
        if (aliasUsage) u = u ? addUsageTotals({ ...u }, aliasUsage) : aliasUsage;
      }
    }
    return {
      model: r.model,
      registered: true,
      complete: r.complete,
      missingPartitions: r.complete
        ? []
        : ['agents', 'coding', 'general', 'scientific'].filter(p => r[p === 'scientific' ? 'sciRaw' : p + 'Raw'] == null),
      genIntel: r.genIntel,
      capTax: r.capTax ?? null,
      capHobby: r.capHobby ?? null,
      valTax: r.valTax ?? null,
      valHobby: r.valHobby ?? null,
      tierTax: r.tierTax ?? null,
      tierHobby: r.tierHobby ?? null,
      mtok: r.costBlend,             // blended list $/Mtok from the xlsx
      minCost: r.minCost ?? null,    // your effective $/Mtok via cheapest path
      bestPath: r.bestPath ?? '',   // display label, for people
      bestPathId: r.bestPathId ?? '', // quota path id, for joins
      speed: r.raw.speed ?? null,
      // "all my info" join: list price across sources + what you actually spent
      list: {
        xlsx: r.costBlend,
        openrouter: pp?.openrouter?.blend ?? null,
        opencode: pp?.opencode?.blend ?? null,
      },
      usage: u ? usageShape(u) : null,
    };
  });

  // Keep usage outside the benchmark registry visible. The keys already
  // joined above must not generate another usage row via a pricing alias.
  for (const [k, u] of Object.entries(usageByModel)) {
    if (seenModelKeys.has(k)) continue;
    const pp = pricing?.models?.[resolveKey(k)];
    models.push({
      model: u.model || k,
      registered: false,
      complete: false,
      genIntel: null,
      capTax: null,
      capHobby: null,
      valTax: null,
      valHobby: null,
      tierTax: null,
      tierHobby: null,
      mtok: null,
      minCost: null,
      bestPath: '',
      bestPathId: '',
      speed: null,
      list: {
        xlsx: null,
        openrouter: pp?.openrouter?.blend ?? null,
        opencode: pp?.opencode?.blend ?? null,
      },
      usage: usageShape(u),
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    profiles: Object.keys(config.profiles),
    unscorable: unscorableModels(config),
    coverage: buildCoverage(models, config),
    subscriptions,
    economics,
    alerts: underwaterAlerts(economics, Object.fromEntries(subscriptions.subs.map(s => [s.id, s.roi]))),
    models,
    values,
    pricing: pricing ? { generatedAt: pricing.generatedAt, sources: pricing.sources } : null,
    usage: {
      machines: machine.machines,
      reconciliation: machine.reconciliation || null,
      total: Math.round(Object.values(usageByModel).reduce((s, u) => s + (u.cost || 0), 0) * 100) / 100,
    },
    // Per-path model breakdown from pi session provider records
    pathModelUsage: Object.values(machine.pathModelUsage || {})
      .map(e => ({ ...e, cost: round2(e.cost), tokens: Math.round(e.tokens) }))
      .sort((a, b) => b.cost - a.cost),
  };
}

// stale: no usage source was actually collected on `date` (e.g. the
// collectors failed or were skipped) — the totals for that day are
// yesterday's (or older) numbers wearing today's date. Recorded rather than
// hidden, so a poisoned "flat" day is distinguishable from a genuinely idle one.
function isStaleSnapshot(date, machines) {
  let freshestAt = -Infinity;
  for (const machine of machines || []) {
    const timestamp = Date.parse(machine.generatedAt || '');
    if (timestamp > freshestAt) freshestAt = timestamp;
  }
  return !Number.isFinite(freshestAt) || date8(freshestAt) !== date;
}

// Append today's compact snapshot (one per day, overwritten) and return the
// full trend series read back from disk — so the dashboard can chart spend/ROI
// over time while roi-output.json stays the single source the renderer reads.
function snapshotAndTrend(out) {
  const date = out.generatedAt.slice(0, 10);   // YYYY-MM-DD
  const stale = isStaleSnapshot(date, out.usage.machines);
  const snap = {
    date,
    generatedAt: out.generatedAt,
    totalSpend: out.usage.total,
    stale,
    paths: out.economics.map(p => ({ id: p.id, name: p.name, roi: p.roi, effMult: p.effMult, status: p.status })),
  };
  const dir = homeDataPath('snapshots');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(snap, null, 2) + '\n');
  } catch (e) {
    console.error(`  ⚠ snapshot write failed: ${e.message}`);
  }
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch { /* none */ }
  return files.map(file => tryReadJson(path.join(dir, file))).filter(Boolean);
}

// Usage models that are intentionally not scorable against the benchmark
// registry: config-registered placeholders (free tiers, synthetic rollups,
// unknown entries) or non-benchmarkable `model/free` aliases. Listed in the
// output so consumers can distinguish actionable registry gaps from expected
// unscored usage.
function unscorableModels(config = loadRoiConfig()) {
  const placeholders = new Set();
  for (const m of config.unscorableModels || []) {
    placeholders.add(modelKey(m));
  }
  placeholders.add(modelKey('unknown'));
  placeholders.add(modelKey('<synthetic>'));
  return [...placeholders];
}

// How much of the observed usage is actually ranked. Placeholder/free-tier
// names are excluded from the actionable count — they are expected noise.
function buildCoverage(models, config) {
  const unscored = models.filter(m => !m.registered && m.usage);
  const ignore = new Set(unscorableModels(config));
  const actionable = unscored.filter(m => !ignore.has(modelKey(m.model)));
  return {
    scored: models.filter(m => m.registered && m.complete).length,
    unscored: unscored.length,
    unscoredActionable: actionable.length,
    unscoredSpend: round2(actionable.reduce((s, m) => s + (m.usage?.cost || 0), 0)),
    incomplete: models.filter(m => m.registered && !m.complete).length,
  };
}

// Complete models with no list price score with minCost 0 and outrank
// everything on value. Prices are not part of `complete` (a local-only model
// is legitimately free at margin), so flag them loudly instead of silently
// ranking them as free.
function findFreeScoredModels(models) {
  return (models || []).filter(m => m.complete && (m.mtok == null || m.mtok === 0));
}

function runWithTrend() {
  const out = run();
  out.trend = snapshotAndTrend(out);
  return out;
}

function main() {
  const out = runWithTrend();
  const outPath = homeDataPath('roi-output.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.error(`wrote ${path.relative(agentqHome(), outPath)} — ${out.models.length} models, ${out.economics.length} paths`);
  if (out.alerts.length) {
    console.error(`  ⚠ ${out.alerts.length} wallet(s) UNDERWATER: ${out.alerts.map(a => a.name).join(', ')}`);
  }
  const incomplete = out.models.filter(m => m.registered !== false && !m.complete);
  if (incomplete.length) {
    const detail = incomplete.map(m => {
      const missing = (m.missingPartitions || []).join('/');
      return missing ? `${m.model} (missing: ${missing})` : m.model;
    }).join(', ');
    console.error(`  ⚠ ${incomplete.length} registered model(s) incomplete (skipped in dashboard): ${detail}`);
  }
  const unregistered = out.models.filter(m => m.registered === false && m.usage);
  if (unregistered.length) {
    const ignore = new Set(out.unscorable);
    const actionable = unregistered.filter(m => !ignore.has(modelKey(m.model)));
    const covered = unregistered.length - actionable.length;
    if (actionable.length) {
      console.error(`  ⚠ ${actionable.length} usage model(s) not in benchmark registry (kept in exports, not scored): ${actionable.map(m => m.model).join(', ')}`);
    }
    if (covered) {
      console.error(`  ℹ ${covered} usage model(s) are unregistered placeholders/free tiers (kept in exports, not scored)`);
    }
  }
  const missingPricing = out.models.filter(m => m.complete && m.list.openrouter == null && m.list.opencode == null);
  if (missingPricing.length) {
    console.error(`  ⚠ ${missingPricing.length} active model(s) missing live list prices (no OpenRouter/OpenCode entry): ${missingPricing.map(m => m.model).join(', ')}`);
  }
  const freeScored = findFreeScoredModels(out.models);
  if (freeScored.length) {
    console.error(`  ⚠ ${freeScored.length} complete model(s) have no list price (scored as FREE — add prices to data/benchmark-inputs.json): ${freeScored.map(m => m.model).join(', ')}`);
  }
  if (process.argv.includes('--stdout')) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

if (require.main === module) main();
module.exports = {
  run,
  isStaleSnapshot,
  runWithTrend,
  buildRollup,
  readMachineData,
  mergeUsageModel,
  normalizeUsageByModel,
  windowMonths,
  subMonths,
  quotaWindowKind,
  quotaWindowMultiplier,
  unscorableModels,
  buildCoverage,
  findFreeScoredModels,
  preferredQuotaWindow,
};
