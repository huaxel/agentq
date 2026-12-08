'use strict';
/**
 * Curator planning — turn detector findings into routed work.
 *
 * Detectors say what looks wrong. Planning says who can fix it and what they
 * need, because most knowledge fixes are not rewriting: they are asking the one
 * person who knows, resolving a pointer against live data, or harvesting an eval
 * case from a correction that already happened.
 *
 * Three properties matter:
 *   - every item names a human (owner or escalation contact), not a team alias
 *   - items are deduplicated against open gaps, so nobody is asked twice
 *   - the plan is watermark-gated: identical findings on a second run produce no
 *     new work and no compute, which is the whole point of event-driven curation
 */

const crypto = require('node:crypto');

const events = require('./events.js');
const { detect } = require('./detect.js');
const { loadEvalCases } = require('./store.js');
const { runEvals } = require('./evals.js');
const curator = require('./curator.js');

/**
 * code -> { cause, needs, autonomy, question }
 *
 * needs explains what the fixer must bring:
 *   live-data  resolve against the source, not from memory
 *   tacit      a decision only a person holds
 *   authority  who wins when two entries disagree
 *   eval       a frozen case has to be harvested from a past correction
 *   mechanical a proposal can be generated without new information
 */
const PLAYBOOK = {
  stale_pointer: {
    cause: 'wrong',
    needs: 'live-data',
    autonomy: 'propose',
    question: 'Re-resolve this pointer against the source and refresh its semantics. What changed?',
  },
  unverified_skill: {
    cause: 'wrong',
    needs: 'mechanical',
    autonomy: 'auto',
    question: '',
  },
  never_retrieved: {
    cause: 'unretrieved',
    needs: 'tacit',
    autonomy: 'ask',
    question: 'Is this skill never loaded because its trigger is wrong, or because the work it covers no longer happens?',
  },
  dead_knowledge: {
    cause: 'unretrieved',
    needs: 'authority',
    autonomy: 'ask',
    question: 'Should this skill still exist? If yes, what would make an agent load it?',
  },
  ambiguous_trigger: {
    cause: 'unretrieved',
    needs: 'tacit',
    autonomy: 'ask',
    question: 'These skills share a trigger. Which one applies when, and what belongs in does_not_apply?',
  },
  contradiction: {
    cause: 'wrong',
    needs: 'authority',
    autonomy: 'ask',
    question: 'These entries disagree. Which one is authoritative now, and which gets a tombstone?',
  },
  near_duplicate: {
    cause: 'wrong',
    needs: 'tacit',
    autonomy: 'ask',
    question: 'These are near duplicates. Merge them into one canonical artifact, or state the difference that must survive.',
  },
  depends_on_dead: {
    cause: 'wrong',
    needs: 'authority',
    autonomy: 'ask',
    question: 'This artifact depends on a superseded entry. Is the replacement correct for this dependent, and what else changes?',
  },
  unguarded_skill: {
    cause: 'missing',
    needs: 'eval',
    autonomy: 'ask',
    question: 'Which past run or correction should become the first frozen case for this skill?',
  },
};

function ownerOf(store, id) {
  const first = String(id).split(',')[0];
  const artifact = store.artifacts.get(first);
  if (!artifact) return 'unassigned';
  const escalation = artifact.data.escalation || {};
  return escalation.who || artifact.data.owner || 'unassigned';
}

function toItem(store, finding, options) {
  const playbook = PLAYBOOK[finding.code];
  if (!playbook) return null;
  const item = {
    key: finding.code + ':' + finding.id,
    code: finding.code,
    severity: finding.severity,
    artifact: finding.id,
    owner: ownerOf(store, finding.id),
    cause: playbook.cause,
    needs: playbook.needs,
    autonomy: playbook.autonomy,
    action: finding.fix,
    question: playbook.question,
    detail: finding.detail,
  };
  if (options.today) item.today = options.today;
  return item;
}

