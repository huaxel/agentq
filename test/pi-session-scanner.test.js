'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanPiSessions, defaultSessionDirs, aggregate, parseSessionFile, walkSessionDir } = require('../src/lib/pi-session-scanner.js');

function assistantLine(date, provider = 'umans', cost = 1) {
  return JSON.stringify({
    type: 'message',
    timestamp: `${date}T12:00:00.000Z`,
    message: {
      role: 'assistant',
      provider,
      model: 'test-model',
      usage: { cost: { total: cost }, input: 1, output: 2, totalTokens: 3 },
    },
  }) + '\n';
}

// Message line without a line terminator, so callers control the exact EOL.
function messageLine({ date = '2026-06-28', provider = 'umans', model = 'test-model', cost = 1 } = {}) {
  return JSON.stringify({
    type: 'message',
    timestamp: `${date}T12:00:00.000Z`,
    message: {
      role: 'assistant',
      provider,
      model,
      usage: { cost: { total: cost }, input: 1, output: 2, totalTokens: 3 },
    },
  });
}

// A session header padded with an ASCII field to an exact byte length.
function headerLineOfLength(byteLength, id = 'boundary-session') {
  const empty = JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-06-28T12:00:00.000Z', padding: '' });
  const pad = byteLength - Buffer.byteLength(empty);
  assert.ok(pad >= 0, `header target ${byteLength} bytes is shorter than the bare header`);
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-06-28T12:00:00.000Z', padding: 'p'.repeat(pad) });
}

// The scanner assembles lines across fixed-size read windows. These candidates
// cover the window in use and its neighbours, so a boundary regression is
// caught even if the window size is retuned.
const READ_WINDOWS = [8 * 1024, 64 * 1024, 256 * 1024];

// Temp root for the boundary fixtures. Cleanup is registered on the test
// context so it runs even when an assertion fails part way through.
function boundaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('scanPiSessions dedupes the same session dir listed twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-dedup-'));
  const file = path.join(dir, 'a.jsonl');
  fs.writeFileSync(file, assistantLine('2026-06-28', 'umans', 3));
  fs.utimesSync(file, new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [dir, dir] });

  assert.equal(result.totalEntries, 1);
  assert.deepEqual(result.perPath, { umans: 3 });
});

test('scanPiSessions dedupes the SAME session id across different stores (SSoT + subset copy)', () => {
  // Two separate dirs (different inodes — not caught by directory-level dedup)
  // that both contain a copy of the SAME session file, mirroring the
  // dotfiles/pi SSoT + ~/.pi subset-copy situation. The identical session must
  // be counted once, not twice.
  const ssot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ssot-'));
  const subset = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subset-'));
  const shared = 'session-2026-06-28.jsonl';
  fs.writeFileSync(path.join(ssot, shared), assistantLine('2026-06-28', 'umans', 3));
  fs.writeFileSync(path.join(subset, shared), assistantLine('2026-06-28', 'umans', 3));
  // a distinct session only in the subset store
  fs.writeFileSync(path.join(subset, 'only-in-subset.jsonl'), assistantLine('2026-06-28', 'opencode-go', 4));
  for (const d of [ssot, subset]) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      fs.utimesSync(p, new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));
    }
  }

  // SSoT store listed first, so its copy of the shared session wins.
  const result = scanPiSessions('20260628', { umans: 'umans', opencodego: 'go' }, { sessionDirs: [ssot, subset] });

  // shared session counted ONCE (3) + distinct subset session (4) = 2 sessions.
  assert.equal(result.totalEntries, 2);
  assert.deepEqual(result.perPath, { umans: 3, go: 4 });
  assert.equal(result.providerRecords.length, 2);
});

test('scanPiSessions keeps distinct intrinsic sessions sharing a filename', () => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-first-'));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-second-'));
  const header = id => JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-06-28T12:00:00.000Z' }) + '\n';
  const file = 'same-name.jsonl';
  fs.writeFileSync(path.join(first, file), header('session-one') + assistantLine('2026-06-28', 'umans', 3));
  fs.writeFileSync(path.join(second, file), header('session-two') + assistantLine('2026-06-28', 'umans', 4));
  for (const dir of [first, second]) fs.utimesSync(path.join(dir, file), new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));
  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [first, second] });
  assert.equal(result.totalEntries, 2);
  assert.deepEqual(result.perPath, { umans: 7 });
});

