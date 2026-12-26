'use strict';

/**
 * The read contract of the Pi Roam plugin (`roam-plugin/`), tested through its own reader.
 *
 * The plugin reaches into two AgentQ formats: the queue's `tasks` rows counted by status, and `roi-output.json`
 * (economics rows, underwater alerts, the usage total). Its own tests use hand-written fixtures, so a schema or export
 * change here would leave them green while the plugin showed empty or wrong data in Roam.
 *
 * So this test does not describe those formats: it *produces* them with AgentQ's own code (`buildEconomics`,
 * `underwaterAlerts`, the queue schema), writes them into a temporary home, and runs the plugin's `readSnapshot` over
 * it. A rename on the producer side or a misread on the plugin side turns a number here, not a comment.
 *
 * `roam-plugin/lib/snapshot.ts` is imported directly, which is also what keeps that module free of runtime imports:
 * anything it needs beyond Node's builtins would be missing on a fresh clone, and this suite would fail first.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { openDb, initSchema } = require('../src/queue/db.js');
const { buildEconomics } = require('@juanbenjumea/roi-tracker/economics.js');
const { underwaterAlerts } = require('@juanbenjumea/roi-tracker/lib/alerts.js');

const ROOT = path.join(__dirname, '..');

/** One paid wallet, so the economics row is underwater and carries a real `effMult`. */
const PATH_ROW = { id: 'wallet', name: 'Wallet', type: 'Wallet', fee: 100, allowance: null, valueRun: 40, months: 1 };

/** The runnable the fixture routes, and the model row that scores it. */
const RUNNABLE = { id: 'wallet/atlas-mid', path: 'wallet', modelKey: 'atlas-mid', harness: 'pi' };

function write(dir, rel, value) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/**
 * A home holding what AgentQ's producers write: the queue schema with three tasks, and an ROI export whose economics
 * and alerts come from the economics and alert modules themselves.
 */
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-roam-contract-'));
  const now = Date.now();
  const fresh = new Date(now - 60_000).toISOString();
  const resetsAt = new Date(now + 3_600_000).toISOString();

  write(dir, 'config/runnables.json', { schemaVersion: 1, runnables: [RUNNABLE] });
  write(dir, 'config/roi.config.json', {
    profiles: { coding: { coding: 1 } },
    paths: [{ id: 'wallet', name: 'Wallet', type: 'Wallet', fee: 100, startDate: '20260101', models: ['atlas-mid'] }],
  });
  write(dir, 'data/quota.json', {
    generatedAt: fresh,
    paths: { wallet: { updatedAt: fresh, windows: [{ label: '5h', usedPercent: 25, resetsAt }] } },
  });

  const { rows: economics } = buildEconomics([PATH_ROW]);
  const alerts = underwaterAlerts(economics, {});
  const total = 12.5;
  write(dir, 'data/roi-output.json', {
    generatedAt: fresh,
    usage: { total },
    alerts,
    economics,
    models: [{ model: 'provider/atlas-mid', genIntel: 42, mtok: 1.2, tierHobby: 'Workhorse', speed: 80 }],
  });

  const db = openDb(path.join(dir, 'data', 'orchestrator.sqlite'));
  try {
    initSchema(db);
    const add = db.prepare('INSERT INTO tasks (id, status, created_at) VALUES (?, ?, ?)');
    const at = new Date(now).toISOString();
    add.run('a', 'pending', at);
    add.run('b', 'pending', at);
    add.run('c', 'succeeded', at);
  } finally {
    db.close();
  }

  return { dir, economics, alerts, total, now };
}

test('the plugin reads what AgentQ writes: queue counts, economics rows, alerts, spend and a route', async () => {
  const { readSnapshot } = await import('../roam-plugin/lib/snapshot.ts');
  const fixture = home();
  try {
    const snapshot = await readSnapshot({ root: ROOT, home: fixture.dir });

    // Nothing degraded: every figure below comes from the fixture the producers wrote.
    assert.deepEqual(snapshot.errors, []);
    assert.equal(snapshot.home, fixture.dir);

    // The counts are the contract; the order they come back in is the panel's presentation.
    assert.equal(snapshot.queue.available, true);
    assert.equal(snapshot.queue.error, null);
    assert.deepEqual(
      Object.fromEntries(snapshot.queue.counts.map((row) => [row.status, row.count])),
      { pending: 2, succeeded: 1 },
    );

    // The plugin's rows are the producer's rows, field for field: `effMult` and `status` included.
    assert.deepEqual(
      snapshot.roi.paths,
      fixture.economics.map((row) => ({
        id: row.id,
        name: row.name,
        roi: row.roi,
        effMult: row.effMult,
        status: row.status,
      })),
    );
    assert.equal(snapshot.roi.available, true);
    assert.equal(snapshot.roi.totalSpend, fixture.total);
    assert.equal(snapshot.roi.alertCount, fixture.alerts.length);
    assert.equal(fixture.alerts.length, 1, 'the fixture still produces an underwater alert');

    // Capacity: a 25%-used window is 75% left, well clear of the threshold.
    const wallet = snapshot.capacity.find((row) => row.path === 'wallet');
    assert.ok(wallet !== undefined, 'the runnable path is reported');
    assert.equal(wallet.headroomPct, 75);
    assert.equal(wallet.state, 'available');
    assert.equal(wallet.stale, false);
    assert.equal(wallet.reason, null);

    // Routing: three tiers, and a 42-intelligence model clears the small floor.
    assert.deepEqual(
      snapshot.recommendations.map((row) => row.tier),
      ['small', 'medium', 'big'],
    );
    const small = snapshot.recommendations.find((row) => row.tier === 'small');
    assert.equal(small?.choice?.id, RUNNABLE.id);
    assert.equal(small?.choice?.pathName, 'Wallet');
    assert.equal(small?.choice?.intelligence, 42);
    assert.equal(small?.choice?.headroomPct, 75);
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('a tier with no route names the check that failed, not one the model passed', async () => {
  const { readSnapshot } = await import('../roam-plugin/lib/snapshot.ts');
  const fixture = home();
  try {
    // The model clears the small floor and then fails on capacity, so routing records both, the cause last.
    write(fixture.dir, 'data/quota.json', { generatedAt: new Date(fixture.now).toISOString(), paths: {} });
    const small = readSnapshot({ root: ROOT, home: fixture.dir }).recommendations.find((row) => row.tier === 'small');
    assert.equal(small?.choice, null);
    assert.ok(small?.topRejection?.startsWith(`${RUNNABLE.id}: capacity unknown`), small?.topRejection ?? 'null');
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('a home that was never set up reads as one actionable line', async () => {
  const { readSnapshot } = await import('../roam-plugin/lib/snapshot.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-roam-empty-'));
  try {
    const snapshot = await readSnapshot({ root: ROOT, home: dir });
    assert.deepEqual(snapshot.errors, [
      `agentq: no setup at ${dir} — run 'agentq home init' or set AGENTQ_HOME`,
    ]);
    assert.deepEqual(snapshot.recommendations, []);
    assert.deepEqual(snapshot.capacity, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing checkout is reported instead of guessed', async () => {
  const { readSnapshot } = await import('../roam-plugin/lib/snapshot.ts');
  const snapshot = readSnapshot({ root: path.join(os.tmpdir(), 'agentq-roam-no-checkout') });
  assert.match(snapshot.errors[0] ?? '', /agentq root: set AGENTQ_ROOT to the agentq checkout/);
  assert.deepEqual(snapshot.capacity, []);
});