/** Keys that already have an open gap or a live proposal, so we do not ask twice. */
function alreadyTracked(store) {
  const keys = new Set();
  for (const gap of events.gaps(store.root)) keys.add(gap.key || '');
  for (const proposal of curator.listProposals(store)) {
    if (proposal.status === 'pending' || proposal.status === 'verified') {
      keys.add(proposal.key || '');
    }
  }
  return keys;
}

function fingerprint(items) {
  const keys = items.map((item) => item.key).sort().join('|');
  return crypto.createHash('sha1').update(keys).digest('hex').slice(0, 12);
}

function lastRun(store) {
  const runs = events.read(store.root).filter((event) => event.type === 'curate_run');
  return runs.length === 0 ? null : runs[runs.length - 1];
}

function plan(store, options) {
  const opts = options || {};
  const findings = detect(store, { today: opts.today });
  const tracked = alreadyTracked(store);
  const all = findings.map((finding) => toItem(store, finding, opts)).filter(Boolean);
  const items = [];
  const suppressed = [];
  for (const item of all) {
    if (tracked.has(item.key)) {
      if (opts.includeTracked) {
        items.push(Object.assign({}, item, { tracked: true }));
      } else {
        suppressed.push({ key: item.key, reason: 'already tracked by an open gap or live proposal' });
      }
      continue;
    }
    items.push(item);
  }
  // The watermark covers every finding, not just the untracked ones, so a second
  // identical scan is recognisable as "no new signals" rather than "new work".
  const prints = fingerprint(all);
  const previous = lastRun(store);
  const unchanged = Boolean(previous && previous.fingerprint === prints);
  return {
    items,
    suppressed,
    fingerprint: prints,
    previous: previous ? previous.ts : null,
    unchanged,
    // Explicit action flags always win; the gate only suppresses passive rescans.
    gated: unchanged && !opts.force && !opts.action,
  };
}

/** Record the run so the next identical plan is gated instead of recomputed. */
function recordPlan(store, result, opened) {
  return events.append(store.root, 'curate_run', {
    actor: 'curator',
    fingerprint: result.fingerprint,
    items: result.items.length,
    opened,
  });
}

/** Route the items whose fix needs a person. Mechanical and propose-only items stay in the queue. */
function openGaps(store, items) {
  const opened = [];
  for (const item of items) {
    if (item.needs === 'mechanical') continue;
    if (item.autonomy === 'auto') continue;
    const gap = events.recordGap(store.root, {
      key: item.key,
      cause: item.cause,
      missing: item.question || item.detail,
      addressed_to: item.owner,
      best_guess: item.action,
    });
    opened.push(gap.gap_id);
  }
  return opened;
}

/**
 * Mechanical proposals: a verification refresh whose only justification is that the
 * frozen cases still pass. Refused when they do not, which is the point.
 */
function proposeMechanical(store, items, options) {
  const opts = options || {};
  const cases = loadEvalCases(store);
  const created = [];
  const refused = [];
  for (const item of items) {
    if (item.needs !== 'mechanical') continue;
    const artifactId = item.artifact;
    if ((cases.get(artifactId) || []).length === 0) {
      refused.push({ artifact: artifactId, reason: 'no frozen cases, so nothing can justify the refresh' });
      continue;
    }
    const results = runEvals(store, cases, artifactId, opts);
    const failed = results.filter((r) => !r.ok || !r.passed || r.skipped);
    if (failed.length > 0) {
      refused.push({ artifact: artifactId, reason: 'frozen cases fail; this is a repair, not a refresh' });
      continue;
    }
    const artifact = store.artifacts.get(artifactId);
    const proposal = curator.createProposal(store, {
      artifact: artifactId,
      patch: {
        provenance: Object.assign({}, artifact.data.provenance, {
          verified_at: (opts.today || new Date().toISOString().slice(0, 10)),
          verified_by: 'curator',
        }),
      },
      reason: 'frozen cases still pass; refreshing the verification date',
      evidence: ['eval:' + artifactId],
      created_by: 'curator',
      extra: { key: item.key },
    });
    created.push(proposal.id);
  }
  return { created, refused };
}

module.exports = {
  PLAYBOOK,
  alreadyTracked,
  fingerprint,
  openGaps,
  plan,
  proposeMechanical,
  recordPlan,
};
