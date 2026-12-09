'use strict';

const { REVIEW_VERDICTS } = require('./track-record.js');

const ARMS = ['baseline', 'candidate'];
const SPLITS = ['development', 'holdout'];
const ATTEMPT_OUTCOMES = ['protocol-violation', 'no-artifact', 'invalid-artifact', 'unchecked', 'check-failed', 'check-passed'];
const DIGEST = /^[a-f0-9]{64}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ID = /^[a-z0-9][a-z0-9_-]{0,79}$/;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function metric(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000);
}

function measure(pairs, field) {
  // Use exactly the same cases for both arms. Never convert null into zero.
  const usable = pairs.filter(p => p.baseline[field] !== null && p.candidate[field] !== null);
  return {
    pairs: usable.length,
    baseline: usable.reduce((sum, p) => sum + p.baseline[field], 0),
    candidate: usable.reduce((sum, p) => sum + p.candidate[field], 0),
  };
}

function countAttempts(pairs, arm) {
  const counts = Object.fromEntries([...ATTEMPT_OUTCOMES, 'unknown'].map(outcome => [outcome, 0]));
  for (const pair of pairs) counts[pair[arm].attemptOutcome ?? 'unknown'] += 1;
  return counts;
}

function comparePairedEval(manifest, results, manifestSha256) {
  requireValue(manifest?.version === 1 && results?.version === 1, 'Expected version 1 manifest and results');
  requireValue(matches(manifestSha256, DIGEST) && results.manifestSha256 === manifestSha256,
    'Results do not match the frozen manifest SHA-256');
  requireValue(ARMS.every(a => matches(manifest.arms?.[a]?.configurationSha256, DIGEST)), 'Both arms need a configuration SHA-256');
  requireValue(manifest.arms.baseline.configurationSha256 !== manifest.arms.candidate.configurationSha256,
    'Baseline and candidate configurations must differ');
  requireValue(Array.isArray(manifest.cases) && manifest.cases.length >= 1 && manifest.cases.length <= 1000,
    'Expected 1 to 1000 frozen cases');
  requireValue(Array.isArray(results.runs) && results.runs.length <= manifest.cases.length * ARMS.length,
    'Expected at most two runs per case');
  const cases = new Map();
  for (const c of manifest.cases) {
    requireValue(matches(c?.id, ID) && !cases.has(c.id) && SPLITS.includes(c.split) && matches(c.baseCommit, COMMIT) &&
      matches(c.inputSha256, DIGEST) && matches(c.checkSha256, DIGEST),
    'Every case needs a unique id, valid split, full base commit, input SHA-256 and check SHA-256');
    cases.set(c.id, { id: c.id, split: c.split, baseline: null, candidate: null });
  }
  for (const run of results.runs) {
    const pair = cases.get(run?.caseId);
    requireValue(pair && ARMS.includes(run.arm), 'Run refers to an unknown case or arm');
    requireValue(!pair[run.arm], `Duplicate run: ${pair.id}/${run.arm}`);
    requireValue(REVIEW_VERDICTS.includes(run.verdict) && metric(run.recordedUsdMicros) && metric(run.reviewerSeconds),
      `Invalid verdict or measurement: ${pair.id}/${run.arm}`);
    requireValue(run.attemptOutcome == null || ATTEMPT_OUTCOMES.includes(run.attemptOutcome),
      `Invalid attempt outcome: ${pair.id}/${run.arm}`);
    pair[run.arm] = run;
  }
  const splits = {};
  for (const split of SPLITS) {
    const summary = { planned: 0, paired: 0, candidateWins: 0, baselineWins: 0, ties: 0,
      cleanAccepts: { baseline: 0, candidate: 0 }, missing: [], cases: [] };
    const complete = [];
    for (const pair of cases.values()) {
      if (pair.split !== split) continue;
      summary.planned += 1;
      if (!pair.baseline || !pair.candidate) {
        summary.missing.push({ id: pair.id, arms: ARMS.filter(a => !pair[a]) });
        continue;
      }
      complete.push(pair);
      for (const arm of ARMS) if (pair[arm].verdict === 'accepted') summary.cleanAccepts[arm] += 1;
      const delta = REVIEW_VERDICTS.indexOf(pair.baseline.verdict) - REVIEW_VERDICTS.indexOf(pair.candidate.verdict);
      const winner = delta > 0 ? 'candidate' : delta < 0 ? 'baseline' : null;
      if (winner) summary[`${winner}Wins`] += 1;
      else summary.ties += 1;
      summary.cases.push({ id: pair.id, baseline: pair.baseline.verdict, candidate: pair.candidate.verdict, winner,
        attemptOutcome: { baseline: pair.baseline.attemptOutcome ?? null, candidate: pair.candidate.attemptOutcome ?? null } });
    }
    summary.paired = complete.length;
    summary.attemptOutcomes = { baseline: countAttempts(complete, 'baseline'), candidate: countAttempts(complete, 'candidate') };
    summary.recordedUsdMicros = measure(complete, 'recordedUsdMicros');
    summary.reviewerSeconds = measure(complete, 'reviewerSeconds');
    splits[split] = summary;
  }
  return { manifestSha256, splits };
}

module.exports = { comparePairedEval };
