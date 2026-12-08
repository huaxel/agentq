'use strict';
/**
 * Curator transactions.
 *
 * A curator is a CI pipeline, not a writer. This module is the pipeline half:
 * propose one diff, verify it, commit or reject. It is model-agnostic, so a
 * curator agent only has to produce `patch` plus evidence, and every safety
 * property stays enforced here rather than in a prompt.
 *
 * Invariants:
 *   - one artifact per proposal, no cross-artifact edits
 *   - identity fields cannot change (id, kind, owner is required)
 *   - nothing commits without a passing verification
 *   - autonomy is earned: an `expert` or `judge` oracle needs a named human
 *   - a human edit after the proposal wins; the proposal must be resubmitted
 *   - applying is atomic (write temp, rename), and version/provenance move with it
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const events = require('./events.js');
const { loadEvalCases } = require('./store.js');
const { validate } = require('./validate.js');
const { impact } = require('./lineage.js');
const { runEvals } = require('./evals.js');

const PROPOSAL_DIR = 'proposals';
const IDENTITY_FIELDS = ['id', 'kind'];
const REQUIRED_FIELDS = ['owner'];

function proposalsDir(store) {
  return path.join(store.root, PROPOSAL_DIR);
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function listProposals(store) {
  const folder = proposalsDir(store);
  if (!fs.existsSync(folder)) return [];
  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
}

function proposalPath(store, id) {
  if (!/^prop-[a-z0-9-]+$/.test(id)) throw new Error('invalid proposal id');
  return path.join(proposalsDir(store), id + '.json');
}

function nextProposalId(store, artifactId) {
  return 'prop-' + crypto.randomUUID() + '-' + artifactId;
}

function saveProposal(store, proposal) {
  fs.mkdirSync(proposalsDir(store), { recursive: true });
  fs.writeFileSync(proposalPath(store, proposal.id), JSON.stringify(proposal, null, 2) + '\n');
  return proposal;
}

function diffArtifacts(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const changes = [];
  for (const key of [...keys].sort()) {
    const left = before ? before[key] : undefined;
    const right = after ? after[key] : undefined;
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      changes.push({ field: key, before: left === undefined ? null : left, after: right === undefined ? null : right });
    }
  }
  return changes;
}

function createProposal(store, input) {
  const artifact = store.artifacts.get(input.artifact);
  if (!artifact) throw new Error('unknown artifact: ' + input.artifact);
  if (!input.patch || typeof input.patch !== 'object') throw new Error('patch must be an object');
  if (!input.reason) throw new Error('a proposal needs a reason; unexplained diffs are unreviewable');

  for (const field of IDENTITY_FIELDS) {
    if (Object.hasOwn(input.patch, field) && input.patch[field] !== artifact.data[field]) {
      throw new Error('a proposal may not change ' + field + '; move the knowledge instead');
    }
  }
  for (const field of REQUIRED_FIELDS) {
    if (!input.patch[field] && !artifact.data[field]) throw new Error('patch drops required field: ' + field);
  }

  const merged = Object.assign({}, artifact.data, input.patch);
  const proposal = {
    id: nextProposalId(store, artifact.id),
    artifact: artifact.id,
    status: 'pending',
    base_hash: digest(fs.readFileSync(artifact.file)),
    created_at: new Date().toISOString(),
    created_by: input.created_by || 'curator',
    reason: input.reason,
    evidence: input.evidence || [],
    patch: input.patch,
    diff: diffArtifacts(artifact.data, merged),
    verification: null,
    approved_by: null,
  };
  for (const key of ['confidence', 'missing', 'finding', 'key']) {
    if (Object.hasOwn(input.extra || {}, key)) proposal[key] = input.extra[key];
  }
  saveProposal(store, proposal);
  events.append(store.root, 'proposal_created', {
    actor: proposal.created_by,
    proposal: proposal.id,
    artifact: artifact.id,
    fields: proposal.diff.map((change) => change.field),
  });
  return proposal;
}

function loadProposal(store, id) {
  const file = proposalPath(store, id);
  if (!fs.existsSync(file)) throw new Error('unknown proposal: ' + id);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** A copy of the store with one artifact body replaced, for validation and eval runs. */