test('scanPiSessions dedupes duplicate intrinsic sessions within one store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-internal-'));
  const header = JSON.stringify({ type: 'session', version: 3, id: 'same-session', timestamp: '2026-06-28T12:00:00.000Z' }) + '\n';
  fs.writeFileSync(path.join(dir, 'first.jsonl'), header + assistantLine('2026-06-28', 'umans', 3));
  fs.writeFileSync(path.join(dir, 'copy.jsonl'), header + assistantLine('2026-06-28', 'umans', 3));
  for (const file of ['first.jsonl', 'copy.jsonl']) fs.utimesSync(path.join(dir, file), new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));
  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [dir] });
  assert.equal(result.totalEntries, 1);
  assert.deepEqual(result.perPath, { umans: 3 });
});

test('scanPiSessions unions multiple session dirs into one attribution', () => {  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-b-'));
  fs.writeFileSync(path.join(dirA, 'a.jsonl'), assistantLine('2026-06-28', 'umans', 3));
  fs.writeFileSync(path.join(dirB, 'b.jsonl'), assistantLine('2026-06-28', 'opencode-go', 4));
  fs.utimesSync(path.join(dirA, 'a.jsonl'), new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));
  fs.utimesSync(path.join(dirB, 'b.jsonl'), new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));

  const result = scanPiSessions('20260628', { umans: 'umans', opencodego: 'go' }, { sessionDirs: [dirA, dirB] });

  assert.equal(result.totalEntries, 2);
  assert.deepEqual(result.perPath, { umans: 3, go: 4 });
  assert.equal(result.providerRecords.length, 2);
});

test('defaultSessionDirs honors PI_CODING_AGENT_DIR and always includes ~/.pi and ~/.omp', () => {
  const prev = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = '/tmp/custom-pi';
    const dirs = defaultSessionDirs();
    assert.ok(dirs.includes('/tmp/custom-pi/sessions'));
    assert.ok(dirs.includes(path.join(os.homedir(), '.pi', 'agent', 'sessions')));
    assert.ok(dirs.includes(path.join(os.homedir(), '.omp', 'agent', 'sessions')));
    // no duplicates
    assert.equal(new Set(dirs).size, dirs.length);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

test('scanPiSessions prunes jsonl files older than since before parsing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-'));
  const oldFile = path.join(dir, 'old.jsonl');
  const newFile = path.join(dir, 'new.jsonl');

  fs.writeFileSync(oldFile, assistantLine('2026-05-01', 'umans', 99));
  fs.writeFileSync(newFile, assistantLine('2026-06-28', 'umans', 2));

  fs.utimesSync(oldFile, new Date('2026-05-01T00:00:00Z'), new Date('2026-05-01T00:00:00Z'));
  fs.utimesSync(newFile, new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDir: dir });

  assert.equal(result.totalEntries, 1);
  assert.deepEqual(result.perPath, { umans: 2 });
});

test('scanPiSessions emits provider-aware usage records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-'));
  const file = path.join(dir, 'usage.jsonl');

  fs.writeFileSync(file, assistantLine('2026-06-28', 'opencode-go', 4));
  fs.utimesSync(file, new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));

  const result = scanPiSessions('20260628', { opencodego: 'go' }, { sessionDir: dir });

  assert.equal(result.providerRecords.length, 1);
  assert.deepEqual(result.providerRecords[0], {
    date: '2026-06-28',
    model: 'test-model',
    provider: 'opencode-go',
    normalizedProvider: 'opencodego',
    pathId: 'go',
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    tokens: 3,
    cost: 4,
  });
});

test('scanPiSessions keeps files within the pruning safety window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-'));
  const boundaryFile = path.join(dir, 'boundary.jsonl');

  fs.writeFileSync(boundaryFile, assistantLine('2026-06-28', 'umans', 3));
  fs.utimesSync(boundaryFile, new Date('2026-06-27T23:30:00Z'), new Date('2026-06-27T23:30:00Z'));

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDir: dir });

  assert.equal(result.totalEntries, 1);
  assert.deepEqual(result.perPath, { umans: 3 });
});

