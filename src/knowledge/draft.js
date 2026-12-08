'use strict';
/**
 * Drafting seam for tacit and authority items.
 *
 * The one step that needs a model is proposing a patch when a finding is not
 * mechanically fixable. This module keeps that model outside the process:
 *
 *   buildRequest()  bounded evidence bundle, secrets redacted
 *   validateReply() strict contract, rejects anything that is not one small patch
 *   toProposal()    hands a valid reply to the transaction layer, which can refuse
 *
 * A drafter (any CLI that reads stdin and writes a JSON reply) never gets file
 * write access. Everything it says becomes a proposal, subject to verification,
 * the oracle gate, and the human-edit check.
 */

const curator = require('./curator.js');
const events = require('./events.js');
const { refsOf } = require('./store.js');
const { impact } = require('./lineage.js');

const SCHEMA_VERSION = 1;
const MAX_PATCH_BYTES = 4000;
const MAX_RELATED = 8;
const MAX_RELATED_CHARS = 400;
const MAX_CORRECTIONS = 5;

const RULES = [
  'Propose the smallest patch that removes the cause. One artifact, few fields.',
  'Never change id, kind, version, or owner. Moving knowledge is a new artifact.',
  'Do not delete discriminators, does_not_apply entries, or stop_conditions to make a test pass.',
  'Prefer a stop_condition or a does_not_apply entry over prose that an agent must interpret.',
  'If the evidence does not settle the question, reply with an empty patch and say what is missing.',
];

const OUTPUT_CONTRACT = {
  patch: 'object: the fields to change, values merged over the current artifact',
  rationale: 'string: at least 20 characters, why this patch and why not the alternative',
  confidence: 'one of low, medium, high',
  missing: 'optional string: what evidence would be needed to do better',
};

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = ['auth_ref', 'token', 'secret', 'password'].includes(key) ? '[redacted]' : redact(inner);
    }
    return out;
  }
  return value;
}

function summarizeArtifact(artifact) {
  const data = artifact.data;
  const text = data.trigger || data.statement || data.semantics || data.reason || '';
  return {
    id: artifact.id,
    kind: artifact.kind,
    summary: String(text).slice(0, MAX_RELATED_CHARS),
  };
}

/** The artifact, its direct relations, and the corrections that motivate the fix. */
function relatedArtifacts(store, artifactId) {
  const ids = new Set();
  const self = store.artifacts.get(artifactId);
  if (self) for (const ref of refsOf(self.data)) if (store.artifacts.has(ref)) ids.add(ref);
  for (const dependent of impact(store, artifactId)) ids.add(dependent);
  ids.delete(artifactId);
  return [...ids]
    .slice(0, MAX_RELATED)
    .map((id) => summarizeArtifact(store.artifacts.get(id)))
    .filter(Boolean);
}

function recentCorrections(store, artifactId) {
  return events
    .corrections(store.root)
    .filter((event) => event.artifact === artifactId)
    .slice(-MAX_CORRECTIONS)
    .map((event) => ({ ts: event.ts, run: event.run || null, note: event.note || null }));
}

function buildRequest(store, item, options) {
  const opts = options || {};
  const artifact = store.artifacts.get(String(item.artifact).split(',')[0]);
  if (!artifact) throw new Error('unknown artifact for item: ' + item.artifact);
  return {
    schema_version: SCHEMA_VERSION,
    task: 'Propose one minimal patch to this knowledge artifact.',
    finding: {
      code: item.code,
      detail: item.detail,
      cause: item.cause,
      question: item.question || null,
      needs: item.needs,
    },
    owner: item.owner,
    rules: RULES,
    artifact: { id: artifact.id, kind: artifact.kind, body: redact(artifact.data) },
    related: relatedArtifacts(store, artifact.id),
    recent_corrections: recentCorrections(store, artifact.id),
    output_contract: OUTPUT_CONTRACT,
    today: opts.today || new Date().toISOString().slice(0, 10),
  };
}

