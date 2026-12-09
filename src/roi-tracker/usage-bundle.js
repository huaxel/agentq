'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson } = require('../lib/load.js');

// A missing or never-created imports directory is normal: single-machine setups
// fall back to legacy local files. A directory that exists but cannot be
// enumerated is a discovery failure and must not look like "no imports".
function listUsageBundles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`could not list usage bundles in ${dir}: ${err.message}`, { cause: err });
  }
  return entries.filter(file => file.endsWith('.json'));
}

function readUsageBundle(fullPath) {
  const bundle = readJson(fullPath);
  const error = bundleShapeError(bundle);
  if (error) throw new Error(`invalid usage bundle ${fullPath}: ${error}`);
  return bundle;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasInvalidUsageNumbers(record) {
  return ['cost', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    .some(field => record[field] != null && !Number.isFinite(record[field]));
}

function bundleShapeError(bundle) {
  if (!isPlainObject(bundle)) return 'bundle must contain a JSON object';
  const { valueRun, usageByModel } = bundle;
  if (valueRun != null && !isPlainObject(valueRun)) return 'valueRun must be an object';
  if (Object.values(valueRun ?? {}).some(value => !Number.isFinite(value))) return 'valueRun must contain only finite numbers';
  if (usageByModel != null && !isPlainObject(usageByModel)) return 'usageByModel must be an object';
  for (const row of Object.values(usageByModel ?? {})) {
    if (!isPlainObject(row)) return 'usageByModel must contain only objects';
    if (hasInvalidUsageNumbers(row)) return 'usageByModel contains a non-finite numeric field';
  }
  for (const field of ['usageRecords', 'providerUsageRecords']) {
    const records = bundle[field] ?? [];
    if (!Array.isArray(records)) return `${field} must be an array`;
    for (const record of records) {
      if (!isPlainObject(record)) return `${field} must contain only objects`;
      if (typeof record.model !== 'string' || !record.model) return `${field} contains a record without a model`;
      if (hasInvalidUsageNumbers(record)) return `${field} contains a non-finite numeric field`;
    }
  }
  return null;
}

// Zero-cost rows still represent usage; require records, not positive spend.
function hasBundleUsage(bundle) {
  return Boolean(bundle.usageRecords?.length || bundle.providerUsageRecords?.length ||
    Object.keys(bundle.usageByModel ?? {}).length || Object.keys(bundle.valueRun ?? {}).length);
}

/** Permission bits of the file we are about to replace, or null for a new one. */
function existingTargetMode(fullPath) {
  let stat;
  try { stat = fs.lstatSync(fullPath); }
  catch (err) {
    // A missing target is the only case we create fresh: the staged file then
    // keeps the umask-dependent mode writeFileSync would have used.
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile()) throw new Error(`refusing to replace non-regular usage bundle ${fullPath}`);
  return stat.mode & 0o7777;
}

/**
 * Publish a bundle atomically: a reader sees either the previous complete
 * bundle or the new complete one, never a half-written file. Staging happens in
 * a sibling directory so the rename stays inside one filesystem, and the
 * temporary name never ends in `.json` so listUsageBundles ignores it.
 *
 * Validation runs before anything touches the disk, so a rejected candidate
 * cannot damage the bundle already on disk.
 *
 * This is atomic visibility, not durability: last successful rename wins and
 * nothing here survives a power loss.
 */
function writeUsageBundle(fullPath, bundle) {
  const error = bundleShapeError(bundle);
  if (error) throw new Error(`invalid usage bundle ${fullPath}: ${error}`);
  if (!hasBundleUsage(bundle)) throw new Error(`refusing to publish an empty usage bundle ${fullPath}`);

  const payload = `${JSON.stringify(bundle, null, 2)}\n`;
  const staging = fs.mkdtempSync(path.join(path.dirname(fullPath), '.usage-bundle-'));
  try {
    const staged = path.join(staging, 'bundle');
    fs.writeFileSync(staged, payload);
    const mode = existingTargetMode(fullPath);
    if (mode !== null) fs.chmodSync(staged, mode);
    fs.renameSync(staged, fullPath);
  } finally {
    // Cleanup must never turn a published bundle into a reported failure.
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { listUsageBundles, readUsageBundle, hasBundleUsage, writeUsageBundle };