test('aggregate never NaN-poisons sums on sparse entries', () => {
  // Hand-built or schema-drifted entries may lack cost/totalTokens. The
  // shared aggregator must treat them as 0, not propagate NaN (which
  // serializes to null and corrupts spend totals).
  const out = aggregate([
    { date: '2026-09-01', provider: 'codex', originalProvider: 'openai-codex', model: 'gpt-5.6', cost: 1.5, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { date: '2026-09-01', provider: 'codex', originalProvider: 'openai-codex', model: 'gpt-5.6', cost: undefined, inputTokens: 10, outputTokens: 5 },
  ], { codex: 'codex' });
  assert.deepEqual(out.perPath, { codex: 1.5 });
  assert.equal(out.perProvider['openai-codex'].total, 1.5);
  assert.equal(out.perProvider['openai-codex'].totalTokens, 165); // parts-sum fallback, agreeing with providerRecords
  for (const v of [...Object.values(out.perPath), ...Object.values(out.perModel)]) {
    assert.ok(Number.isFinite(v), `non-finite aggregate value: ${v}`);
  }
});

test('scanPiSessions routes a self-hosted provider to the local path via providerPathMap', () => {
  // No hard-coded host names: any provider whose providerPathMap value is
  // 'local' must land on the local path, with the raw provider name kept for
  // attribution. 'homelab-llm' is invented — the mapping is config-driven.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-local-'));
  const file = path.join(dir, 'local.jsonl');
  fs.writeFileSync(file, assistantLine('2026-06-28', 'homelab-llm', 2.5));
  fs.utimesSync(file, new Date('2026-06-28T12:00:00Z'), new Date('2026-06-28T12:00:00Z'));

  const result = scanPiSessions('20260628', { 'homelab-llm': 'local' }, { sessionDirs: [dir] });

  assert.deepEqual(result.perPath, { local: 2.5 });
  assert.equal(result.providerRecords.length, 1);
  assert.equal(result.providerRecords[0].provider, 'homelab-llm');
  assert.equal(result.providerRecords[0].pathId, 'local');
});

// --- Bounded reads and whole-file atomicity (plan 022) ----------------------

test('scanner parses multibyte characters that straddle a read window', t => {
  for (const window of READ_WINDOWS) {
    for (const token of ['é', '☃', '😀']) {
      const dir = boundaryDir(t);
      const base = messageLine({ model: token + '-tail' });
      // Everything before the token is ASCII, so its UTF-16 index is also its
      // byte offset. Padding pushes the token's first byte onto the last byte
      // of the first read window; its remaining bytes land in the next window.
      const pad = window - 1 - base.indexOf(token);
      assert.ok(pad > 0, 'fixture must pad the line up to the window edge');
      assert.ok(Buffer.byteLength(token) > 1);
      const model = 'p'.repeat(pad) + token + '-tail';
      fs.writeFileSync(
        path.join(dir, 'unicode.jsonl'),
        messageLine({ model }) + '\n' + messageLine({ model: 'after-token' }) + '\n' + messageLine({ model: 'final-no-newline' }),
      );
      assert.deepEqual(
        walkSessionDir(dir, {}).map(e => e.model),
        [model, 'after-token', 'final-no-newline'],
        `window ${window}, token ${token}`,
      );
    }
  }
});

test('scanner parses a header and CRLF pairs that straddle a read window', t => {
  for (const window of READ_WINDOWS) {
    const dir = boundaryDir(t);
    const id = `crlf-${window}`;
    // The header occupies exactly window - 1 bytes, so its '\r' is the last
    // byte of the first window and its '\n' opens the second.
    const header = headerLineOfLength(window - 1, id);
    assert.equal(Buffer.byteLength(header), window - 1);
    fs.writeFileSync(
      path.join(dir, 'crlf.jsonl'),
      header + '\r\n' + messageLine({ model: 'crlf-mid' }) + '\r\n' + messageLine({ model: 'crlf-final' }) + '\r',
    );
    const entries = walkSessionDir(dir, {});
    assert.deepEqual(entries.map(e => e.model), ['crlf-mid', 'crlf-final'], `window ${window}`);
    assert.equal(entries[0].sessionId, id, 'a header split by the window boundary must still set the session id');
  }
});

test('scanner skips malformed lines and invalid UTF-8 that straddle a read window', t => {
  for (const window of READ_WINDOWS) {
    const dir = boundaryDir(t);
    // Header of window - 2 bytes plus its '\n' leaves the next line starting at
    // the last byte of the first window.
    const header = headerLineOfLength(window - 2, 'malformed');
    const broken = '{"type":"message","message":{"role":"assistant","model":"' + 'b'.repeat(30);
    fs.writeFileSync(path.join(dir, 'broken.jsonl'), header + '\n' + broken + '\n' + messageLine({ model: 'survivor' }) + '\n');
    assert.deepEqual(walkSessionDir(dir, {}).map(e => e.model), ['survivor'], `window ${window}`);

    const bytesDir = boundaryDir(t);
    const bytesHeader = Buffer.from(headerLineOfLength(window - 2, 'invalid-bytes') + '\n', 'utf8');
    assert.equal(bytesHeader.length, window - 1);
    fs.writeFileSync(path.join(bytesDir, 'bytes.jsonl'), Buffer.concat([
      bytesHeader,
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from('\n' + messageLine({ model: 'after-invalid-bytes' }) + '\n', 'utf8'),
    ]));
    assert.deepEqual(walkSessionDir(bytesDir, {}).map(e => e.model), ['after-invalid-bytes'], `window ${window}`);
  }
});

test('scanner keeps legitimate long lines intact instead of truncating them', t => {
  const dir = boundaryDir(t);
  const model = 'long-' + 'z'.repeat(300_000);
  const line = messageLine({ model });
  assert.ok(Buffer.byteLength(line) > 300_000);
  fs.writeFileSync(path.join(dir, 'long.jsonl'), line + '\n' + messageLine({ model: 'tail' }));
  const entries = parseSessionFile(path.join(dir, 'long.jsonl'));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].model, model, 'long line must survive intact — no cap, no silent truncation');
  assert.equal(entries[1].model, 'tail', 'final line without a newline must still be parsed');
});

