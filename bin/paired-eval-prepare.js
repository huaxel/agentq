#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { comparePairedEval } = require('../src/core/paired-eval.js');

const usage = 'Usage: node bin/paired-eval-prepare.js REPO CASE_DIR BASELINE_CONFIG CANDIDATE_CONFIG NEW_OUTPUT_DIR';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

function prepare(repo, catalogDir, baselineFile, candidateFile, out) {
  const baseline = fs.readFileSync(baselineFile);
  const candidate = fs.readFileSync(candidateFile);
  const cases = JSON.parse(fs.readFileSync(path.join(catalogDir, 'cases.json'), 'utf8'));
  const manifest = { version: 1, arms: {
    baseline: { configurationSha256: sha256(baseline) },
    candidate: { configurationSha256: sha256(candidate) },
  }, cases };
  const manifestBytes = JSON.stringify(manifest, null, 2) + '\n';
  const hash = sha256(manifestBytes);
  const results = { version: 1, manifestSha256: hash, runs: [] };
  comparePairedEval(manifest, results, hash);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: require('node:os').devNull });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', timeout: 30_000 });
  const inputs = cases.map(c => {
    const task = fs.readFileSync(path.join(catalogDir, c.id, 'task.md'));
    const check = fs.readFileSync(path.join(catalogDir, c.id, 'check.js'));
    if (sha256(task) !== c.inputSha256 || sha256(check) !== c.checkSha256) throw new Error(`Frozen digest mismatch: ${c.id}`);
    if (git('cat-file', '-t', c.baseCommit).trim() !== 'commit') throw new Error(`Base is not a commit: ${c.id}`);
    return { c, task, check };
  });

  // Never reuse an existing packet. Write the manifest last as a completion marker.
  fs.mkdirSync(out, { mode: 0o700 });
  const privateDir = path.join(out, 'reviewer');
  const jobsDir = path.join(out, 'jobs');
  fs.mkdirSync(privateDir);
  fs.mkdirSync(jobsDir);
  fs.writeFileSync(path.join(privateDir, 'baseline.config'), baseline, { flag: 'wx' });
  fs.writeFileSync(path.join(privateDir, 'candidate.config'), candidate, { flag: 'wx' });
  for (const { c, task, check } of inputs) {
    const job = path.join(jobsDir, c.id);
    fs.mkdirSync(job);
    fs.writeFileSync(path.join(job, 'task.md'), task, { flag: 'wx' });
    git('archive', '--format=tar', `--output=${path.resolve(job, 'source.tar')}`, c.baseCommit);
    fs.writeFileSync(path.join(privateDir, `${c.id}.check.js`), check, { flag: 'wx' });
  }
  writeJson(path.join(privateDir, 'results.json'), results);
  fs.writeFileSync(path.join(privateDir, 'manifest.json'), manifestBytes, { flag: 'wx' });
  console.log(`Prepared ${inputs.length} cases in ${out}`);
}

const args = process.argv.slice(2);
try {
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    if (args.length !== 5) throw new Error(usage);
    prepare(...args);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
