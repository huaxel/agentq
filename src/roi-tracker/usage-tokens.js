'use strict';

// Reasoning tokens are reported separately, not added to billed token totals.
function tokensOf(record) {
  return (record.inputTokens || 0) + (record.outputTokens || 0) +
    (record.cacheReadTokens || 0) + (record.cacheWriteTokens || 0);
}

function addTokenCounts(target, record, tokens = tokensOf(record)) {
  target.inputTokens += record.inputTokens || 0;
  target.outputTokens += record.outputTokens || 0;
  target.cacheReadTokens += record.cacheReadTokens || 0;
  target.cacheWriteTokens += record.cacheWriteTokens || 0;
  target.tokens += tokens;
}

module.exports = { tokensOf, addTokenCounts };
