'use strict';
/**
 * Antigravity brain scanner — how transcript.jsonl files become provider
 * records.
 *
 * Every path the scanner defaults to is derived from HOME at require time
 * (`ANTIGRAVITY_BRAIN_DIRS`, `ANTIGRAVITY_SETTINGS`, the proxy usage log), so
 * the temp home is installed before the module is loaded. Passing `brainDirs`
 * explicitly does not stop `buildModelTimeline` from reading the default
 * settings file, which is why the settings fixture also lives under that home.
 *
 * The transcripts here are synthetic: two-to-four lines each, no live sessions,
 * no proxy, no CLI launches.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-scanner-'));
const HOME = path.join(TMP, 'home');
const SETTINGS_DIR = path.join(HOME, '.gemini', 'antigravity-cli');
const USAGE_LOG = path.join(TMP, 'antigravity-usage', 'usage.jsonl');

const savedHome = process.env.HOME;
const savedUsageLog = process.env.ANTIGRAVITY_USAGE_LOG;

fs.mkdirSync(SETTINGS_DIR, { recursive: true });
process.env.HOME = HOME;
process.env.ANTIGRAVITY_USAGE_LOG = USAGE_LOG;

const {
  scanAntigravitySessions,
  parseBrainTranscript,
  readSettingsModel,
} = require('../src/lib/antigravity-scanner.js');

after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUsageLog === undefined) delete process.env.ANTIGRAVITY_USAGE_LOG;
  else process.env.ANTIGRAVITY_USAGE_LOG = savedUsageLog;
  fs.rmSync(TMP, { recursive: true, force: true });
});

let brainCounter = 0;

/** A fresh brain root under `<tmp>/.gemini/<label>/`, as the real layout looks. */
function brainDir(t, label = 'antigravity-cli') {
  brainCounter += 1;
  const dir = path.join(TMP, '.gemini', label, 'brain-' + brainCounter);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A brain root outside any `.gemini` directory, cleaned up with the test. */
function scratchDir(t) {
  brainCounter += 1;
  const dir = path.join(TMP, 'scratch', 'brain-' + brainCounter);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One JSONL line. */
function step(createdAt, source) {
  return JSON.stringify({ created_at: createdAt, source });
}

/** A session directory with a transcript, nested or at the session root. */
function writeSession(dir, name, lines, nested = true) {
  const file = nested
    ? path.join(dir, name, '.system_generated', 'logs', 'transcript.jsonl')
    : path.join(dir, name, 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function writeSettings(model) {
  fs.mkdirSync(SETTINGS_DIR, { recursive: true });
  fs.writeFileSync(path.join(SETTINGS_DIR, 'settings.json'), JSON.stringify({ model }));
}

function clearSettings() {
  fs.rmSync(path.join(SETTINGS_DIR, 'settings.json'), { force: true });
}

function writeUsageLog(entries) {
  fs.mkdirSync(path.dirname(USAGE_LOG), { recursive: true });
  fs.writeFileSync(USAGE_LOG, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
}

function clearUsageLog() {
  fs.rmSync(USAGE_LOG, { force: true });
}

test('one brain transcript becomes one provider record for its first day', (t) => {
  writeSettings('Claude Sonnet 4.6 (Thinking)');
  clearUsageLog();
  const brain = brainDir(t);
  writeSession(brain, 'session-a', [
    step('2026-01-05T09:00:00Z', 'MODEL'),
    step('2026-01-05T09:01:00Z', 'USER'),
    step('2026-01-05T09:05:00Z', 'MODEL'),
  ]);

  const result = scanAntigravitySessions(null, { brainDirs: [brain] });

  assert.equal(result.model, 'claude-sonnet-4-6:thinking');
  assert.deepEqual(result.providerRecords, [
    {
      date: '2026-01-05',
      model: 'claude-sonnet-4-6:thinking',
      provider: 'antigravity',
      normalizedProvider: 'antigravity',
      pathId: 'antigravity',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      tokens: 0,
      cost: 0,
    },
  ]);
  assert.equal(result.totalSessions, 1);
  assert.equal(result.totalModelSteps, 2);
  assert.equal(result.usageLogEntries, 0);
  // Session-level detail stays in `sessions`; records carry one row per day.
  assert.deepEqual(result.sessions, [
    {
      date: '2026-01-05',
      sessionId: 'session-a',
      modelSteps: 2,
      totalSteps: 3,
      firstTs: '2026-01-05T09:00:00Z',
      lastTs: '2026-01-05T09:05:00Z',
      source: 'antigravity-cli',
    },
  ]);
});

test('sessions on the same day aggregate, and a root-level transcript is found', (t) => {
  writeSettings('Claude Sonnet 4.6');
  clearUsageLog();
  const brain = brainDir(t);
  writeSession(brain, 'nested', [
    step('2026-01-05T10:00:00Z', 'MODEL'),
    step('2026-01-05T10:02:00Z', 'MODEL'),
  ]);
  writeSession(
    brain,
    'flat',
    [step('2026-01-05T11:00:00Z', 'MODEL'), step('2026-01-05T11:01:00Z', 'USER')],
    false,
  );
  writeSession(brain, 'earlier', [step('2026-01-04T08:00:00Z', 'MODEL')]);
  // A session directory with no transcript and a stray file are both ignored.
  fs.mkdirSync(path.join(brain, 'no-transcript'), { recursive: true });
  fs.writeFileSync(path.join(brain, 'notes.txt'), 'not a session\n');

  const result = scanAntigravitySessions(null, { brainDirs: [brain] });

  assert.deepEqual(
    result.providerRecords.map((record) => [record.date, record.model, record.tokens, record.cost]),
    [
      ['2026-01-04', 'claude-sonnet-4-6', 0, 0],
      ['2026-01-05', 'claude-sonnet-4-6', 0, 0],
    ],
  );
  assert.equal(result.totalSessions, 3);
  assert.equal(result.totalModelSteps, 4);
  // Aggregated metadata is internal: it must not leak into the records.
  assert.equal(Object.hasOwn(result.providerRecords[1], '_sessionCount'), false);
  assert.equal(Object.hasOwn(result.providerRecords[1], '_modelSteps'), false);
  assert.deepEqual(
    result.sessions.map((session) => session.sessionId),
    ['earlier', 'flat', 'nested'],
  );
});

test('malformed lines are skipped; a session with no timestamp yields no session', (t) => {
  writeSettings('Claude Sonnet 4.6');
  clearUsageLog();
  const brain = brainDir(t);
  writeSession(brain, 'mixed', [
    'not json at all',
    '{}',
    step('2026-01-06T01:00:00Z', 'MODEL'),
    '', // blank lines are dropped before parsing
  ]);

  const result = scanAntigravitySessions(null, { brainDirs: [brain] });
  assert.equal(result.sessions.length, 1);
  assert.deepEqual(result.sessions[0], {
    date: '2026-01-06',
    sessionId: 'mixed',
    modelSteps: 1,
    totalSteps: 2, // the malformed line and the blank line do not count
    firstTs: '2026-01-06T01:00:00Z',
    lastTs: '2026-01-06T01:00:00Z',
    source: 'antigravity-cli',
  });

  const undated = brainDir(t);
  writeSession(undated, 'undated', ['{"source":"MODEL"}', 'garbage']);
  const undatedResult = scanAntigravitySessions(null, { brainDirs: [undated] });
  assert.deepEqual(undatedResult.providerRecords, []);
  assert.equal(undatedResult.totalSessions, 0);

  const emptyFile = path.join(brain, 'empty.jsonl');
  fs.writeFileSync(emptyFile, '');
  assert.equal(parseBrainTranscript(emptyFile), null);
  assert.equal(parseBrainTranscript(path.join(brain, 'missing.jsonl')), null);
});

test('since drops sessions whose first step is earlier', (t) => {
  writeSettings('Claude Sonnet 4.6');
  clearUsageLog();
  const brain = brainDir(t);
  writeSession(brain, 'older', [step('2026-01-03T08:00:00Z', 'MODEL')]);
  writeSession(brain, 'newer', [step('2026-01-05T08:00:00Z', 'MODEL')]);

  const filtered = scanAntigravitySessions('2026-01-05', { brainDirs: [brain] });
  assert.deepEqual(filtered.sessions.map((session) => session.sessionId), ['newer']);

  // The boundary day is kept.
  const inclusive = scanAntigravitySessions('2026-01-03', { brainDirs: [brain] });
  assert.deepEqual(inclusive.sessions.map((session) => session.sessionId), ['older', 'newer']);
});

test('the source label comes from the .gemini subdirectory and defaults to antigravity', (t) => {
  writeSettings('Claude Sonnet 4.6');
  clearUsageLog();
  const ide = brainDir(t, 'antigravity-ide');
  writeSession(ide, 'ide-session', [step('2026-01-05T09:00:00Z', 'MODEL')]);

  const elsewhere = scratchDir(t);
  writeSession(elsewhere, 'core-session', [step('2026-01-05T09:00:00Z', 'MODEL')]);

  const result = scanAntigravitySessions(null, { brainDirs: [ide, elsewhere] });
  assert.deepEqual(
    result.sessions.map((session) => session.source),
    ['antigravity-ide', 'antigravity'],
  );
});

test('settings decide the model label, with a documented fallback', (t) => {
  clearSettings();
  assert.equal(readSettingsModel(), null);

  writeSettings('Claude Sonnet 4.6 (Thinking)');
  assert.equal(readSettingsModel(), 'claude-sonnet-4-6:thinking');

  // An unknown display name is lower-cased and used as-is, not dropped.
  writeSettings('Mystery Model 7');
  assert.equal(readSettingsModel(), 'mystery model 7');

  clearUsageLog();
  const brain = brainDir(t);
  writeSession(brain, 'session', [step('2026-01-05T09:00:00Z', 'MODEL')]);
  assert.equal(scanAntigravitySessions(null, { brainDirs: [brain] }).model, 'mystery model 7');

  // With no settings at all the scan falls back to a stable default model key.
  clearSettings();
  assert.equal(scanAntigravitySessions(null, { brainDirs: [brain] }).model, 'claude-sonnet-4-6');
});

test('the proxy usage log supplies real token counts and a derived cost', (t) => {
  writeSettings('Claude Sonnet 4.6');
  const brain = brainDir(t);
  writeSession(brain, 'session', [step('2026-01-05T09:00:00Z', 'MODEL')]);
  writeUsageLog([
    { timestamp: '2026-01-05T09:00:00Z', model: 'claude-sonnet-4-6', inputTokens: 1000, outputTokens: 500 },
    { timestamp: '2026-01-06T09:00:00Z', model: 'claude-sonnet-4-6', inputTokens: 10000, outputTokens: 1000 },
  ]);

  const result = scanAntigravitySessions(null, {
    brainDirs: [brain],
    pricingModels: { 'claude-sonnet-4-6': { openrouter: { input: 3, output: 15, cache: 0 } } },
  });

  // 1000 in @ $3/Mtok + 500 out @ $15/Mtok = $0.0105, rounded to cents.
  // 10000 in @ $3/Mtok + 1000 out @ $15/Mtok = $0.045, rounded to cents.
  assert.deepEqual(
    result.providerRecords.map((record) => [
      record.date,
      record.inputTokens,
      record.outputTokens,
      record.tokens,
      record.cost,
    ]),
    [
      ['2026-01-05', 1000, 500, 1500, 0.01],
      ['2026-01-06', 10000, 1000, 11000, 0.05],
    ],
  );
  assert.equal(result.usageLogEntries, 2);
  for (const record of result.providerRecords) {
    assert.equal(Object.hasOwn(record, '_usageLogEntries'), false);
  }

  // A date with no brain session still shows up while the log covers it.
  const later = scanAntigravitySessions('2026-01-06', {
    brainDirs: [brain],
    pricingModels: { 'claude-sonnet-4-6': { openrouter: { input: 3, output: 15, cache: 0 } } },
  });
  assert.deepEqual(
    later.providerRecords.map((record) => [record.date, record.tokens]),
    [['2026-01-06', 11000]],
  );
});
