'use strict';
/**
 * Eval runner — frozen cases per artifact, pass-k semantics.
 *
 * Knowledge correctness is a reliability claim, so a case passes only when
 * every one of its `runs` repetitions passes. One good attempt out of five is
 * not knowledge, it is luck.
 *
 * Oracles are a property of the case, not of the runner:
 *   deterministic  exit code, output contains/excludes/regex
 *   expert         recorded here as `manual: true`, human verdict required
 *   judge          recorded as `judge: <name>`, needs calibration and drift
 *                  monitoring, and must never gate autonomous curation
 */

const { spawnSync } = require('node:child_process');

function runOnce(testCase, cwd, timeoutMs) {
  const expectExit = Number.isInteger(testCase.expect_exit) ? testCase.expect_exit : 0;
  const result = spawnSync(testCase.command, {
    shell: true,
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const output = (result.stdout || '') + (result.stderr || '');
  const problems = [];
  if (result.error) problems.push('could not run: ' + result.error.message);
  if (result.status !== expectExit) {
    problems.push('exit ' + result.status + ' != expected ' + expectExit);
  }
  for (const needle of testCase.contains || []) {
    if (!output.includes(needle)) problems.push('missing ' + JSON.stringify(needle));
  }
  for (const needle of testCase.not_contains || []) {
    if (output.includes(needle)) problems.push('unexpected ' + JSON.stringify(needle));
  }
  if (testCase.regex && !new RegExp(testCase.regex).test(output)) {
    problems.push('regex did not match: ' + JSON.stringify(testCase.regex));
  }
  return { ok: problems.length === 0, problems, output: output.slice(-600) };
}

function runCase(testCase, cwd, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || 120000;
  const runs = Number.isInteger(testCase.runs) ? testCase.runs : 1;
  if (testCase.manual || testCase.judge) {
    return { id: testCase.id, ok: null, skipped: 'manual: expert verdict required', runs: 0 };
  }
  if (testCase.runs !== undefined && (!Number.isSafeInteger(testCase.runs) || runs < 1)) {
    return { id: testCase.id, ok: false, runs: 0, problems: ['runs must be a positive integer'] };
  }
  for (let i = 1; i <= runs; i += 1) {
    const attempt = runOnce(testCase, cwd, timeoutMs);
    if (!attempt.ok) {
      return { id: testCase.id, ok: false, runs, failedRun: i, problems: attempt.problems, output: attempt.output };
    }
  }
  return { id: testCase.id, ok: true, runs };
}

/** Run cases for one artifact, or for every skill plus anything that has cases. */
function runEvals(store, cases, filter, options) {
  let ids;
  if (filter) {
    ids = [filter];
  } else {
    const skills = [...store.artifacts.values()]
      .filter((artifact) => artifact.kind === 'skill')
      .map((artifact) => artifact.id);
    ids = [...new Set([...skills, ...cases.keys()])].sort();
  }
  const results = [];
  for (const id of ids) {
    const list = cases.get(id) || [];
    if (list.length === 0) {
      results.push({ artifact: id, ok: null, reason: 'no frozen cases', cases: [] });
      continue;
    }
    const caseResults = list.map((testCase) => runCase(testCase, store.root, options));
    const failed = caseResults.filter((r) => r.ok === false).length;
    const skipped = caseResults.filter((r) => r.ok === null).length;
    results.push({
      artifact: id,
      ok: failed === 0,
      passed: caseResults.length - failed - skipped,
      failed,
      skipped,
      cases: caseResults,
    });
  }
  return results;
}

function summarize(results) {
  const failed = results.filter((r) => r.ok === false);
  return {
    ok: failed.length === 0,
    artifacts: results.length,
    failed: failed.map((r) => r.artifact),
    unguarded: results.filter((r) => r.ok === null).map((r) => r.artifact),
  };
}

module.exports = { runCase, runEvals, summarize };
