'use strict';

/**
 * Snapshot: the one adapter interfaces (MCP, CLI, HTTP) call.
 *
 * It owns path resolution and file layout so no interface re-implements them,
 * and it never throws on *missing* data: an absent quota or ROI file degrades
 * to unknown capacity / unscored catalog, which routing then reports as
 * explicit rejections. Malformed JSON is a different case — an unreadable
 * snapshot is a real mistake, so it is surfaced as an error (same convention
 * as lib/quota-resolver.js).
 *
 * The Artificial Analysis snapshot is the one exception: it is optional
 * enrichment for estimates only, so a missing OR malformed file simply
 * disables estimates (never throws). Nothing routing decides depends on it
 * alone.
 */

const fs = require('node:fs');
const path = require('node:path');

const { buildCatalog, loadRunnables } = require('./catalog.js');
const { capacityFor, readCapacity } = require('./capacity.js');
const { buildCalibration } = require('./aa-estimate.js');
const { pathGaps } = require('./path-gaps.js');
const { recommend: rankAndRecommend } = require('./routing.js');
const { trackRecordPolicy } = require('./track-record.js');
const { mixIndex, parseCsv } = require('./token-mix.js');
const { agentqHome, loadRoiConfig } = require('@juanbenjumea/roi-tracker/lib/home.js');
const { coverageProblems } = require('@juanbenjumea/roi-tracker/lib/path-coverage.js');
const { quotaPathId } = require('@juanbenjumea/roi-tracker/lib/subscriptions.js');

/**
 * @typedef {object} SnapshotOptions
 * @property {string} [home] agentq home; defaults to AGENTQ_HOME (@juanbenjumea/roi-tracker/lib/home.js).
 * @property {string} [quotaPath] Overrides AGENTQ_QUOTA and the home default.
 * @property {string} [roiOutputPath] Overrides AGENTQ_ROI_OUTPUT and the home default.
 * @property {string} [runnablesPath]
 * @property {string} [roiConfigPath] Overrides AGENTQ_ROI_CONFIG and the merged home config (subscription dates).
 * @property {string} [aaSnapshotPath] Overrides AGENTQ_AA_SNAPSHOT and the <home>/data/aa-snapshot*.json default.
 * @property {string} [registryPath] Benchmark registry used to pin AA slugs (calibration only).
 * @property {string} [mixPath] Overrides AGENTQ_MIX_CSV and <home>/data/ccagg-by-model-path.csv.
 * @property {number} [threshold] Capacity headroom threshold (default 85).
 * @property {number} [now] Inject the clock (tests, replays).
 */

/**
 * @typedef {object} RecommendArgs
 * @property {string} [tier]
 * @property {number} [threshold]
 * @property {number} [minIntelligence]
 * @property {boolean} [allowUnknownCapacity]
 * @property {boolean} [allowUnscored]
 * @property {boolean} [excludeDataSharing] Reject choices whose path price entry says the
 *   provider may retain prompts (private work).
 * @property {Map<string, { state: 'healthy'|'degraded', consecutive: number, lastFailureAt: string|null, reason: string|null }>} [pathHealth]
 *   Per-path infrastructure-failure verdicts (src/core/path-health.js).
 *   Degraded choices sort after every healthy choice but stay eligible.
 * @property {Map<string, Map<string, any>>|null} [trackRecords]
 *   Outcome-review records keyed by model key, then tier
 *   (src/core/track-record.js). Supplied by the interface, exactly like
 *   `pathHealth`: src/queue/track-records.js reads the queue and a missing
 *   database or table yields no records rather than an error.
 * @property {{ minReviews?: number, minLowerBound?: number }} [trackRecordPolicy]
 *   Thresholds that let a record unlock an unscored model. Defaults to the
 *   `trackRecord` key of the effective ROI config.
 */

/**
 * Every runtime path comes from the agentq home, never from the checkout. An
 * explicit option wins over the file's environment variable, which wins over
 * the home default.
 *
 * `roiConfigPath` stays null when neither an option nor AGENTQ_ROI_CONFIG is
 * set: the effective config is then the method defaults merged with
 * `<home>/config/roi.config.json`, which is what getCatalog reads.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {{ home: string, quotaPath: string, roiOutputPath: string, runnablesPath: string, roiConfigPath: string|null, aaSnapshotPath: string, registryPath: string, mixPath: string, now: number|undefined }}
 */
