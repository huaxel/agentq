'use strict';

// Rates are per million tokens. Cache writes use the input rate; cache reads
// fall back to the input rate when no nonzero cache rate is configured.
function tokenCost(usage, price) {
  const inputRate = price.input || 0;
  return (
    (usage.inputTokens || 0) * inputRate +
    (usage.outputTokens || 0) * (price.output || 0) +
    (usage.cacheReadTokens || 0) * (price.cache || inputRate) +
    (usage.cacheWriteTokens || 0) * inputRate
  ) / 1e6;
}

module.exports = { tokenCost };
