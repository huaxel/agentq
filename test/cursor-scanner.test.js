'use strict';
/**
 * Cursor scanner — what `scanCursorUsage` publishes for a given
 * `ai_code_hashes` table.
 *
 * No real Cursor install and no `sqlite3` binary are involved. Each test seeds
 * a disposable SQLite file with `node:sqlite`, then lets the scanner read it
 * through the same built-in module, so the grouping, the null/empty model
 * filter and the `date()` bucketing are the ones the scanner actually sends.
 *
 * Assertions only touch the public result shape.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { scanCursorUsage, estimateEditTokens, mapModelToPricingKey } = require('../src/lib/cursor-scanner.js');

const SCANNER_PATH = path.join(__dirname, '..', 'src', 'lib', 'cursor-scanner.js');

const SCHEMA = `
  CREATE TABLE ai_code_hashes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversationId TEXT NOT NULL,
    source TEXT NOT NULL,
    model TEXT,
    hash TEXT,
    timestamp INTEGER NOT NULL
  )
`;

/**
 * A private root per test: an empty HOME (so the real Cursor database can never
 * be in play), a TMPDIR, and a place for the seeded database.
 */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-scanner-'));
  const dirs = {
    root,
    home: path.join(root, 'home'),
    tmpdir: path.join(root, 'tmp'),
  };
  for (const dir of [dirs.home, dirs.tmpdir]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return dirs;
}

let dbCounter = 0;

/** Milliseconds for a UTC wall-clock time, the unit Cursor stores. */
function ms(iso) {
  return Date.parse(iso);
}

function insertRows(db, rows) {
  const insert = db.prepare(
    'INSERT INTO ai_code_hashes (conversationId, source, model, hash, timestamp) VALUES (?, ?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(row.conversationId, row.source, row.model, 'hash-' + row.timestamp, row.timestamp);
  }
}

/**
 * Create `file` as an `ai-code-tracking.db` holding exactly `rows`.
 * Extra columns mirror the real table closely enough that a query written
 * against the real schema still resolves.
 */
function seedAt(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(SCHEMA);
    insertRows(db, rows);
  } finally {
    db.close();
  }
  return file;
}

/** Seed a fresh database under the fixture root and return its path. */
function seedDb(fx, rows) {
  dbCounter += 1;
  return seedAt(path.join(fx.root, `ai-code-tracking-${dbCounter}.db`), rows);
}

const MIXED_ROWS = [
  // Two edits in one conversation, one in another, all on the same day.
  { conversationId: 'conv-1', source: 'composer', model: 'grok-4.5', timestamp: ms('2026-01-05T09:00:00Z') },
  { conversationId: 'conv-1', source: 'composer', model: 'grok-4.5', timestamp: ms('2026-01-05T10:00:00Z') },
  { conversationId: 'conv-2', source: 'composer', model: 'grok-4.5', timestamp: ms('2026-01-05T11:00:00Z') },
  // A different source and model on the same day.
  { conversationId: 'conv-3', source: 'tab', model: 'default', timestamp: ms('2026-01-05T12:00:00Z') },
  // An earlier day, so ordering and the `since` filter are both exercised.
  { conversationId: 'conv-1', source: 'composer', model: 'grok-4.5', timestamp: ms('2026-01-03T08:00:00Z') },
  // Unattributed edits: excluded by the query, not by a post-filter.
  { conversationId: 'conv-4', source: 'composer', model: null, timestamp: ms('2025-12-30T08:00:00Z') },
  { conversationId: 'conv-5', source: 'composer', model: '', timestamp: ms('2025-12-30T09:00:00Z') },
];

const MIXED_SHAPES = [
  {
    date: '2026-01-03',
    model: 'grok-4.5',
    source: 'composer',
    edits: 1,
    conversations: 1,
    inputTokens: 400,
    outputTokens: 150,
    tokens: 550,
    cost: 0,
  },
  // Same-day rows keep the query's model-ascending order: the final sort is
  // by date only, and it is stable.
  {
    date: '2026-01-05',
    model: 'default',
    source: 'tab',
    edits: 1,
    conversations: 1,
    inputTokens: 400,
    outputTokens: 150,
    tokens: 550,
    cost: 0,
  },
  {
    date: '2026-01-05',
    model: 'grok-4.5',
    source: 'composer',
    edits: 3,
    conversations: 2,
    inputTokens: 1200,
    outputTokens: 450,
    tokens: 1650,
    cost: 0,
  },
];

