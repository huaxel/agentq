'use strict';

// An all-failure collection must not overwrite existing data. The first
// empty run may write a shape-compatible stub, but callers report failure.
function snapshotWriteDecision(previous, next) {
  if (Object.keys(next ?? {}).length) return 'write';
  return Object.keys(previous ?? {}).length ? 'keep' : 'empty';
}

module.exports = { snapshotWriteDecision };
