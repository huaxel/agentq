'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queue = require(path.resolve('src/queue/db.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-cli-pilot-'));
const file = path.join(dir, 'queue.sqlite');
const cli = (...args) => execFileSync(process.execPath, ['bin/agentq.js', '--db', file, 'status', ...args],
  { encoding: 'utf8', timeout: 5000, env: { ...process.env, AGENTQ_HOME: dir, AGENTQ_SOURCE: 'local' } });
try {
  const db = queue.openDb(file);
  try {
    queue.initSchema(db);
    const insert = db.prepare(`INSERT INTO tasks(id, kind, status, model, created_at)
      VALUES (?, ?, ?, 'fixture/model', ?)`);
    insert.run('11111111-0000-4000-8000-000000000001', 'prompt', 'pending', '2026-01-01T12:00:00Z');
    insert.run('22222222-0000-4000-8000-000000000002', 'spec', 'failed', '2026-01-02T12:00:00Z');
    insert.run('33333333-0000-4000-8000-000000000003', 'prompt', 'running', '2026-01-03T12:00:00Z');
  } finally { db.close(); }
  assert.deepEqual(JSON.parse(cli('--json')).map(t => t.status), ['pending', 'failed', 'running']);
  const text = cli('--limit', '1');
  assert.match(text, /^id\s+status\s+kind\s+age\s+model\s+(?:title|subject)\s*$/im);
  assert.match(text, /^33333333\s+running\s+prompt\s+\S+\s+fixture\/model\s+\S+/m);
  assert.doesNotMatch(text, /11111111|22222222/);
  assert.match(text, /\b1\s+of\s+3\b|\b(?:hidden|omitted|more|truncated)\b/i);
  assert.deepEqual(JSON.parse(cli('--status', 'failed', '--json')).map(t => t.status), ['failed']);
  assert.deepEqual(JSON.parse(cli('--kind', 'spec', '--json')).map(t => t.kind), ['spec']);
  assert.deepEqual(JSON.parse(cli('--limit', '1', '--json')).map(t => t.status), ['pending']);
  assert.throws(() => cli('--limit', '0'), /limit/i);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
