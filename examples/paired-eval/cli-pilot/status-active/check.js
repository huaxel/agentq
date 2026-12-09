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
      VALUES (?, 'prompt', ?, 'fixture/model', ?)`);
    insert.run('11111111-0000-4000-8000-000000000001', 'pending', '2026-01-01T12:00:00Z');
    insert.run('44444444-0000-4000-8000-000000000004', 'blocked', '2026-01-01T18:00:00Z');
    insert.run('22222222-0000-4000-8000-000000000002', 'failed', '2026-01-02T12:00:00Z');
    insert.run('33333333-0000-4000-8000-000000000003', 'running', '2026-01-03T12:00:00Z');
  } finally { db.close(); }
  assert.deepEqual(JSON.parse(cli('--json')).map(t => t.status), ['pending', 'blocked', 'failed', 'running']);
  assert.deepEqual(JSON.parse(cli('--active', '--json')).map(t => t.status), ['pending', 'blocked', 'running']);
  const text = cli('--active', '--limit', '1');
  assert.match(text, /^33333333\s+running/m);
  assert.doesNotMatch(text, /^(?:11111111|22222222|44444444)/m);
  const counts = ['pending', 'blocked', 'failed', 'running'].map(status =>
    new RegExp(`\\b(?:1\\s+${status}|${status}[:=]\\s*1)\\b`, 'i'));
  assert.ok(text.split('\n').some(line => counts.every(count => count.test(line))), text);
  assert.throws(() => cli('--active', '--status', 'running'), /--active.*--status|--status.*--active/);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
