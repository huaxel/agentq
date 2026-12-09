#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { comparePairedEval } = require('../src/core/paired-eval.js');

const args = process.argv.slice(2);
const usage = 'Usage: node bin/paired-eval.js MANIFEST.json RESULTS.json';
try {
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    if (args.length !== 2) throw new Error(usage);
    const bytes = readFileSync(args[0]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const report = comparePairedEval(JSON.parse(bytes.toString('utf8')), JSON.parse(readFileSync(args[1], 'utf8')), sha256);
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
