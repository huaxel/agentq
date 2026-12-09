// Reads a full current `pick --json` response. Never queries the queue or a provider.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { degradedMarkers } from '../src/core/routing.js';

const currentOrder = ['effectiveCostPerMTok asc', 'resetsAt asc', 'trackRecord desc', 'intelligence desc', 'id asc'];
const time = s => Number.isFinite(Date.parse(s)) ? Date.parse(s) : Infinity;
export function compareDefault(pick) {
  assert.deepEqual(pick.policy?.order, currentOrder, 'expected the review-aware ordering');
  assert.ok(Array.isArray(pick.choices), 'need full choices from pick --json, not the shortlist');
  const [first] = pick.choices;
  assert.ok(first ? pick.default?.id === first.id : pick.default === null, 'inconsistent default');
  for (const c of pick.choices) {
    assert.ok(typeof c.id === 'string' && typeof c.path === 'string' && Array.isArray(c.reasons));
    assert.ok(c.effectiveCostPerMTok === null || Number.isFinite(c.effectiveCostPerMTok));
    assert.ok(c.intelligence === null || Number.isFinite(c.intelligence));
    assert.ok(c.resetsAt === null || typeof c.resetsAt === 'string');
  }
  if (!first) return {outcome:'no-eligible-model', eligible:0, tiedAtDefault:0, baseline:null, candidate:null};
  // Earlier ordering (f6762c7) and current ordering agree on these three keys.
  // Only peers in this group could beat the observed default in either arm.
  const degraded = new Set(degradedMarkers(pick.choices).map(row => row.path));
  const peers = pick.choices.filter(c => degraded.has(c.path) === degraded.has(first.path)
    && c.effectiveCostPerMTok === first.effectiveCostPerMTok && time(c.resetsAt) === time(first.resetsAt));
  const best = peers.reduce((a, b) => {
    const x = a.intelligence ?? -Infinity, y = b.intelligence ?? -Infinity;
    return y > x || (y === x && b.id < a.id) ? b : a;
  });
  return {outcome:best.id === first.id ? 'same' : 'different', eligible:pick.choices.length,
    tiedAtDefault:peers.length, baseline:best.id, candidate:first.id};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw Error('usage: node experiments/routing-disagreement.mjs PICK.json');
    console.log(JSON.stringify(compareDefault(JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
