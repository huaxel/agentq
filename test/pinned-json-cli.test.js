'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { runCcusageJson, runCcusageJsonAsync } = require('../src/lib/ccusage-runner.js');
const { runTokscaleJson, runTokscaleJsonAsync } = require('../src/lib/tokscale-runner.js');

for (const [command, pinned, run, runAsync] of [
  ['ccusage', 'ccusage@20.0.18', runCcusageJson, runCcusageJsonAsync],
  ['tokscale', 'tokscale@4.9.0', runTokscaleJson, runTokscaleJsonAsync],
]) {
  test(`${command} prefers PATH and falls back to the pinned package`, async (t) => {
    const bin = mkdtempSync(join(tmpdir(), 'agentq-json-cli-'));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    const script = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    script(command, `case "$1" in
      'two words') printf '"local"' ;;
      broken-json) printf 'not JSON' ;;
      *) exit 3 ;;
    esac`);
    script('npx', `
      [ "$#" -eq 3 ] && [ "$1" = -y ] && [ "$2" = '${pinned}' ] || exit 4
      case "$3" in
        broken-json|failed-command) printf '"pinned"' ;;
        *) exit 5 ;;
      esac`);
    const opts = { env: { PATH: bin } };
    for (const [arg, expected] of [['two words', 'local'], ['broken-json', 'pinned'], ['failed-command', 'pinned']]) {
      assert.equal(run([arg], opts), expected);
      assert.equal(await runAsync([arg], opts), expected);
    }
    assert.throws(() => run(['both-fail'], opts), { status: 5 });
    await assert.rejects(runAsync(['both-fail'], opts), { code: 5 });
  });
}