test('a read error yields no partial file result', t => {
  const dir = boundaryDir(t);
  const failing = path.join(dir, 'failing.jsonl');
  const healthy = path.join(dir, 'healthy.jsonl');
  // Longer than one read window, so a failure can land after entries parsed.
  fs.writeFileSync(
    failing,
    messageLine({ model: 'before-failure' }) + '\n' + messageLine({ model: 'long-' + 'y'.repeat(80 * 1024) }) + '\n' + messageLine({ model: 'never-reached' }) + '\n',
  );
  fs.writeFileSync(healthy, messageLine({ model: 'healthy' }) + '\n');
  assert.equal(parseSessionFile(failing).length, 3, 'baseline read without the injected failure');

  const realOpen = fs.openSync;
  const realRead = fs.readSync;
  const openedPath = new Map();
  const readCount = new Map();
  fs.openSync = (target, ...rest) => {
    const fd = realOpen.call(fs, target, ...rest);
    openedPath.set(fd, target);
    readCount.set(fd, 0);
    return fd;
  };
  fs.readSync = (fd, ...rest) => {
    const reads = (readCount.get(fd) || 0) + 1;
    readCount.set(fd, reads);
    if (openedPath.get(fd) === failing && reads > 1) {
      const err = new Error('EIO: simulated read failure');
      err.code = 'EIO';
      throw err;
    }
    return realRead.call(fs, fd, ...rest);
  };
  try {
    assert.throws(() => parseSessionFile(failing), /simulated read failure/);
    // The walker skips the unreadable file entirely: entries parsed before the
    // failure must not surface as a partial result.
    assert.deepEqual(walkSessionDir(dir, {}).map(e => e.model), ['healthy']);
  } finally {
    fs.openSync = realOpen;
    fs.readSync = realRead;
  }
});

