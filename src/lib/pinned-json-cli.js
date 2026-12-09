const { execFile, execFileSync } = require('node:child_process');

const DEFAULT_OPTS = {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'ignore'],
  timeout: 300_000,
};

// A failed command or invalid JSON from PATH retries with the pinned package.
function pinnedJsonCli(command, version) {
  const fallbackArgs = args => ['-y', `${command}@${version}`, ...args];

  function run(args, opts = {}) {
    const execOpts = { ...DEFAULT_OPTS, ...opts };
    try {
      return JSON.parse(execFileSync(command, args, execOpts));
    } catch {
      return JSON.parse(execFileSync('npx', fallbackArgs(args), execOpts));
    }
  }

  async function runAsync(args, opts = {}) {
    const execOpts = { ...DEFAULT_OPTS, ...opts };
    try {
      return await execFileJson(command, args, execOpts);
    } catch {
      return execFileJson('npx', fallbackArgs(args), execOpts);
    }
  }

  return { run, runAsync };
}

function execFileJson(command, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(command, args, opts, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); }
      catch (error) { reject(error); }
    });
  });
}

module.exports = { pinnedJsonCli };
