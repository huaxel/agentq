#!/usr/bin/env node
'use strict';

/**
 * Remove the regenerable artifacts from the agentq home.
 *
 * The pipeline, the renderer and the CSV export write into `<home>/data`, never
 * into the checkout, so a clean that ran `rm -f data/... docs/...` from the
 * repository deleted nothing. This script names the regenerable files instead
 * of globbing, resolves the home through src/lib/home.js (AGENTQ_HOME, then
 * `${XDG_CONFIG_HOME}/agentq`, then `~/.config/agentq`), and:
 *
 *   node scripts/clean-generated.js          preview: list, delete nothing
 *   node scripts/clean-generated.js --yes    delete the listed regular files
 *
 * It never recurses, and it never follows a symlink: `lstat` decides, so a
 * `roi-output.json` that points outside the home is reported and left alone.
 * Everything else in `<home>/data` — the SQLite queue, usage bundles, quota,
 * prices, snapshots, the log — is not a clean target.
 */

const fs = require('node:fs');
const path = require('node:path');

const { agentqHome, homeDataPath } = require('../src/lib/home.js');

/** Rewritten by `npm run pipeline`, `render` and `export-csv`. */
const TARGETS = [
  'roi-output.json',
  'ccagg-by-model.csv',
  'ccagg-by-model-path.csv',
  'ccagg-daily.csv',
  'roi-dashboard.html',
];

/** `data/roi-output.json`: stable to print, short, no temp-dir noise. */
function relHome(target) {
  return path.relative(agentqHome(), target).split(path.sep).join('/');
}

/**
 * What is at `target`, without following a symlink.
 *
 * @param {string} target
 * @returns {'present'|'missing'|'skipped'} `present` only for a regular file.
 */
function inspect(target) {
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch (err) {
    if (err.code === 'ENOENT') return 'missing';
    throw err;
  }
  return stats.isFile() ? 'present' : 'skipped';
}

/**
 * @param {string[]} argv arguments after the script name
 * @returns {number} process exit code
 */
function main(argv) {
  const unknown = argv.filter((arg) => arg !== '--yes');
  if (unknown.length > 0) {
    console.error(`unknown argument: ${unknown[0]} (only --yes is accepted)`);
    return 1;
  }
  const remove = argv.includes('--yes');
  const counts = { present: 0, deleted: 0, missing: 0, skipped: 0 };
  console.log(`home: ${agentqHome()}`);
  for (const name of TARGETS) {
    const target = homeDataPath(name);
    const label = relHome(target);
    const state = inspect(target);
    if (state === 'present' && remove) {
      fs.unlinkSync(target);
      counts.deleted++;
      console.log(`deleted  ${label}`);
    } else if (state === 'present') {
      counts.present++;
      console.log(`present  ${label}`);
    } else if (state === 'skipped') {
      counts.skipped++;
      console.log(`skipped  ${label} (not a regular file)`);
    } else {
      counts.missing++;
      console.log(`missing  ${label}`);
    }
  }
  if (remove) {
    console.log(`deleted ${counts.deleted}, missing ${counts.missing}, skipped ${counts.skipped}`);
  } else {
    console.log(
      `preview only: ${counts.present} present, ${counts.missing} missing, ${counts.skipped} skipped (re-run with --yes to delete)`,
    );
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { TARGETS, main };