function patchedStore(store, proposal) {
  const original = store.artifacts.get(proposal.artifact);
  if (!original) throw new Error('proposal targets a missing artifact: ' + proposal.artifact);
  const merged = Object.assign({}, original.data, proposal.patch);
  const artifacts = new Map(store.artifacts);
  artifacts.set(original.id, Object.assign({}, original, { data: merged }));
  return Object.assign({}, store, { artifacts });
}

function verificationPlan(store, proposal) {
  const cases = loadEvalCases(store);
  const ids = [proposal.artifact, ...impact(store, proposal.artifact)];
  return ids.map((id) => ({ id, hasCases: (cases.get(id) || []).length > 0 }));
}

function verifyProposal(store, proposal, options) {
  const opts = options || {};
  if (!['pending', 'failed', 'verified'].includes(proposal.status)) {
    throw new Error('cannot verify a proposal in status ' + proposal.status);
  }
  const verification = evaluateCandidate(store, proposal, finalBody(store, proposal), opts);
  proposal.verification = verification;
  proposal.status = verification.ok ? 'verified' : 'failed';
  saveProposal(store, proposal);
  events.append(store.root, verification.ok ? 'proposal_verified' : 'proposal_failed', {
    actor: 'curator', proposal: proposal.id, artifact: proposal.artifact,
    introduced_errors: verification.introduced_errors,
    eval_failures: verification.evals.filter((r) => r.ok === false).map((r) => r.artifact),
  });
  return verification;
}

function evaluateCandidate(store, proposal, body, opts) {
  const patched = patchedStore(store, proposal);
  patched.artifacts.get(proposal.artifact).data = body;
  const findings = (view) => validate(view).filter((f) => f.severity === 'error');
  const baseline = new Set(findings(store).map((f) => JSON.stringify(f)));
  const introduced = findings(patched).filter((f) => !baseline.has(JSON.stringify(f)));

  const cases = loadEvalCases(store);
  const plan = verificationPlan(store, proposal);
  const evalResults = [];
  // Commands read files relative to cwd, not the in-memory artifact map.
  const candidate = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-verify-'));
  try {
    fs.cpSync(store.root, candidate, {
      recursive: true,
      filter(file) {
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error('symlink in verification input: ' + file);
        return true;
      },
    });
    const artifact = patched.artifacts.get(proposal.artifact);
    fs.writeFileSync(path.join(candidate, path.relative(store.root, artifact.file)), JSON.stringify(artifact.data, null, 2) + '\n');
    for (const step of plan) {
      for (const result of runEvals({ ...patched, root: candidate }, cases, step.id, opts)) evalResults.push(result);
    }
  } finally {
    fs.rmSync(candidate, { recursive: true, force: true });
  }
  const evalFailures = evalResults.filter((r) => r.ok === false);

  const ok = introduced.length === 0 && evalFailures.length === 0;
  const verification = {
    ran_at: new Date().toISOString(),
    ok,
    introduced_errors: introduced.map((f) => f.message),
    evals: evalResults.map((r) => ({ artifact: r.artifact, ok: r.ok, passed: r.passed || 0, skipped: r.skipped || 0, failed: r.failed || 0 })),
    plan,
  };
  return verification;
}

function autonomy(store, proposal) {
  const artifact = store.artifacts.get(proposal.artifact);
  const oracle = artifact.data.oracle || 'expert';
  const verified = proposal.verification?.evals?.find((r) => r.artifact === proposal.artifact);
  const guarded = Boolean(verified?.ok && verified.passed > 0 && verified.skipped === 0);
  const changesPolicy = Object.hasOwn(proposal.patch, 'oracle') && proposal.patch.oracle !== oracle;
  const removesGuard = ['does_not_apply', 'stop_conditions', 'discriminators'].some((key) =>
    Object.hasOwn(proposal.patch, key) && (artifact.data[key] || []).some((old) =>
      !(Array.isArray(proposal.patch[key]) && proposal.patch[key].some((item) => JSON.stringify(item) === JSON.stringify(old)))));
  return { oracle, guarded, autoCommit: oracle === 'deterministic' && !changesPolicy && !removesGuard && guarded };
}

