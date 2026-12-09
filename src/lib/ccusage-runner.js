const { pinnedJsonCli } = require('./pinned-json-cli.js');

// Update the pin only after manual testing and release notes review.
const { run: runCcusageJson, runAsync: runCcusageJsonAsync } = pinnedJsonCli('ccusage', '20.0.18');

function ccusageJsonArgs(command, since) {
  const args = [command, '--json'];
  // Use cached pricing by default; the ROI pipeline fetches prices separately.
  if ((process.env.CCUSAGE_OFFLINE ?? '1') === '1') args.push('--offline');
  if (since) args.push('--since', String(since).replace(/-/g, ''));
  return args;
}

module.exports = { ccusageJsonArgs, runCcusageJson, runCcusageJsonAsync };