function resolvePaths(opts = {}) {
  const home = opts.home ? path.resolve(opts.home) : agentqHome();
  return {
    home,
    quotaPath: opts.quotaPath ?? process.env.AGENTQ_QUOTA ?? path.join(home, 'data', 'quota.json'),
    roiOutputPath: opts.roiOutputPath ?? process.env.AGENTQ_ROI_OUTPUT ?? path.join(home, 'data', 'roi-output.json'),
    runnablesPath: opts.runnablesPath ?? path.join(home, 'config', 'runnables.json'),
    roiConfigPath: opts.roiConfigPath ?? process.env.AGENTQ_ROI_CONFIG ?? null,
    aaSnapshotPath: opts.aaSnapshotPath ?? process.env.AGENTQ_AA_SNAPSHOT ?? defaultAaSnapshotPath(home),
    registryPath: opts.registryPath ?? process.env.AGENTQ_BENCHMARK_INPUTS ?? path.join(home, 'data', 'benchmark-inputs.json'),
    mixPath: opts.mixPath ?? process.env.AGENTQ_MIX_CSV ?? path.join(home, 'data', 'ccagg-by-model-path.csv'),
    now: opts.now,
  };
}

/**
 * `aa-sync` writes the Free catalog here; there is no other tier.
 *
 * @param {string} home
 * @returns {string}
 */
function defaultAaSnapshotPath(home) {
  return path.join(home, 'data', 'aa-snapshot.json');
}

/**
 * @param {string} file
 * @param {string} label
 * @returns {any|null} null when the file does not exist.
 */
