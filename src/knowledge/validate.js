'use strict';
/**
 * Artifact validation — every rule here exists because omitting the field
 * caused a real agent failure, not because the schema looks nicer with it.
 *
 * The load-bearing rules:
 *   - a skill must say when it does NOT apply (selection is exclusion)
 *   - a step must carry a verification, or it is an instruction to hope
 *   - a skill must declare an oracle, because the oracle decides autonomy
 *   - a pointer must not carry data, only an access method and semantics
 *   - a deviation must carry a reason, since the reason is the value
 */

const { integrityFindings } = require('./detect.js');
const path = require('node:path');
const { isArtifactId, refsOf } = require('./store.js');

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ORACLES = new Set(['deterministic', 'expert', 'judge']);
const TOMBSTONE_REASONS = new Set(['wrong', 'superseded', 'retention']);
const VAGUE_DONE = new Set([
  'good',
  'correct',
  'accurate',
  'proper',
  'clean',
  'complete',
  'quality',
  'reasonable',
  'fine',
  'ok',
]);
const CARRY_KEYS = ['value', 'values', 'data', 'rows', 'records', 'result', 'payload', 'table'];

function isIsoDate(value) {
  return typeof value === 'string' && ISO_DATE.test(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function checkSkill(a, add) {
  const d = a.data;
  if (!nonEmptyString(d.trigger)) add('error', a.id, 'missing trigger');
  if (listOf(d.does_not_apply).length === 0) {
    add('error', a.id, 'does_not_apply is empty; selection is exclusion, so this will be over-applied');
  }
  const steps = listOf(d.steps);
  if (steps.length === 0) add('error', a.id, 'no steps');
  steps.forEach((step, i) => {
    if (!nonEmptyString(step.action)) add('error', a.id, 'step ' + (i + 1) + ' has no action');
    if (!nonEmptyString(step.verify)) add('error', a.id, 'step ' + (i + 1) + ' has no verify');
  });
  if (listOf(d.stop_conditions).length === 0) {
    add('error', a.id, 'stop_conditions is empty; without it the agent improvises at the edges');
  }
  if (!ORACLES.has(d.oracle)) {
    add('error', a.id, 'oracle must be one of deterministic|expert|judge (got ' + JSON.stringify(d.oracle) + ')');
  }
  if (!nonEmptyString(d.definition_of_done)) {
    add('error', a.id, 'missing definition_of_done (observable check required)');
  } else {
    const words = d.definition_of_done.toLowerCase().match(/[a-z]+/g) || [];
    const substantive = words.filter((w) => !VAGUE_DONE.has(w));
    if (substantive.length < 2) {
      add('error', a.id, 'definition_of_done is an adjective, not a check: ' + JSON.stringify(d.definition_of_done));
    }
  }
  const provenance = d.provenance || {};
  if (!isIsoDate(d.verified_at) && !isIsoDate(provenance.verified_at)) {
    add('warn', a.id, 'no verified_at date; staleness detectors will skip this skill');
  }
  if (listOf(d.discriminators).length === 0) {
    add('warn', a.id, 'no discriminators; branches will be guessed rather than selected');
  }
}

function checkPointer(a, add) {
  const d = a.data;
  if (!Number.isInteger(d.ttl_days) || d.ttl_days <= 0) {
    add('error', a.id, 'ttl_days must be a positive integer');
  }
  if (!isIsoDate(d.retrieved_at)) add('error', a.id, 'missing retrieved_at date');
  if (!nonEmptyString(d.access_method)) add('error', a.id, 'missing access_method');
  if (!nonEmptyString(d.semantics)) add('warn', a.id, 'no semantics; the pointer is a URL, not knowledge');
  for (const key of CARRY_KEYS) {
    if (Object.hasOwn(d, key)) {
      add('error', a.id, 'pointer carries ' + JSON.stringify(key) + '; store the access method and semantics, never a copy');
    }
  }
}

function checkFact(a, add) {
  const d = a.data;
  if (!nonEmptyString(d.statement)) add('error', a.id, 'missing statement');
  if (!nonEmptyString(d.key)) add('warn', a.id, 'no key; contradiction detection needs a stable key');
  if (!isIsoDate(d.valid_from)) add('error', a.id, 'missing valid_from (world time)');
  if (!isIsoDate(d.recorded_at)) add('error', a.id, 'missing recorded_at (system time)');
  if (refsOf(d).length === 0) add('error', a.id, 'no source; an unsourced fact cannot be re-verified or deleted');
  if (d.tombstoned !== undefined && typeof d.tombstoned !== 'boolean') {
    add('error', a.id, 'tombstoned must be a boolean');
  }
  if (d.tombstoned) {
    if (!TOMBSTONE_REASONS.has(d.tombstone_reason)) {
      add('error', a.id, 'tombstoned without a reason; expected ' + [...TOMBSTONE_REASONS].join('|'));
    }
  }
  if (d.superseded_by) {
    if (!d.tombstoned) add('error', a.id, 'superseded_by set but the fact is still authoritative');
    if (d.superseded_by === a.id) add('error', a.id, 'a fact cannot supersede itself');
  }
  if (listOf(d.supersedes).includes(a.id)) add('error', a.id, 'a fact cannot supersede itself');
}

function checkDeviation(a, add) {
  const d = a.data;
  if (!nonEmptyString(d.reason) || String(d.reason).trim().length < 10) {
    add('error', a.id, 'missing reason; the reason is the whole value of a deviation');
  }
  if (refsOf(d).length === 0) add('error', a.id, 'deviation overrides nothing');
  if (!['user', 'team', 'client'].includes(d.scope)) {
    add('error', a.id, 'scope must be user|team|client (got ' + JSON.stringify(d.scope) + ')');
  }
}

function checkRubric(a, add) {
  const d = a.data;
  const checks = listOf(d.checks);
  if (checks.length === 0) add('error', a.id, 'no checks');
  checks.forEach((check, i) => {
    if (!nonEmptyString(check.what)) add('error', a.id, 'check ' + (i + 1) + ' has no what');
    if (!nonEmptyString(check.failure_example)) {
      add('error', a.id, 'check ' + (i + 1) + ' has no failure_example; without one it cannot become an eval case');
    }
    if (!['blocking', 'advisory'].includes(check.severity)) {
      add('warn', a.id, 'check ' + (i + 1) + ' severity should be blocking|advisory');
    }
  });
}

function validate(store) {
  const findings = integrityFindings(store).map((f) => ({ severity: 'error', id: f.id, message: f.code + ': ' + f.detail }));
  const add = (severity, id, message) => findings.push({ severity, id, message });
  for (const artifact of store.artifacts.values()) {
    const stem = path.basename(artifact.file, '.json');
    if (stem !== artifact.id) {
      add('error', artifact.id, 'id does not match filename stem ' + JSON.stringify(stem));
    }
    if (!nonEmptyString(artifact.data.owner)) add('error', artifact.id, 'missing owner');
    if (artifact.kind === 'skill') checkSkill(artifact, add);
    if (artifact.kind === 'pointer') checkPointer(artifact, add);
    if (artifact.kind === 'fact') checkFact(artifact, add);
    if (artifact.kind === 'deviation') checkDeviation(artifact, add);
    if (artifact.kind === 'rubric') checkRubric(artifact, add);
    for (const ref of refsOf(artifact.data)) {
      if (isArtifactId(ref) && !store.artifacts.has(ref)) {
        add('error', artifact.id, 'unresolved artifact reference ' + JSON.stringify(ref));
      }
    }
  }
  for (const error of store.errors) findings.push({ severity: 'error', id: '(store)', message: error });
  return findings;
}

function summarize(findings) {
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.length - errors;
  return { errors, warnings, ok: errors === 0 };
}

module.exports = { summarize, validate };