function shape(record) {
  return {
    date: record.date,
    model: record.model,
    source: record._source,
    edits: record._edits,
    conversations: record._conversations,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    tokens: record.tokens,
    cost: record.cost,
  };
}

test('edits group by day, source and model, and unattributed edits are dropped', (t) => {
  const fx = fixture(t);
  const dbPath = seedDb(fx, MIXED_ROWS);
  const result = scanCursorUsage(null, { dbPath });

  assert.deepEqual(result.providerRecords.map(shape), MIXED_SHAPES);

  assert.equal(result.totalEdits, 5);
  assert.equal(result.since, null);
  assert.equal(result.dbPath, dbPath);
  assert.deepEqual(result.modelSummary, {
    'grok-4.5': { edits: 4, conversations: 3, days: 2 },
    default: { edits: 1, conversations: 1, days: 1 },
  });
  // Records are published in ascending date order, unlike the query's ORDER BY.
  assert.deepEqual(
    result.providerRecords.map((record) => record.date),
    ['2026-01-03', '2026-01-05', '2026-01-05'],
  );
});

test('records carry the pi-session-scanner shape with cursor attribution and estimated cost flag', (t) => {
  const fx = fixture(t);
  const dbPath = seedDb(fx, MIXED_ROWS);
  const result = scanCursorUsage(null, { dbPath });
  const record = result.providerRecords[2];

  assert.equal(record.provider, 'cursor');
  assert.equal(record.normalizedProvider, 'cursor');
  assert.equal(record.pathId, 'openrouter');
  assert.equal(record.cacheReadTokens, 0);
  assert.equal(record.cacheWriteTokens, 0);
  assert.equal(record._estimatedCost, true);
  assert.equal(record.tokens, record.inputTokens + record.outputTokens);
});

test('providerPathMap.cursor sets the pathId', (t) => {
  const fx = fixture(t);
  const dbPath = seedDb(fx, MIXED_ROWS);
  const result = scanCursorUsage(null, { dbPath, providerPathMap: { cursor: 'cursor' } });

  assert.deepEqual(new Set(result.providerRecords.map((record) => record.pathId)), new Set(['cursor']));
});

test('a since date drops earlier days, in either accepted format', (t) => {
  const fx = fixture(t);
  const dbPath = seedDb(fx, MIXED_ROWS);

  const dashed = scanCursorUsage('2026-01-04', { dbPath });
  assert.equal(dashed.since, '2026-01-04');
  assert.equal(dashed.totalEdits, 4);
  assert.deepEqual(new Set(dashed.providerRecords.map((record) => record.date)), new Set(['2026-01-05']));

  const compact = scanCursorUsage('20260104', { dbPath });
  assert.deepEqual(compact.providerRecords.map(shape), dashed.providerRecords.map(shape));

  // A `since` on the boundary keeps that day.
  const inclusive = scanCursorUsage('2026-01-03', { dbPath });
  assert.equal(inclusive.totalEdits, 5);
});

test('pricing aliases turn edits into a rounded estimated cost', (t) => {
  const fx = fixture(t);
  const dbPath = seedDb(fx, MIXED_ROWS);
  const result = scanCursorUsage(null, {
    dbPath,
    // Partial alias: "grok-4.5" contains "grok".
    modelPriceAliases: { grok: 'grok-4-5' },
    pricingModels: { 'grok-4-5': { openrouter: { input: 10, output: 40 } } },
  });

  // 400 input @ $10/Mtok + 150 output @ $40/Mtok = $0.01 per edit.
  const byDate = new Map(result.providerRecords.map((record) => [record.date + '|' + record.model, record.cost]));
  assert.equal(byDate.get('2026-01-03|grok-4.5'), 0.01);
  assert.equal(byDate.get('2026-01-05|grok-4.5'), 0.03);
  // "default" maps to null, so it stays at zero rather than borrowing a price.
  assert.equal(byDate.get('2026-01-05|default'), 0);
});

