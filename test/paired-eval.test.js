'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { comparePairedEval } = require('../src/core/paired-eval.js');

const manifestPath = require.resolve('../examples/paired-eval/manifest.json');
const resultsPath = require.resolve('../examples/paired-eval/results.json');
const sha = createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');

function fixture() {
  return [JSON.parse(fs.readFileSync(manifestPath, 'utf8')), JSON.parse(fs.readFileSync(resultsPath, 'utf8'))];
}

test('paired eval CLI reports ordinal wins and holds incomplete cases out of both arms', () => {
  const output = execFileSync(process.execPath, [require.resolve('../bin/paired-eval.js'), manifestPath, resultsPath], { encoding: 'utf8' });
  const { splits } = JSON.parse(output);
  assert.equal(splits.development.baselineWins, 1);
  assert.deepEqual(splits.development.reviewerSeconds, { pairs: 1, baseline: 120, candidate: 480 });
  assert.equal(splits.holdout.ties, 1);
  assert.equal(splits.holdout.planned, 2);
  assert.equal(splits.holdout.paired, 1);
  assert.deepEqual(splits.holdout.missing, [{ id: 'date-format', arms: ['candidate'] }]);
  assert.deepEqual(splits.holdout.recordedUsdMicros, { pairs: 1, baseline: 500000, candidate: 100000 });
});

test('first-attempt evidence is counted for complete pairs and does not override verdicts', () => {
  const [manifest, results] = fixture();
  const baseline = results.runs.find(r => r.caseId === manifest.cases[0].id && r.arm === 'baseline');
  const candidate = results.runs.find(r => r.caseId === baseline.caseId && r.arm === 'candidate');
  baseline.attemptOutcome = 'check-failed';
  candidate.attemptOutcome = 'invalid-artifact';
  results.runs.find(r => r.caseId === 'date-format').attemptOutcome = 'protocol-violation';
  const { splits } = comparePairedEval(manifest, results, sha);
  assert.equal(splits.development.baselineWins, 1);
  assert.deepEqual(splits.development.cases[0].attemptOutcome, { baseline: 'check-failed', candidate: 'invalid-artifact' });
  assert.equal(splits.development.attemptOutcomes.baseline['check-failed'], 1);
  assert.equal(splits.development.attemptOutcomes.candidate['invalid-artifact'], 1);
  assert.equal(splits.holdout.attemptOutcomes.baseline['protocol-violation'], 0);
  assert.equal(splits.holdout.attemptOutcomes.baseline.unknown, 1);
  baseline.attemptOutcome = 'accepted';
  assert.throws(() => comparePairedEval(manifest, results, sha), /Invalid attempt outcome/);
});

test('unknown cost excludes both arms for cost only; explicit zero is a measurement', () => {
  const [manifest, results] = fixture();
  results.runs[1].recordedUsdMicros = null;
  results.runs[3].recordedUsdMicros = 0;
  const { splits } = comparePairedEval(manifest, results, sha);
  assert.deepEqual(splits.development.recordedUsdMicros, { pairs: 0, baseline: 0, candidate: 0 });
  assert.equal(splits.development.reviewerSeconds.pairs, 1);
  assert.deepEqual(splits.holdout.recordedUsdMicros, { pairs: 1, baseline: 500000, candidate: 0 });
});

test('mismatched manifests, duplicate runs, and missing measurements are refused', () => {
  const [manifest, results] = fixture();
  assert.throws(() => comparePairedEval(manifest, results, 'a'.repeat(64)), /frozen manifest/);
  assert.throws(() => comparePairedEval(manifest, { ...results, runs: [results.runs[0], results.runs[0]] }, sha), /Duplicate run/);
  delete results.runs[0].reviewerSeconds;
  assert.throws(() => comparePairedEval(manifest, results, sha), /Invalid verdict or measurement/);
});

test('CLI pilot case digests match its task briefs and independent checks', () => {
  const path = require('node:path');
  const catalog = require.resolve('../examples/paired-eval/cli-pilot/cases.json');
  const cases = JSON.parse(fs.readFileSync(catalog, 'utf8'));
  const [manifest, results] = fixture();
  const report = comparePairedEval({ ...manifest, cases }, { ...results, runs: [] }, sha);
  assert.equal(report.splits.development.planned + report.splits.holdout.planned, 3);
  for (const c of cases) {
    for (const [file, digest] of [['task.md', c.inputSha256], ['check.js', c.checkSha256]]) {
      const bytes = fs.readFileSync(path.join(path.dirname(catalog), c.id, file));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, `${c.id}/${file}`);
    }
  }
});

test('prepare packages the pinned tree and task without exposing reviewer files', t => {
  const path = require('node:path');
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-packet-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  fs.mkdirSync(repo);
  git('init', '-q');
  const source = path.join(repo, 'source.txt');
  fs.writeFileSync(source, 'pinned fixture');
  git('add', 'source.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + os.devNull, 'commit', '-qm', 'base');
  const baseCommit = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(source, 'dirty fixture');
  const catalog = path.join(root, 'catalog');
  fs.mkdirSync(path.join(catalog, 'case-one'), { recursive: true });
  const task = '# Fixture task\n';
  const check = '// Fixture check\n';
  fs.writeFileSync(path.join(catalog, 'case-one', 'task.md'), task);
  fs.writeFileSync(path.join(catalog, 'case-one', 'check.js'), check);
  const digest = value => createHash('sha256').update(value).digest('hex');
  fs.writeFileSync(path.join(catalog, 'cases.json'), JSON.stringify([
    { id: 'case-one', split: 'holdout', baseCommit, inputSha256: digest(task), checkSha256: digest(check) },
  ]));
  const baseline = path.join(root, 'baseline');
  const candidate = path.join(root, 'candidate');
  fs.writeFileSync(baseline, 'baseline settings');
  fs.writeFileSync(candidate, 'candidate settings');
  const out = path.join(root, 'packet');
  const prep = destination => spawnSync(process.execPath,
    [require.resolve('../bin/paired-eval-prepare.js'), repo, catalog, baseline, candidate, destination], { encoding: 'utf8' });
  const prepared = prep(out);
  assert.equal(prepared.status, 0, prepared.stderr);
  const job = path.join(out, 'jobs', 'case-one');
  assert.deepEqual(fs.readdirSync(job).sort(), ['source.tar', 'task.md']);
  const archive = fs.readFileSync(path.join(job, 'source.tar'));
  assert.ok(archive.includes('pinned fixture'));
  assert.ok(!archive.includes('dirty fixture'));
  const projectFiles = path.join(out, 'reviewer');
  const result = JSON.parse(fs.readFileSync(path.join(projectFiles, 'results.json'), 'utf8'));
  const manifest = fs.readFileSync(path.join(projectFiles, 'manifest.json'));
  assert.equal(result.manifestSha256, digest(manifest));
  assert.deepEqual(comparePairedEval(JSON.parse(manifest), result, digest(manifest)).splits.holdout.missing,
    [{ id: 'case-one', arms: ['baseline', 'candidate'] }]);
  assert.match(prep(out).stderr, /EEXIST/);
  fs.writeFileSync(path.join(catalog, 'case-one', 'check.js'), 'changed');
  const refused = prep(out + '-second');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Frozen digest mismatch/);
  assert.equal(fs.existsSync(out + '-second'), false);
});
