'use strict';
/**
 * Append-only event log.
 *
 * Everything an agent or curator learns about its own performance is an event:
 * a retrieval, a human correction, a four-way failure attribution, an
 * unresolved gap. The log is the audit trail, the source for the detectors,
 * and the only durable answer to "why did the agent do that in March".
 *
 * Never mutate past events. Corrections append; tombstones append.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Four failure causes. They have opposite fixes, which is the whole point. */
const CAUSES = {
  missing: {
    fix: 'capture the missing knowledge',
    wrong_fix: 'nothing, this one genuinely needs more knowledge',
  },
  wrong: {
    fix: 'correct the entry and revert the bad diff',
    wrong_fix: 'adding more knowledge, which leaves the wrong entry in place',
  },
  unretrieved: {
    fix: 'fix the trigger or the routing table',
    wrong_fix: 'adding more knowledge, which makes retrieval noisier',
  },
  misapplied: {
    fix: 'add a discriminator or a stop condition',
    wrong_fix: 'adding more knowledge, which the agent will misapply too',
  },
};

function logPath(root) {
  return path.join(root, 'events', 'events.jsonl');
}

function append(root, type, payload) {
  const file = logPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = Object.assign({ ts: new Date().toISOString(), type }, payload || {});
  // Backfills pass an explicit ts; anything else gets now.
  if (!record.ts) record.ts = new Date().toISOString();
  fs.appendFileSync(file, JSON.stringify(record) + '\n');
  return record;
}

function read(root) {
  const file = logPath(root);
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // A corrupt line must not take down the whole log read.
    }
  }
  return out;
}

function lastRetrieval(root) {
  const out = new Map();
  for (const event of read(root)) {
    if (event.type !== 'retrieval' || !event.artifact) continue;
    const previous = out.get(event.artifact);
    if (!previous || event.ts > previous) out.set(event.artifact, event.ts);
  }
  return out;
}

function corrections(root) {
  return read(root).filter((event) => event.type === 'correction');
}

/** Correction counts per artifact, newest last: recurrence is the investment signal. */
function correctionCounts(root) {
  const out = new Map();
  for (const event of corrections(root)) {
    const id = event.artifact || '(unknown)';
    out.set(id, (out.get(id) || 0) + 1);
  }
  return out;
}

function triages(root) {
  return read(root).filter((event) => event.type === 'triage');
}

function gaps(root, includeResolved) {
  const list = read(root).filter((event) => event.type === 'gap');
  const resolved = new Set(
    read(root)
      .filter((event) => event.type === 'gap_resolved')
      .map((event) => event.gap_id),
  );
  const out = list.map((event) => Object.assign({}, event, { resolved: resolved.has(event.gap_id) }));
  return includeResolved ? out : out.filter((event) => !event.resolved);
}

function recordRetrieval(root, artifact, extra) {
  return append(root, 'retrieval', Object.assign({ artifact }, extra || {}));
}

function recordCorrection(root, artifact, extra) {
  return append(root, 'correction', Object.assign({ artifact }, extra || {}));
}

function recordTriage(root, artifact, cause, extra) {
  if (!CAUSES[cause]) {
    throw new Error('unknown cause ' + JSON.stringify(cause) + '; expected ' + Object.keys(CAUSES).join('|'));
  }
  return append(root, 'triage', Object.assign({ artifact, cause }, extra || {}));
}

function recordGap(root, fields) {
  const seq = read(root).filter((event) => event.type === 'gap').length + 1;
  const gapId = 'gap-' + String(seq).padStart(3, '0');
  return append(root, 'gap', Object.assign({ gap_id: gapId }, fields || {}));
}

function resolveGap(root, gapId, resolvedBy) {
  return append(root, 'gap_resolved', { gap_id: gapId, resolved_by: resolvedBy });
}

module.exports = {
  CAUSES,
  append,
  correctionCounts,
  corrections,
  gaps,
  lastRetrieval,
  logPath,
  read,
  recordCorrection,
  recordGap,
  recordRetrieval,
  recordTriage,
  resolveGap,
  triages,
};