function humanEditedSince(store, proposal) {
  const artifact = store.artifacts.get(proposal.artifact);
  if (!artifact) return true;
  const created = Date.parse(proposal.created_at);
  // mtime carries sub-millisecond precision, so compare whole milliseconds;
  // otherwise a proposal races its own target file.
  return !fs.existsSync(artifact.file) || digest(fs.readFileSync(artifact.file)) !== proposal.base_hash ||
    Math.floor(fs.statSync(artifact.file).mtimeMs) > created;
}

function finalBody(store, proposal, approver) {
  const artifact = store.artifacts.get(proposal.artifact);
  const merged = Object.assign({}, artifact.data, proposal.patch);
  if (Number.isInteger(merged.version)) merged.version = merged.version + 1;
  merged.provenance = Object.assign({}, merged.provenance, {
    verified_at: new Date().toISOString().slice(0, 10),
    verified_by: approver || proposal.created_by || 'curator',
  });

  return merged;
}

function applyArtifact(artifact, merged) {
  const temp = artifact.file + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(merged, null, 2) + '\n');
  fs.renameSync(temp, artifact.file);
  return merged;
}

function commitProposal(store, proposal, options) {
  const opts = options || {};
  if (!['verified', 'pending'].includes(proposal.status)) {
    throw new Error('cannot commit a proposal in status ' + proposal.status);
  }
  if (!proposal.verification || !proposal.verification.ok) {
    throw new Error('cannot commit without a passing verification; run verify first');
  }
  if (proposal.status !== 'verified' || humanEditedSince(store, proposal)) {
    throw new Error('target changed or not verified; rebase and resubmit');
  }
  if (JSON.stringify(diffArtifacts(store.artifacts.get(proposal.artifact).data, { ...store.artifacts.get(proposal.artifact).data, ...proposal.patch })) !== JSON.stringify(proposal.diff)) {
    throw new Error('proposal patch differs from reviewed diff; rebase and resubmit');
  }
  const merged = finalBody(store, proposal, opts.approveBy);
  const verification = evaluateCandidate(store, proposal, merged, opts);
  if (!verification.ok) throw new Error('cannot commit: candidate no longer passes verification');
  const gate = autonomy(store, { ...proposal, verification });
  if (!gate.autoCommit && !opts.approveBy) {
    throw new Error(
      'oracle is ' + gate.oracle + (gate.guarded ? '' : ' and there is no complete deterministic verification (failed, skipped, or no frozen cases)') +
        '; autonomous commit is not allowed, pass --approve-by',
    );
  }
  if (humanEditedSince(store, proposal)) {
    throw new Error('a human edited ' + proposal.artifact + ' after this proposal was created; rebase and resubmit');
  }

  const before = store.artifacts.get(proposal.artifact).data;
  applyArtifact(store.artifacts.get(proposal.artifact), merged);
  proposal.verification = verification;
  proposal.status = 'committed';
  proposal.approved_by = opts.approveBy || null;
  proposal.committed_at = new Date().toISOString();
  saveProposal(store, proposal);
  events.append(store.root, 'artifact_write', {
    actor: opts.approveBy ? 'human' : 'curator',
    artifact: proposal.artifact,
    proposal: proposal.id,
    fields: diffArtifacts(before, merged).map((change) => change.field),
  });
  return { artifact: proposal.artifact, diff: diffArtifacts(before, merged) };
}

function rejectProposal(store, proposal, reason) {
  proposal.status = 'rejected';
  proposal.rejected_reason = reason || null;
  saveProposal(store, proposal);
  events.append(store.root, 'proposal_rejected', {
    actor: 'human',
    proposal: proposal.id,
    artifact: proposal.artifact,
    reason: reason || null,
  });
  return proposal;
}

/** Fields a proposal touches, for review display. */
function touchedFields(proposal) {
  return proposal.diff.map((change) => change.field);
}

module.exports = {
  autonomy,
  commitProposal,
  createProposal,
  diffArtifacts,
  humanEditedSince,
  listProposals,
  loadProposal,
  nextProposalId,
  patchedStore,
  rejectProposal,
  touchedFields,
  verificationPlan,
  verifyProposal,
};
