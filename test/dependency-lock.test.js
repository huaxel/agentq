'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

// Standard quota collectors and the CUA feedback executor have different
// install requirements: the fetcher serves normal collection, so it is a
// production dependency, while the Pi SDK only serves the opt-in CUA executor.
const USAGE_FETCHER = '@juanbenjumea/pi-provider-usage-fetcher';
const CUA_PI_SDK = '@earendil-works/pi-coding-agent';

function compareVersions(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * The Node floor contract is exactly `>=x.y.z`, in the manifest, in the lock,
 * and in the Pi SDK. Parse nothing else: any other range is a contract change
 * that should edit this test deliberately instead of being interpreted.
 * @param {unknown} range
 * @param {string} where
 * @returns {[number, number, number]}
 */
function parseFloor(range, where) {
  const match = typeof range === 'string' ? range.match(/^>=(\d+)\.(\d+)\.(\d+)$/) : null;
  assert.ok(match, `${where} must declare the Node floor as >=x.y.z, got ${JSON.stringify(range)}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function formatFloor(version) {
  const parts = [...version];
  while (parts.length > 1 && parts[parts.length - 1] === 0) parts.pop();
  return `${parts.join('.')}+`;
}

test('declared production dependencies are recorded in the root lock and package graph', () => {
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  for (const name of Object.keys(manifest.dependencies)) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.ok(entry, `Missing locked production dependency: ${name}`);
    assert.equal(typeof entry.version, 'string');
    assert.notEqual(entry.dev, true, `Production dependency marked dev-only: ${name}`);
  }
});

test('standard collectors keep the provider usage fetcher as a production dependency', () => {
  assert.ok(
    manifest.dependencies[USAGE_FETCHER],
    `${USAGE_FETCHER} serves standard quota collection and must stay in dependencies`,
  );
  assert.equal(manifest.devDependencies[USAGE_FETCHER], undefined, `${USAGE_FETCHER} must not be dev-only`);
  const fetcher = lock.packages[`node_modules/${USAGE_FETCHER}`];
  assert.ok(fetcher, `Missing locked production dependency: ${USAGE_FETCHER}`);
  assert.notEqual(fetcher.dev, true, `${USAGE_FETCHER} is marked dev-only in the lock`);
});

test('the Pi SDK stays dev-only for the opt-in CUA feedback feature', () => {
  assert.ok(manifest.devDependencies[CUA_PI_SDK], `${CUA_PI_SDK} must stay in devDependencies; only the opt-in CUA executor imports it`);
  assert.equal(manifest.dependencies[CUA_PI_SDK], undefined, 'The Pi SDK must not be promoted to a production dependency');
  const sdk = lock.packages[`node_modules/${CUA_PI_SDK}`];
  assert.ok(sdk);
  assert.equal(sdk.dev, true, 'The locked Pi SDK must stay marked dev');
});

test('the declared Node floor matches the root lock and covers the locked Pi SDK', () => {
  assert.deepEqual(lock.packages[''].engines, manifest.engines);
  const floor = parseFloor(manifest.engines.node, 'package.json engines');
  const sdk = lock.packages[`node_modules/${CUA_PI_SDK}`];
  const sdkFloor = parseFloor(sdk.engines && sdk.engines.node, `locked ${CUA_PI_SDK} engines`);
  assert.ok(
    compareVersions(floor, sdkFloor) >= 0,
    `Declared floor ${manifest.engines.node} is below the locked Pi SDK's >=${sdkFloor.join('.')}`,
  );
  assert.ok(
    compareVersions(process.versions.node.split('.').map(Number), floor) >= 0,
    `Running Node ${process.versions.node} is below the declared floor ${manifest.engines.node}`,
  );
});

test('operator documentation states the declared Node floor', () => {
  const declared = `Node.js ${formatFloor(parseFloor(manifest.engines.node, 'package.json engines'))}`;
  for (const file of ['README.md', path.join('docs', 'agentq.md')]) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(text.includes(declared), `${file} must state ${declared}, matching package.json engines`);
  }
});

test('Tokscale wrapper and optional native platform packages use their exact locked versions', () => {
  const wrapper = lock.packages['node_modules/tokscale'];
  const cli = lock.packages['node_modules/@tokscale/cli'];
  assert.ok(wrapper && cli);
  assert.equal(wrapper.dependencies['@tokscale/cli'], cli.version);
  for (const [name, version] of Object.entries(cli.optionalDependencies)) {
    const platform = lock.packages[`node_modules/${name}`];
    assert.ok(platform, `Missing optional Tokscale platform: ${name}`);
    assert.equal(platform.version, version);
    assert.equal(platform.optional, true);
    assert.ok(platform.integrity, `Missing integrity for Tokscale platform: ${name}`);
  }
});
