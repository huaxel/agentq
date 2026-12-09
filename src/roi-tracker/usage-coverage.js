'use strict';

// Prefer priced provider usage unless priced ccusage covers materially more
// tokens. Callers decide the grouping and whether to reprice provider records.
function preferProviderUsage(usage, provider) {
  return provider?.cost > 0 && !(usage?.cost > 0 && usage.tokens > 0 &&
    provider.tokens < usage.tokens * 0.95);
}

module.exports = { preferProviderUsage };