test('scanPiSessions walks a wide nested store without dropping entries', t => {
  const root = boundaryDir(t);
  const mtime = new Date('2026-06-28T12:00:00Z');
  const sessionIds = [];
  const branch = (base, depth) => {
    for (let b = 0; b < 3; b += 1) {
      const dir = path.join(base, `d${b}`);
      fs.mkdirSync(dir);
      for (let f = 0; f < 3; f += 1) {
        const file = path.join(dir, `s${f}.jsonl`);
        const id = `wide-${sessionIds.length}`;
        sessionIds.push(id);
        fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-06-28T12:00:00.000Z' }) + '\n' + assistantLine('2026-06-28', 'umans', 1));
        fs.utimesSync(file, mtime, mtime);
      }
      if (depth > 1) branch(dir, depth - 1);
    }
  };
  branch(root, 3);

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [root] });
  assert.equal(result.totalEntries, sessionIds.length);
  assert.deepEqual(result.perPath, { umans: sessionIds.length });
});

test('walkSessionDir collects more entries than the argument-spread limit allows', t => {
  // 200k entries in ONE subdirectory: the previous push(...subEntries)
  // collector threw RangeError (Maximum call stack size exceeded) here instead
  // of returning results.
  const root = boundaryDir(t);
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  const line = messageLine() + '\n';
  const perFile = 5000;
  const files = 40;
  for (let f = 0; f < files; f += 1) {
    fs.writeFileSync(path.join(nested, `s${f}.jsonl`), line.repeat(perFile));
  }
  assert.equal(walkSessionDir(root, {}).length, perFile * files);
});

// --- Transcript copy accounting (plan 032) ---------------------------------

// One numbered assistant turn: distinct tokens and cost per turn, so a single
// dropped or duplicated turn changes every asserted total.
function turnLine(date, n) {
  return JSON.stringify({
    type: 'message',
    timestamp: `${date}T12:00:00.000Z`,
    message: {
      role: 'assistant',
      provider: 'umans',
      model: 'test-model',
      usage: { cost: { total: n }, input: n * 100, output: n * 10, cacheRead: 0, cacheWrite: 0 },
    },
  });
}

function sessionHeader(id, date = '2026-06-28') {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: `${date}T12:00:00.000Z` });
}

// Temp session store. Cleanup is registered on the test context so it runs even
// when an assertion fails part way through.
function storeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-copies-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Write a session file and pin its mtime inside the scan window, so mtime
// pruning never decides the outcome of an accounting assertion.
function writeSession(file, lines, mtime = '2026-06-28T12:00:00Z') {
  fs.writeFileSync(file, lines.join('\n') + '\n');
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
}

test('scanPiSessions counts every assistant turn in one transcript', t => {
  const dir = storeDir(t);
  writeSession(path.join(dir, 'multi.jsonl'), [
    sessionHeader('session-multi'),
    turnLine('2026-06-28', 1),
    turnLine('2026-06-28', 2),
    turnLine('2026-06-28', 3),
  ]);

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [dir] });

  // Accounting grain is the assistant message: three turns, not one.
  assert.equal(result.totalEntries, 3);
  assert.deepEqual(result.perPath, { umans: 6 });
  assert.equal(result.totalCost, 6);
  assert.equal(result.providerRecords.length, 1);
  assert.deepEqual(result.providerRecords[0], {
    date: '2026-06-28',
    model: 'test-model',
    provider: 'umans',
    normalizedProvider: 'umans',
    pathId: 'umans',
    inputTokens: 600,
    outputTokens: 60,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    tokens: 660,
    cost: 6,
  });
  assert.equal(result.perProvider.umans.totalTokens, 660);
});

