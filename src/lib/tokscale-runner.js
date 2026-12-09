const { pinnedJsonCli } = require('./pinned-json-cli.js');

// Update the pin only after manual testing and release notes review.
// Verified: --json output shape, --since ISO dates, --no-spinner, --group-by.
const { run: runTokscaleJson, runAsync: runTokscaleJsonAsync } = pinnedJsonCli('tokscale', '4.9.0');

module.exports = { runTokscaleJson, runTokscaleJsonAsync };
