'use strict';

const fs = require('node:fs');
const { readJson } = require('../lib/load.js');

function listUsageBundles(dir) {
  try { return fs.readdirSync(dir).filter(file => file.endsWith('.json')); }
  catch { return []; }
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

module.exports = { listUsageBundles, readUsageBundle, hasBundleUsage };
