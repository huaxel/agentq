import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { recommend } from '../src/core/routing.js';
import { compareDefault } from '../experiments/routing-disagreement.mjs';

// Optional reference control: point at routing.js in a trusted, unpacked
// f6762c7 tree to run that implementation on exactly the same synthetic inputs.
const previous = process.env.AGENTQ_TEST_REFERENCE_ROUTER
  ? createRequire(import.meta.url)(process.env.AGENTQ_TEST_REFERENCE_ROUTER).recommend : null;
const record = {n:20, accepted:20, withFixes:0, rejected:0, rate:1, lowerBound:0.83};
test('removing the ordering term keeps review-unlocked models and stronger routing keys', () => {
  const seen = new Set();
  for (const cost of [0.5, 1, 2, null]) for (const intelligence of [null, 50, 60]) {
    for (const reset of [null, '2026-11-01T10:00:00Z', '2026-11-01T12:00:00+02:00']) {
      for (const degraded of [false, true]) {
        const inputs = {
          catalog:[{id:'a', path:'p', intelligence:55, costPerMTok:1}, {id:'b', modelKey:'b', path:'q', intelligence, costPerMTok:cost}],
          capacity:new Map([['p', {state:'available', resetsAt:'2026-11-01T10:00:00Z'}], ['q', {state:'available', resetsAt:reset}]]),
          pathHealth:new Map(degraded ? [['q', {state:'degraded', reason:'fixture'}]] : []),
          trackRecords:new Map([['b', new Map([['medium', record]])]]), tier:'medium',
        };
        const current = recommend(inputs);
        const result = compareDefault(current);
        assert.equal(result.eligible, 2);
        const tied = !degraded && cost === 1 && reset !== null;
        const oldB = !degraded && (cost === 0.5 || (tied && intelligence === 60));
        assert.equal(result.baseline, oldB ? 'b' : 'a');
        assert.equal(result.candidate, (!degraded && cost === 0.5) || tied ? 'b' : 'a');
        if (previous) assert.equal(result.baseline, previous(inputs).default.id);
        seen.add(result.outcome);
      }
    }
  }
  assert.deepEqual(seen, new Set(['same', 'different']));
});
test('distinguishes no eligible model from agreement and refuses compact responses', () => {
  const none = recommend({});
  assert.equal(compareDefault(none).outcome, 'no-eligible-model');
  assert.throws(() => compareDefault({...none, choices:undefined}), /full choices/);
});
