#!/usr/bin/env node
'use strict';

/**
 * Config loading shared by agentq and the orchestrator.
 *
 * The model ladder that used to live here is gone: auto routing is decided by
 * src/core/routing.js from the runnables list + ROI scores + quota freshness
 * (see src/core/auto-model.js). Only config loading remains.
 *
 * With no explicit path the effective config is the method defaults merged with
 * the user's setup in AGENTQ_HOME (@juanbenjumea/roi-tracker/lib/home.js).
 */

const path = require('node:path');

const { loadRoiConfig } = require('@juanbenjumea/roi-tracker/lib/home.js');
const { makeLoader } = require('@juanbenjumea/roi-tracker/lib/load.js');

/**
 * @param {string|null} [configPath] an explicit config file; null means
 *   "defaults merged with <home>/config/roi.config.json".
 * @returns {Record<string, any>}
 */
function loadConfig(configPath = null) {
  if (!configPath) return loadRoiConfig();
  const { load } = makeLoader(path.dirname(configPath));
  return load(path.basename(configPath));
}

/**
 * The setup to attribute or validate against, in the documented order:
 * an explicit option, then `AGENTQ_ROI_CONFIG`, then the home setup merged
 * over the method defaults.
 *
 * Every attribution reader used to call `loadConfig()` with no argument, which
 * is the third case only: the environment override `docs/agentq.md` and
 * `.env.example` promise was honoured by `resolvePaths` (routing) and by
 * nothing that attributed or validated a provider, so a run could be routed by
 * one setup and charged to another, and an enqueue named after the other
 * setup's paths was refused.
 *
 * @param {{ configPath?: string|null }} [options]
 * @returns {Record<string, any>}
 */
function loadConfigFor(options = {}) {
  return loadConfig(options.configPath ?? process.env.AGENTQ_ROI_CONFIG ?? null);
}

module.exports = { loadConfig, loadConfigFor };
