import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import jobState from '../../src/queue/job-state.js';

// A process-lifecycle test only. No Durable store, credentials or user jobs.
const self = fileURLToPath(import.meta.url);
const delayAfterTerm = 6000; // Beyond killProcessTree's five-second grace period.

async function probe(isolate) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentq-containment-'));
  try {
    const args = [process.execPath, self, 'driver', isolate ? 'namespace' : 'group'];
    const [cmd, ...argv] = isolate
      ? ['unshare', '--user', '--map-root-user', '--pid', '--fork', '--kill-child', '--', ...args]
      : args;
    const driver = spawn(cmd, argv, { cwd, detached: true, stdio: ['ignore', 'pipe', 'inherit'], timeout: 15000, killSignal: 'SIGKILL' });
    // exit alone is insufficient: the tool inherits stdout, so close also
    // observes the disappearance of its writer. Both fixtures have a watchdog.
    const closed = once(driver, 'close');
    const [ready] = await Promise.race([once(driver.stdout, 'data'), closed.then(() => { throw Error('driver closed before tool was ready'); })]);
    assert.equal(ready.toString(), 'ready\n');
    jobState.writePidFile(join(cwd, 'queue.sqlite'), 'fixture', driver.pid);
    // Do not keep cancelJob's escalation timer alive through the test runner.
    const cancel = spawnSync(process.execPath, [self, 'cancel', String(driver.pid)], { cwd, timeout: 3000, encoding: 'utf8' });
    assert.equal(cancel.status, 0, cancel.stderr);
    const [code, signal] = await closed;
    assert.ok(code === 0 || signal === 'SIGTERM' || code === 143, `unexpected driver termination ${code}/${signal}`);
    assert.equal(existsSync(join(cwd, 'watchdog')), false, 'tool survived until its watchdog');
    if (isolate) assert.equal(existsSync(join(cwd, 'after-cancel')), false);
    else assert.equal(readFileSync(join(cwd, 'after-cancel'), 'utf8'), 'still running');
    console.log(isolate ? 'PID namespace: tool gone, no post-cancel write' : 'process group: cancel reported success; tool wrote after grace period');
  } finally { rmSync(cwd, { force: true, recursive: true }); }
}

switch (process.argv[2]) {
  case 'driver': {
    if (process.argv[3] === 'namespace') assert.equal(process.pid, 1);
    process.on('SIGTERM', () => process.exit(0));
    const tool = spawn(process.execPath, [self, 'tool'], { stdio: ['ignore', 'inherit', 'inherit'] });
    const [code] = await once(tool, 'exit');
    process.exitCode = code ?? 1;
    break;
  }
  case 'tool':
    // Bounded stand-in for a tool performing slow shutdown, not a detached daemon.
    setTimeout(() => { writeFileSync('watchdog', 'expired'); process.exit(2); }, 12000);
    process.once('SIGTERM', () => setTimeout(() => {
      writeFileSync('after-cancel', 'still running');
      process.exit(0);
    }, delayAfterTerm));
    process.stdout.write('ready\n');
    break;
  case 'cancel': {
    const pid = Number(process.argv[3]);
    assert.equal(jobState.readPidFile('queue.sqlite', 'fixture'), pid);
    assert.deepEqual(jobState.cancelJob('queue.sqlite', 'fixture'), { cancelled: true, pid });
    break;
  }
  default: await probe(false); await probe(true);
}
