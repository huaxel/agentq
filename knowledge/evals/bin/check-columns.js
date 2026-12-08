'use strict';
/**
 * Deterministic oracle for schema drift. Required columns are fixed here on
 * purpose: the failing output names the missing column so the curator can
 * propose a specific diff instead of guessing.
 */

const fs = require('node:fs');

const REQUIRED = ['customer_id', 'region', 'mrr', 'as_of'];
const fixture = process.argv[2];

if (!fixture) {
  console.log('usage: check-columns.js <schema.json>');
  process.exit(2);
}

const schema = JSON.parse(fs.readFileSync(fixture, 'utf8'));
const columns = new Set(schema.columns || []);
const missing = REQUIRED.filter((name) => !columns.has(name));

if (missing.length > 0) {
  for (const name of missing) console.log('MISSING_COLUMN ' + name);
  process.exit(1);
}
console.log('OK required columns present: ' + REQUIRED.join(', '));
