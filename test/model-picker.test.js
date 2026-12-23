'use strict';
/**
 * `loadConfigFor` is the one place that answers "which setup is this?" — the
 * documented order is an explicit option, then `AGENTQ_ROI_CONFIG`, then the
 * home setup merged over the method defaults. Attribution readers used to call
 * `loadConfig()` with no argument, i.e. the third case only, so the environment
 * override that `docs/agentq.md` and `.env.example` promise was honoured by
 * routing and ignored by everything that attributed or validated a provider.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig, loadConfigFor } = require('../src/lib/model-picker.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'model-picker-'));
}

function write(pathname, value) {
  fs.writeFileSync(pathname, JSON.stringify(value));
  return pathname;
}

test('loadConfigFor reads an option, then the environment, then the home', () => {
  const root = tmpdir();
  const previous = process.env.AGENTQ_ROI_CONFIG;
  const previousHome = process.env.AGENTQ_HOME;
  const envConfig = write(path.join(root, 'env.json'), { providerPathMap: { vendor: 'env' } });
  const optionConfig = write(path.join(root, 'option.json'), { providerPathMap: { vendor: 'option' } });
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  write(path.join(home, 'config', 'roi.config.json'), { providerPathMap: { vendor: 'home' } });

  try {
    process.env.AGENTQ_HOME = home;

    // An explicit option wins over the environment.
    process.env.AGENTQ_ROI_CONFIG = envConfig;
    assert.equal(loadConfigFor({ configPath: optionConfig }).providerPathMap.vendor, 'option');
    assert.equal(loadConfigFor().providerPathMap.vendor, 'env');

    // Without the environment, the home setup applies.
    delete process.env.AGENTQ_ROI_CONFIG;
    assert.equal(loadConfigFor().providerPathMap.vendor, 'home');

    // A missing override of either kind is not an error: the home is the default.
    assert.equal(loadConfig().providerPathMap.vendor, 'home', 'the bare loader keeps its old meaning');
  } finally {
    if (previous === undefined) delete process.env.AGENTQ_ROI_CONFIG;
    else process.env.AGENTQ_ROI_CONFIG = previous;
    if (previousHome === undefined) delete process.env.AGENTQ_HOME;
    else process.env.AGENTQ_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