test('a missing database is reported, not an empty scan', (t) => {
  const fx = fixture(t);
  const dbPath = path.join(fx.root, 'absent.db');
  const result = scanCursorUsage(null, { dbPath });

  assert.deepEqual(result.providerRecords, []);
  assert.deepEqual(result.modelSummary, {});
  assert.equal(result.totalEdits, 0);
  assert.equal(result.note, 'Cursor AI tracking database not found');
});

test('a database with no attributed edits yields no records and no error note', (t) => {
  const fx = fixture(t);
  const dbPath = seedDb(fx, [
    { conversationId: 'conv-1', source: 'composer', model: null, timestamp: ms('2026-01-05T09:00:00Z') },
  ]);
  const result = scanCursorUsage(null, { dbPath });

  assert.deepEqual(result.providerRecords, []);
  assert.equal(result.totalEdits, 0);
  assert.equal(result.dbPath, dbPath);
  assert.equal(result.note, undefined);
});

test('a malformed database degrades to an empty result instead of throwing', (t) => {
  const fx = fixture(t);
  const dbPath = path.join(fx.root, 'malformed.db');
  fs.writeFileSync(dbPath, 'this is not a sqlite database\n'.repeat(64));

  const result = scanCursorUsage(null, { dbPath });

  assert.deepEqual(result.providerRecords, []);
  assert.deepEqual(result.modelSummary, {});
  assert.equal(result.totalEdits, 0);
  assert.equal(result.since, null);
});

test('a child process reads the default database path with no sqlite3 on PATH', (t) => {
  const fx = fixture(t);
  // The path the scanner resolves from HOME when no override is passed.
  const homeDb = seedAt(path.join(fx.home, '.cursor', 'ai-tracking', 'ai-code-tracking.db'), MIXED_ROWS);

  // PATH holds an empty directory: no `sqlite3` binary and no stand-in for one,
  // so a scanner that shelled out would fail here. Node itself is invoked by
  // absolute path, and the child sees only these five variables.
  const bin = path.join(fx.tmpdir, 'bin');
  fs.mkdirSync(bin);
  assert.deepEqual(fs.readdirSync(bin), []);
  const env = {
    HOME: fx.home,
    PATH: bin,
    TMPDIR: fx.tmpdir,
    USER: 'agentq-test',
    LANG: 'C.UTF-8',
  };

  const script = `
    const { scanCursorUsage } = require(${JSON.stringify(SCANNER_PATH)});
    process.stdout.write(JSON.stringify(scanCursorUsage('2026-01-04')));
  `;
  const output = execFileSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env,
    timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const child = JSON.parse(output);

  assert.equal(child.dbPath, homeDb);
  assert.deepEqual(child, scanCursorUsage('2026-01-04', { dbPath: homeDb }));
  assert.deepEqual(new Set(child.providerRecords.map((record) => record.date)), new Set(['2026-01-05']));
  assert.equal(child.totalEdits, 4);
});

test('a WAL database with a writer holding it open reads the committed rows', (t) => {
  const fx = fixture(t);
  const dbPath = path.join(fx.root, 'wal.db');

  // Synthetic Cursor-shaped database in WAL mode, kept open by a writer for the
  // whole scan — the state the scanner meets on a machine where Cursor is
  // running. This says nothing about any particular production database.
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA journal_mode = WAL');
    writer.exec(SCHEMA);
    insertRows(writer, MIXED_ROWS);

    const result = scanCursorUsage(null, { dbPath });
    assert.deepEqual(result.providerRecords.map(shape), MIXED_SHAPES);
    assert.equal(result.totalEdits, 5);

    // Same rows roll-backed: the journal mode does not change what is published.
    const rollback = scanCursorUsage(null, { dbPath: seedDb(fx, MIXED_ROWS) });
    assert.deepEqual(result.providerRecords.map(shape), rollback.providerRecords.map(shape));
  } finally {
    writer.close();
  }
});

test('per-edit token estimates and alias resolution are stable', () => {
  assert.deepEqual(estimateEditTokens(), { inputTokens: 400, outputTokens: 150 });
  assert.equal(mapModelToPricingKey('default', {}), null);
  assert.equal(mapModelToPricingKey('grok-4.5', {}), null);
  assert.equal(mapModelToPricingKey('grok-4.5', { grok: 'grok-4-5' }), 'grok-4-5');
  assert.equal(mapModelToPricingKey('Grok-4.5', { 'grok-4.5': 'grok-4-5' }), 'grok-4-5');
});