test('scanPiSessions keeps every turn of the first store and drops a diverged copy', t => {
  const ssot = storeDir(t);
  const subset = storeDir(t);
  writeSession(path.join(ssot, 'shared.jsonl'), [
    sessionHeader('session-shared'),
    turnLine('2026-06-28', 1),
    turnLine('2026-06-28', 2),
  ]);
  // The same intrinsic session with diverged values: last-write-wins would
  // count the copy's single turn, a merge would count four entries or add 3+9.
  writeSession(path.join(subset, 'shared.jsonl'), [
    sessionHeader('session-shared'),
    turnLine('2026-06-28', 9),
  ]);

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [ssot, subset] });

  assert.equal(result.totalEntries, 2);
  assert.deepEqual(result.perPath, { umans: 3 });
  assert.equal(result.providerRecords[0].tokens, 330);
  assert.equal(result.providerRecords[0].inputTokens, 300);
});

test('scanPiSessions drops transcript copies inside one store, nested dirs included', t => {
  const dir = storeDir(t);
  const nested = path.join(dir, 'archive');
  fs.mkdirSync(nested);
  const lines = [
    sessionHeader('session-twin'),
    turnLine('2026-06-28', 1),
    turnLine('2026-06-28', 2),
    turnLine('2026-06-28', 3),
  ];
  writeSession(path.join(dir, 'original.jsonl'), lines);
  writeSession(path.join(dir, 'copy.jsonl'), lines);
  writeSession(path.join(nested, 'older-copy.jsonl'), lines);

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [dir] });

  // Whichever copy wins, one copy counts: three turns, never nine.
  assert.equal(result.totalEntries, 3);
  assert.deepEqual(result.perPath, { umans: 6 });
  assert.equal(result.totalCost, 6);
  assert.equal(result.providerRecords.length, 1);
  assert.equal(result.providerRecords[0].tokens, 660);
});

test('scanPiSessions keeps a qualifying later turn when the first turn predates the cutoff', t => {
  const dir = storeDir(t);
  const later = storeDir(t);
  writeSession(path.join(dir, 'spanning.jsonl'), [
    sessionHeader('session-spanning'),
    turnLine('2026-05-01', 5),
    turnLine('2026-06-28', 2),
  ]);
  // A copy whose only turn is inside the window must still be dropped: the copy
  // decision happens before date filtering.
  writeSession(path.join(later, 'spanning-copy.jsonl'), [
    sessionHeader('session-spanning'),
    turnLine('2026-06-28', 7),
  ]);

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [dir, later] });

  assert.equal(result.totalEntries, 1);
  assert.deepEqual(result.perPath, { umans: 2 });
  assert.equal(result.providerRecords[0].date, '2026-06-28');
  assert.equal(result.providerRecords[0].tokens, 220);
});

test('scanPiSessions keeps every turn of a headerless transcript and dedupes its basename copies', t => {
  // No session header: identity stays the basename, as before.
  const ssot = storeDir(t);
  const subset = storeDir(t);
  writeSession(path.join(ssot, 'legacy.jsonl'), [turnLine('2026-06-28', 1), turnLine('2026-06-28', 2)]);
  writeSession(path.join(subset, 'legacy.jsonl'), [turnLine('2026-06-28', 8)]);

  const result = scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [ssot, subset] });

  assert.equal(result.totalEntries, 2);
  assert.deepEqual(result.perPath, { umans: 3 });
  assert.equal(result.providerRecords[0].tokens, 330);
});

test('a consumer failure on a session batch is not swallowed as a file error', t => {
  const dir = storeDir(t);
  writeSession(path.join(dir, 'a.jsonl'), [sessionHeader('session-consumer'), turnLine('2026-06-28', 1)]);
  writeSession(path.join(dir, 'b.jsonl'), [sessionHeader('session-consumer-2'), turnLine('2026-06-28', 1)]);

  // The scanner claims a session identity with Set.add. A failure there is a
  // consumer bug: it has to surface, not be mistaken for an unreadable file and
  // skipped, which would return a result that silently drops the transcript.
  const realAdd = Set.prototype.add;
  Set.prototype.add = function add(value) {
    if (typeof value === 'string' && value.startsWith('session-consumer')) {
      throw new Error(`consumer bug: ${value}`);
    }
    return realAdd.call(this, value);
  };
  try {
    assert.throws(
      () => scanPiSessions('20260628', { umans: 'umans' }, { sessionDirs: [dir] }),
      /consumer bug: session-consumer/,
    );
  } finally {
    Set.prototype.add = realAdd;
  }
});
