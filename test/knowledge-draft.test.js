'use strict';
/**
 * Drafting contract — the evidence bundle a model sees, and the strict reply
 * rules that keep a model from doing anything except proposing one small patch.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadStore } = require('../src/knowledge/store.js');
const draft = require('../src/knowledge/draft.js');
const events = require('../src/knowledge/events.js');

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-draft-'));
  const files = {
    'artifacts/pointers/rev.json': {
      id: 'rev',
      owner: 'data-platform',
      target: 'bigquery.billing.revenue_daily',
      access_method: 'bigquery client',
      auth_ref: 'mcp:bigquery-prod',
      semantics: 'one row per customer per day',
      ttl_days: 7,
      retrieved_at: '2026-11-01',
    },
    'artifacts/skills/report.json': {
      id: 'report',
      owner: 'finance-ops',
      trigger: 'build the monthly revenue report',
      does_not_apply: ['ad hoc questions'],
      oracle: 'deterministic',
      definition_of_done: 'total reconciles to the ledger',
      stop_conditions: ['drift above tolerance'],
      depends_on: ['rev'],
      steps: [{ action: 'build', verify: 'reconciles' }],
      verified_at: '2026-11-20',
    },
  };
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return loadStore(root);
}

const item = {
  key: 'stale_pointer:rev',
  code: 'stale_pointer',
  artifact: 'rev',
  owner: 'data-platform',
  cause: 'wrong',
  needs: 'live-data',
  autonomy: 'propose',
  detail: 'age 22d exceeds ttl 7d',
  question: 'Re-resolve this pointer against the source and refresh its semantics.',
};

const goodReply = {
  patch: { semantics: 'one row per customer per day, now with account_type' },
  rationale: 'The semantics omit account_type, so an agent would include internal test accounts.',
  confidence: 'medium',
};

test('the bundle redacts credentials and stays bounded', () => {
  const store = makeStore();
  const request = draft.buildRequest(store, item, { today: '2026-12-01' });
  assert.equal(request.artifact.body.auth_ref, '[redacted]');
  assert.ok(draft.sizeOf(request) < 4000, 'bundle was ' + draft.sizeOf(request) + ' chars');
  assert.equal(request.owner, 'data-platform');
  assert.equal(request.finding.code, 'stale_pointer');
});

test('the bundle carries only related artifacts, not the whole store', () => {
  const store = makeStore();
  const request = draft.buildRequest(store, item, { today: '2026-12-01' });
  assert.deepEqual(request.related.map((entry) => entry.id), ['report']);
  assert.ok(request.related[0].summary.length <= 400);
});

test('recent corrections are included so the draft can cite evidence', () => {
  const store = makeStore();
  events.recordCorrection(store.root, 'rev', { run: 'r1', note: 'old column name returned nulls' });
  const request = draft.buildRequest(store, item, { today: '2026-12-01' });
  assert.equal(request.recent_corrections.length, 1);
  assert.match(request.recent_corrections[0].note, /returned nulls/);
});

test('a reply cannot change identity, ownership, or invent fields', () => {
  const store = makeStore();
  const artifact = store.artifacts.get('rev');
  const verdict = draft.validateReply(
    { patch: { id: 'other', owner: 'me', invented: true }, rationale: 'because because because' },
    artifact,
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join(' '), /may not change id/);
  assert.match(verdict.errors.join(' '), /may not reassign ownership/);
  assert.match(verdict.errors.join(' '), /invents a field/);
});

test('a chatty reply is rejected rather than parsed leniently', () => {
  const store = makeStore();
  const verdict = draft.validateReply(
    { patch: { ttl_days: 14 }, rationale: 'a sufficiently long rationale here', extra_commentary: 'hello' },
    store.artifacts.get('rev'),
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join(' '), /unexpected key: extra_commentary/);
});

test('a thin rationale or an empty patch is rejected', () => {
  const store = makeStore();
  const artifact = store.artifacts.get('rev');
  assert.equal(draft.validateReply({ patch: { ttl_days: 14 }, rationale: 'short' }, artifact).ok, false);
  assert.equal(draft.validateReply({ patch: {}, rationale: 'a sufficiently long rationale here' }, artifact).ok, false);
});

test('an oversized patch is rejected', () => {
  const store = makeStore();
  const huge = { semantics: 'x'.repeat(draft.MAX_PATCH_BYTES + 100) };
  const verdict = draft.validateReply({ patch: huge, rationale: 'a sufficiently long rationale here' }, store.artifacts.get('rev'));
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join(' '), /exceeds/);
});

test('a valid reply becomes a pending proposal and never touches the artifact', () => {
  const store = makeStore();
  const before = fs.readFileSync(path.join(store.root, 'artifacts', 'pointers', 'rev.json'), 'utf8');
  const proposal = draft.toProposal(store, item, goodReply);

  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.created_by, 'curator-draft');
  assert.equal(proposal.confidence, 'medium');
  assert.deepEqual(proposal.finding, { code: 'stale_pointer', detail: item.detail });
  assert.equal(proposal.verification, null);

  const after = fs.readFileSync(path.join(store.root, 'artifacts', 'pointers', 'rev.json'), 'utf8');
  assert.equal(after, before, 'a draft must not modify the artifact');
});

test('an invalid reply throws instead of creating a proposal', () => {
  const store = makeStore();
  assert.throws(
    () => draft.toProposal(store, item, { patch: { id: 'x' }, rationale: 'a sufficiently long rationale here' }),
    /reply rejected/,
  );
});

test('non-JSON transport output is a clear failure, not a crash', () => {
  const parsed = draft.parseReply('Sure! Here is the patch you asked for:');
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /reply is not JSON/);
});

test('the rendered prompt hides credentials and states the contract', () => {
  const store = makeStore();
  const prompt = draft.renderPrompt(draft.buildRequest(store, item, { today: '2026-12-01' }));
  assert.match(prompt, /\[redacted\]/);
  assert.doesNotMatch(prompt, /mcp:bigquery-prod/);
  assert.match(prompt, /Reply with JSON only/);
});
