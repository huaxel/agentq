'use strict';
/**
 * Deterministic oracle for the revenue worked example.
 *
 * Annualises MRR and compares against the reported ARR. The EMEA override
 * switches to the 13-period fiscal basis, which is exactly the discriminator
 * the skill is supposed to apply. A skill that ignores it fails this check.
 */

const fs = require('node:fs');

const args = process.argv.slice(2);
const fixture = args[0];
const overrideAt = args.indexOf('--override');
const override = overrideAt >= 0 ? args[overrideAt + 1] : null;

if (!fixture) {
  console.log('usage: check-identity.js <fixture.json> [--override emea]');
  process.exit(2);
}

const data = JSON.parse(fs.readFileSync(fixture, 'utf8'));
const basis = override === 'emea' ? 13 : 12;
const annualised = data.mrr * basis;
const reported = data.arr_reported;
const drift = Math.abs(annualised - reported) / Math.max(1, reported);

if (override === 'emea') console.log('OVERRIDE APPLIED: 13-period fiscal basis');
if (drift > 0.005) {
  console.log('MISMATCH annualised=' + annualised + ' reported=' + reported + ' basis=' + basis);
  process.exit(1);
}
console.log('OK annualised=' + annualised + ' reported=' + reported + ' basis=' + basis);