/** Human-readable form, for transports that take text rather than JSON. */
function renderPrompt(request) {
  return [
    request.task,
    '',
    'Rules:',
    ...request.rules.map((rule) => '- ' + rule),
    '',
    'Finding:',
    JSON.stringify(request.finding, null, 2),
    '',
    'Owner: ' + request.owner,
    '',
    'Artifact:',
    JSON.stringify(request.artifact, null, 2),
    '',
    'Related artifacts:',
    JSON.stringify(request.related, null, 2),
    '',
    'Recent corrections:',
    JSON.stringify(request.recent_corrections, null, 2),
    '',
    'Reply with JSON only, matching:',
    JSON.stringify(request.output_contract, null, 2),
  ].join('\n');
}

const ALLOWED_REPLY_KEYS = new Set(['patch', 'rationale', 'confidence', 'missing']);
const CONFIDENCE = new Set(['low', 'medium', 'high']);

/** Strict contract. Anything chatty, oversized, or identity-changing is rejected. */
function validateReply(reply, artifact) {
  const errors = [];
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    return { ok: false, errors: ['reply must be a JSON object'] };
  }
  for (const key of Object.keys(reply)) {
    if (!ALLOWED_REPLY_KEYS.has(key)) errors.push('unexpected key: ' + key);
  }
  const patch = reply.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    errors.push('patch must be an object');
  } else {
    if (Object.keys(patch).length === 0) errors.push('patch is empty, so there is nothing to propose');
    if (JSON.stringify(patch).length > MAX_PATCH_BYTES) errors.push('patch exceeds ' + MAX_PATCH_BYTES + ' bytes');
    for (const field of Object.keys(patch)) {
      if (['id', 'kind', 'version'].includes(field)) errors.push('patch may not change ' + field);
      else if (!Object.hasOwn(artifact.data, field)) errors.push('patch invents a field: ' + field);
    }
    if (patch.owner !== undefined && patch.owner !== artifact.data.owner) {
      errors.push('patch may not reassign ownership');
    }
  }
  if (typeof reply.rationale !== 'string' || reply.rationale.trim().length < 20) {
    errors.push('rationale must be at least 20 characters');
  }
  if (reply.confidence !== undefined && !CONFIDENCE.has(reply.confidence)) {
    errors.push('confidence must be low, medium, or high');
  }
  if (reply.missing !== undefined && typeof reply.missing !== 'string') {
    errors.push('missing must be a string');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    patch: reply.patch,
    rationale: reply.rationale.trim(),
    confidence: reply.confidence || null,
    missing: reply.missing || null,
  };
}

function parseReply(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: 'reply is not JSON: ' + err.message };
  }
}

/**
 * Turn a validated reply into a pending proposal. Refuses when nothing would
 * change, because an empty diff is noise in the review queue.
 */
function toProposal(store, item, reply, options) {
  const opts = options || {};
  const artifact = store.artifacts.get(String(item.artifact).split(',')[0]);
  if (!artifact) throw new Error('unknown artifact for item: ' + item.artifact);
  const verdict = validateReply(reply, artifact);
  if (!verdict.ok) {
    const error = new Error('reply rejected: ' + verdict.errors.join('; '));
    error.errors = verdict.errors;
    throw error;
  }
  const changes = Object.keys(verdict.patch);
  if (changes.length === 0) throw new Error('reply changes nothing');

  const proposal = curator.createProposal(store, {
    artifact: artifact.id,
    patch: verdict.patch,
    reason: verdict.rationale,
    evidence: [item.key].concat(verdict.missing ? ['missing: ' + verdict.missing] : []),
    created_by: opts.createdBy || 'curator-draft',
    extra: {
      key: item.key,
      confidence: verdict.confidence,
      missing: verdict.missing,
      finding: { code: item.code, detail: item.detail },
    },
  });
  return proposal;
}

function sizeOf(request) {
  return JSON.stringify(request).length;
}

module.exports = {
  MAX_PATCH_BYTES,
  OUTPUT_CONTRACT,
  RULES,
  SCHEMA_VERSION,
  buildRequest,
  parseReply,
  redact,
  renderPrompt,
  sizeOf,
  toProposal,
  validateReply,
};