function readJsonIfExists(file, label, { optional = false } = {}) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // `optional` data only enriches the catalog; a corrupt copy must not take
    // the whole snapshot down with it.
    if (optional) return null;
    throw new Error(`snapshot: cannot read ${label} at ${file}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * The effective ROI config for resolved paths. Throws when it cannot be read:
 * a missing explicit file is null, a missing home file means the defaults.
 *
 * @param {ReturnType<typeof resolvePaths>} paths
 * @returns {Record<string, any>|null}
 */
function loadRoiConfigFrom(paths) {
  return paths.roiConfigPath ? readJsonIfExists(paths.roiConfigPath, 'ROI config') : loadRoiConfig({ home: paths.home });
}

/**
 * The effective ROI config as `{ config, error }`.
 *
 * The two consumers disagree about a malformed setup: the catalog must fail
 * (its prices and subscriptions would silently degrade), while capacity must
 * keep working without one (`quotaWindows` is optional tuning). Capturing the
 * outcome instead of throwing lets one read serve both.
 *
 * @param {ReturnType<typeof resolvePaths>} paths
 * @returns {{ config: Record<string, any>|null, error: Error|null }}
 */
function readRoiConfig(paths) {
  try {
    return { config: loadRoiConfigFrom(paths), error: null };
  } catch (error) {
    return { config: null, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/**
 * The inputs a decision shares, read once per call: one clock, the runnable
 * universe and the setup that funds it. Builders take these references and only
 * read them. Nothing is kept between calls, so a file changed on disk is picked
 * up by the next decision.
 *
 * The clock is read here rather than in each builder, so the subscription and
 * pricing windows a catalog judges and the capacity verdicts a decision ranks
 * are the same instant even when the caller injects no `now`.
 *
 * The runnables load lazily because the builders disagree about what to read
 * first: a catalog needs them before its scoreboard, while capacity reports a
 * malformed quota snapshot before a malformed runnables list. The cache is
 * per-call, so a decision still opens the file once.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {{
 *   paths: ReturnType<typeof resolvePaths>,
 *   now: number,
 *   runnables: () => import('./catalog.js').Runnable[],
 *   roiConfig: { config: Record<string, any>|null, error: Error|null },
 * }}
 */
function readSnapshotInputs(opts = {}) {
  const paths = resolvePaths(opts);
  /** @type {import('./catalog.js').Runnable[]|null} */
  let loadedRunnables = null;
  return {
    paths,
    now: paths.now ?? Date.now(),
    roiConfig: readRoiConfig(paths),
    runnables() {
      loadedRunnables ??= loadRunnables(paths.runnablesPath);
      return loadedRunnables;
    },
  };
}

/**
 * @param {{ roiConfig: { config: Record<string, any>|null, error: Error|null } }} inputs
 * @returns {Record<string, any>|null}
 */
function effectiveRoiConfig(inputs) {
  if (inputs.roiConfig.error) throw inputs.roiConfig.error;
  return inputs.roiConfig.config;
}

/**
 * Observed per-(model, path) token totals, or an empty index.
 *
 * The mix only refines a price, so a missing or unreadable file is not an
 * error: `mixFor` then falls back to the model-wide rows, then to the global
 * `costBlend`. Parsing never throws, and a file that yields no usable rows is
 * the same as no file.
 *
 * @param {string} file
 * @returns {ReturnType<typeof mixIndex>}
 */
function loadMixIndex(file) {
  if (!fs.existsSync(file)) return mixIndex([]);
  try {
    return mixIndex(parseCsv(fs.readFileSync(file, 'utf8')));
  } catch {
    return mixIndex([]);
  }
}

/**
 * The catalog for already-read inputs. A missing ROI export leaves every entry
 * unscored rather than failing the call.
 *
 * @param {ReturnType<typeof readSnapshotInputs>} inputs
 * @returns {import('./catalog.js').CatalogEntry[]}
 */
function catalogFrom(inputs) {
  const { paths } = inputs;
  const runnables = inputs.runnables();
  const roi = readJsonIfExists(paths.roiOutputPath, 'ROI output');
  const roiModels = roi && Array.isArray(roi.models) ? roi.models : [];
  // Resolved after the ROI export is read, so a malformed export is still the
  // error a caller sees first when both it and the config are broken.
  const roiConfig = effectiveRoiConfig(inputs);
  // A missing roi.config leaves every path unconfigured (rejected), never
  // unchecked: subscriptions are what make a runnable routable at all. With no
  // explicit path the effective config is the method defaults merged with the
  // user's setup, so the AA price blend comes from the same place.
  const subscriptions = roiConfig && Array.isArray(roiConfig.paths) ? roiConfig.paths : [];
  // The AA price blend is the ROI pipeline's own costBlend, read from the same
  // config the pipeline uses, so an estimated model is priced identically.
  const costBlend = roiConfig && roiConfig.costBlend && typeof roiConfig.costBlend === 'object'
    ? roiConfig.costBlend : null;
  const { aaSnapshot, calibration, registryRows } = loadAaEstimates({
    roiModels,
    aaSnapshotPath: paths.aaSnapshotPath,
    registryPath: paths.registryPath,
  });
  return buildCatalog({
    runnables,
    roiModels,
    subscriptions,
    now: inputs.now,
    aaSnapshot,
    calibration,
    registryRows,
    costBlend,
    mixIndex: loadMixIndex(paths.mixPath),
  });
}

/**
 * Runnable universe joined with ROI scores.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {import('./catalog.js').CatalogEntry[]}
 */
function getCatalog(opts = {}) {
  return catalogFrom(readSnapshotInputs(opts));
}

/**
 * Read the optional AA snapshot and fit the estimate calibration.
 *
 * Never throws: a missing or malformed snapshot, or a missing registry, only
 * disables estimates. The registry is used solely to pin an AA slug for a
 * model whose slug differs from its key; without it, calibration falls back to
 * exact key matching.
 *
 * @param {{ roiModels: Array<Record<string, any>>, aaSnapshotPath: string, registryPath: string }} input
 * @returns {{ aaSnapshot: { models?: Array<Record<string, any>> }|null, calibration: (import('./aa-estimate.js').Calibration & { pairs: number, skipped: any[] })|{ disabled: string }|null, registryRows: Array<Record<string, any>> }}
 */
function loadAaEstimates({ roiModels, aaSnapshotPath, registryPath }) {
  const aaSnapshot = readJsonIfExists(aaSnapshotPath, 'AA snapshot', { optional: true });
  if (!aaSnapshot || !Array.isArray(aaSnapshot.models)) return { aaSnapshot: null, calibration: null, registryRows: [] };
  const registry = readJsonIfExists(registryPath, 'benchmark registry', { optional: true });
  const registryRows = registry && Array.isArray(registry.models) ? registry.models : [];
  return { aaSnapshot, calibration: buildCalibration({ roiModels, registryRows, snapshot: aaSnapshot }), registryRows };
}

/**
 * Per-path window-combine mode from `config.paths[].quotaWindows`.
 *
 * The keys are the ids `data/quota.json` is keyed by. The collector writes
 * `paths[config.providerPathMap[provider]]`, and a config path entry funds that
 * id through `sourcePath` when it declares one, its `id` otherwise — the shared
 * funding rule (@juanbenjumea/roi-tracker/lib/subscriptions.js `quotaPathId`). So the key is
 * `sourcePath ?? id`, not always `id`.
 *
 * Only entries that declare the key are listed; absent means `all`, which is
 * also what every path gets when the config cannot be read. That keeps an alias
 * entry (same quota path, no `quotaWindows`) from resetting an explicit `"any"`
 * declared by the entry that funds the same quota path.
 *
 * @param {Record<string, any>|null} roiConfig effective config, or null when it could not be read
 * @returns {Map<string, 'all'|'any'>}
 */
function quotaWindowCombine(roiConfig) {
  /** @type {Map<string, 'all'|'any'>} */
  const combine = new Map();
  const paths = roiConfig && Array.isArray(roiConfig.paths) ? roiConfig.paths : [];
  for (const pathEntry of paths) {
    if (!pathEntry || typeof pathEntry.id !== 'string') continue;
    const mode = pathEntry.quotaWindows;
    if (mode !== 'all' && mode !== 'any') continue;
    const pathId = quotaPathId(pathEntry);
    if (pathId !== null && !combine.has(pathId)) combine.set(pathId, mode);
  }
  return combine;
}

/**
 * Capacity for already-read inputs: the quota snapshot, the window-combine
 * modes, then an explicit unknown entry for every runnable path the snapshot
 * does not mention.
 *
 * @param {ReturnType<typeof readSnapshotInputs>} inputs
 * @param {{ threshold?: number }} [opts]
 * @returns {Map<string, import('./capacity.js').CapacityEntry>}
 */
function capacityFrom(inputs, opts = {}) {
  const { paths } = inputs;
  const quota = readJsonIfExists(paths.quotaPath, 'quota snapshot');
  const capacity = readCapacity(quota, {
    now: inputs.now,
    threshold: opts.threshold,
    // A config that could not be read leaves every path on the `all` default,
    // the same safe answer as no config at all.
    windowCombine: quotaWindowCombine(inputs.roiConfig.config),
  });
  // Read after the quota snapshot, so a standalone query reports a malformed
  // quota before a malformed runnables list.
  for (const runnable of inputs.runnables()) {
    if (!capacity.has(runnable.path)) capacity.set(runnable.path, capacityFor(capacity, runnable.path));
  }
  return capacity;
}

/**
 * Capacity keyed by path, including an explicit unknown entry for every
 * runnable path the snapshot does not mention.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {Map<string, import('./capacity.js').CapacityEntry>}
 */
function loadCapacity(opts = {}) {
  return capacityFrom(readSnapshotInputs(opts), opts);
}

/**
 * Capacity as an array, so callers see gaps instead of guessing whether a
 * path was omitted or simply has no data.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {import('./capacity.js').CapacityEntry[]}
 */
function getCapacity(opts = {}) {
  return [...loadCapacity(opts).values()];
}

/**
 * Rank the catalog against current capacity. Reads the shared inputs once, so
 * one decision sees one copy of the runnables, one clock and one setup.
 *
 * @param {SnapshotOptions & RecommendArgs} [args]
 * @returns {{ options: ReturnType<typeof import('./shortlist.js').shortlist>, default: import('./routing.js').RankedChoice|null, choices: import('./routing.js').RankedChoice[], rejected: import('./routing.js').RankedChoice[], policy: { floor: number, order: string[] } }}
 */
function recommend(args = {}) {
  const inputs = readSnapshotInputs(args);
  return rankAndRecommend({
    catalog: catalogFrom(inputs),
    capacity: capacityFrom(inputs, args),
    tier: args.tier,
    minIntelligence: args.minIntelligence,
    allowUnknownCapacity: args.allowUnknownCapacity,
    allowUnscored: args.allowUnscored,
    excludeDataSharing: args.excludeDataSharing,
    pathHealth: args.pathHealth,
    trackRecords: args.trackRecords,
    // The policy comes from the config already read; the catalog above has
    // already surfaced a config that could not be read.
    trackRecordPolicy: args.trackRecordPolicy ?? trackRecordPolicy(inputs.roiConfig.config),
  });
}

/**
 * The effective ROI config, for the routing policy it carries. A missing setup
 * is not an error here: the method defaults alone are a valid config, and the
 * policy falls back to its constants.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {Record<string, any>|null}
 */
function loadRoiConfigFor(opts = {}) {
  return loadRoiConfigFrom(resolvePaths(opts));
}

/**
 * The thresholds that let a track record unlock an unscored model, read from
 * the effective config's `trackRecord` key (defaults in @juanbenjumea/roi-tracker/config/defaults/roi.json).
 *
 * @param {SnapshotOptions} [opts]
 * @returns {{ minReviews: number, minLowerBound: number }}
 */
function getTrackRecordPolicy(opts = {}) {
  return trackRecordPolicy(loadRoiConfigFor(opts));
}

/**
 * Price-table gaps per quota path: priced models with no runnable there, and
 * runnables with no price entry (src/core/path-gaps.js).
 *
 * Read-only and advisory: it reports what the setup and the price table
 * disagree about, and changes neither.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {{ paths: import('./path-gaps.js').GapPath[] }}
 */
function getPathGaps(opts = {}) {
  const { home, runnablesPath, roiConfigPath, mixPath, now } = resolvePaths(opts);
  const roiConfig = roiConfigPath ? readJsonIfExists(roiConfigPath, 'ROI config') : loadRoiConfig({ home });
  const subscriptions = roiConfig && Array.isArray(roiConfig.paths) ? roiConfig.paths : [];
  const costBlend = roiConfig && roiConfig.costBlend && typeof roiConfig.costBlend === 'object'
    ? roiConfig.costBlend : null;
  return pathGaps({
    subscriptions,
    runnables: loadRunnables(runnablesPath),
    mixIndex: loadMixIndex(mixPath),
    costBlend,
    now: now ?? Date.now(),
  });
}

/**
 * Runnables whose configured path does not cover their model, as
 * `runnable <id>: path <path> does not cover <modelKey>` strings.
 *
 * Coverage is declared by `config.paths[].models` (@juanbenjumea/roi-tracker/lib/path-coverage.js).
 * Routing would offer a model the subscription does not serve, so the CLI warns
 * on it; roi-tracker's `npm run verify` fails on it. Core stays silent: the reporting is the
 * interface's job, and a warning here would fire for every caller.
 *
 * @param {SnapshotOptions} [opts]
 * @returns {string[]} problems (empty when every runnable is covered)
 */
function coverageIssues(opts = {}) {
  const { home, runnablesPath, roiConfigPath } = resolvePaths(opts);
  const runnables = loadRunnables(runnablesPath);
  const roiConfig = roiConfigPath ? readJsonIfExists(roiConfigPath, 'ROI config') : loadRoiConfig({ home });
  if (!roiConfig) return [];
  return coverageProblems(roiConfig, { runnables });
}

module.exports = {
  resolvePaths,
  defaultAaSnapshotPath,
  loadAaEstimates,
  loadMixIndex,
  getCatalog,
  getCapacity,
  getPathGaps,
  getTrackRecordPolicy,
  recommend,
  coverageIssues,
};
