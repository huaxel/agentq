'use strict';

/**
 * CLI argument parsing, usage help text, and default path/URL constants.
 */

const os = require('node:os');
const path = require('node:path');
const { homeDataPath } = require('@juanbenjumea/roi-tracker/lib/home.js');

// --db / AGENTQ_DB name the SQLite queue: the same file the orchestrator and
// the MCP server use, so local CLI jobs, orchestrator tasks and the dashboard
// all see one queue. `task_events` is the audit trail (one row per transition).
// The default lives under AGENTQ_HOME, never in the checkout.
const defaultDbPath = () => homeDataPath('orchestrator.sqlite');
const DEFAULT_ORCHESTRATOR_URL = 'http://localhost:8090';
const SAVED_WORKFLOWS_DIR = path.join(os.homedir(), '.pi', 'workflows', 'saved');

function usage() {
  return `Usage:
  node bin/agentq.js [global opts] enqueue --repo PATH (--issue N | --spec FILE) [--model MODEL] [--tier T] [--base BRANCH] [--depends-on ID[,ID...]] [--trusted] [--commit|--no-commit] [--commit-author "Name <email>"] [--json]
  node bin/agentq.js [global opts] run-next [--executor PATH] [--verify CMD] [--setup CMD] [--sandbox PATH | --cua] [--allow-untrusted] [--quota PATH] [--tier T] [--retry N] [--retry-base-ms MS] [--stop-when NL] [--json]
  node bin/agentq.js [global opts] run --id ID [--model MODEL|auto] [--tier T] [--executor PATH] [--verify CMD] [--setup CMD] [--sandbox PATH | --cua] [--allow-untrusted] [--quota PATH] [--retry N] [--retry-base-ms MS] [--stop-when NL] [--json]
  node bin/agentq.js [global opts] drain [--executor PATH] [--verify CMD] [--setup CMD] [--sandbox PATH | --cua] [--quota PATH] [--tier T] [--retry N] [--retry-base-ms MS] [--stop-when NL] [--json]
  node bin/agentq.js [global opts] requeue --id ID [--model MODEL] [--json]
  node bin/agentq.js [global opts] recover [--max-age-min N] [--json]
  node bin/agentq.js [global opts] prune [--force] [--json]
  node bin/agentq.js [global opts] pick [--tier small|medium|big] [--quota PATH] [--threshold N] [--private] [--json]
  node bin/agentq.js [global opts] review add (--task ID [--tier T] | --model ID --tier T) --verdict V [--note TEXT] [--reviewer NAME] [--json]
  node bin/agentq.js [global opts] review amend --id N [--verdict V] [--tier T] [--note TEXT] [--json]
  node bin/agentq.js [global opts] review inbox [--limit N] [--json]
  node bin/agentq.js [global opts] review list [--model ID] [--json]
  node bin/agentq.js [global opts] review stats [--json]
  node bin/agentq.js [global opts] review costs [--json]  Recorded USD per accepted task
  node bin/agentq.js [global opts] paths gaps [--json]
  node bin/agentq.js [global opts] status [--active | --status S] [--kind K] [--limit N] [--json]
  node bin/agentq.js [global opts] show --id ID [--json]
  node bin/agentq.js [global opts] save-workflow --name NAME --file PATH [--json]
  node bin/agentq.js [global opts] list-workflows [--json]
  node bin/agentq.js [global opts] cancel --id ID [--json]
  node bin/agentq.js [global opts] import-usage [--json]
  node bin/agentq.js [global opts] import-log --log PATH [--json]
  node bin/agentq.js [global opts] jules-reconnect [--json]
  node bin/agentq.js [global opts] jules-sessions [--json]
  node bin/agentq.js home [init [--force]]

  Task sources:
    --issue N pins a GitHub issue snapshot (captured with gh at enqueue time).
    --spec FILE pins a local Markdown specification: the first "# " heading is
    the title (else the file name) and the whole file is the body. Exactly one
    of --issue or --spec is required. --tier is stored in routing_policy so a
    later dispatch, the model-chosen event and review_task agree on it.
    Commit policy: --commit (the agent commits as it goes) and --no-commit
    (leave everything uncommitted for review) are mutually exclusive. The
    default is --no-commit for --spec tasks and --commit for --issue tasks.
    --commit-author "Name <email>" sets the git identity the agent commits
    under; otherwise the repo's agentq.commitAuthor git config applies, else
    the repo's normal identity.

  Executor selection:
    The runnable's harness picks the executor (pi -> pi-task.sh,
    claude -> claude-task.sh). --executor overrides it; --workflow,
    feedback jobs and --cua stay pi-only. A spec task runs on pi-task.sh
    unless --executor or the task's stored executor says otherwise.

  Worktree setup:
    A fresh git worktree has no installed dependencies. --setup CMD runs
    once in a newly created job worktree before the agent starts (e.g.
    --setup "npm ci"); without it the repo's agentq.setup git config
    applies. A retry skips setup once it has succeeded in that worktree,
    and runs it again after a failed one.
    A failed setup ends the attempt before the agent runs, as
    infrastructure recovery rather than a model failure.

  run --id:
    Claims exactly that task (id or unique prefix) instead of the next one, so
    a dispatcher can hand a specific task to a background worker. Every gate is
    still a refusal: a task refused by admission, of another kind than this
    worker, awaiting approval, or with unsatisfied dependencies stays pending
    and the command exits 2 with the reason. Exit 3 means the queue was busy
    (another process held the SQLite write lock) and nothing ran. --model
    overrides the stored model for this claim only (the same modelOverride the
    orchestrator worker applies); the claimed event keeps the replaced model.

  Workflow options:
    --workflow               Use pi-dynamic-workflows executor instead of pi-task.sh
    --workflow-name NAME     Run a saved workflow from ~/.pi/workflows/saved/

  Auto-routing options:
    --tier small|medium|big  Intelligence floor for --model auto (default: medium)
    --quota PATH             Quota snapshot used for capacity (default: <home>/data/quota.json)
    --private                Exclude paths whose price entry says the provider may
                             retain prompts (dataSharing: true)

  Queue status:
    agentq status            Tasks newest first, then a summary line counting every
                             task in the queue by status. --active keeps only the
                             unfinished ones: pending, blocked or running.

  Path prices:
    agentq paths gaps        Priced models with no runnable on their path, and
                             runnables on a priced path with no price entry

  Track records (outcome reviews):
    agentq review add        Record what a model produced: --tier small|medium|big,
                             --verdict accepted|accepted-with-fixes|rejected.
                             For --task, use its recorded model and tier (tier may be overridden).
                             Off-queue reviews require a known --model and --tier.
    agentq review list       Reviews, newest first (--model to filter).
    agentq review amend      Correct a review (by --id): --verdict, --tier and/or
                             --note, at least one. Model, task and reviewer are
                             frozen; the change is stamped in the review.
    agentq review stats      The per-(model, tier) track records routing uses.
                             A record with enough reviews can make an unscored
                             model eligible; it never reorders scored models.
                             Each row says how many more accepted reviews would
                             unlock it (the needed column).

  Home:
    Everything personal lives outside the checkout, in $AGENTQ_HOME
    (default: \${XDG_CONFIG_HOME:-~/.config}/agentq).
    agentq home              print the resolved home and which config files exist
    agentq home init         create <home>/config + <home>/data and seed the example setup
    agentq home init --force overwrite existing config files with the examples

  Global options:
    --db PATH                SQLite queue file (default: <home>/data/orchestrator.sqlite)
    --source local|orchestrator  queue access mode (default: local)
    --orchestrator-url URL   orchestrator base URL (default: http://localhost:8090)
    --worker-id ID           worker identity: the orchestrator worker name, or
                             the local claim identity (default local-<host>-<pid>)
    --no-quota-refresh       Do not refresh stale quota before an auto-model
                             decision (also AGENTQ_QUOTA_REFRESH=0)
    --auth-token TOKEN       bearer token for orchestrator API
    --kind KIND              task kind: github_issue, spec or feedback (default: github_issue)

  Task ids are UUIDs: --id and --depends-on accept a full id or a unique
  prefix of at least 6 characters.

  A legacy JSONL log is not a queue any more. Import it once:
    agentq --db <home>/data/orchestrator.sqlite import-log --log <home>/data/agentq.log

  Issue and spec jobs default to untrusted (require --trusted to execute bare).
  Feedback jobs are always untrusted and require --sandbox, --cua, or an explicit override.
  --cua runs feedback in a fresh network-isolated local QEMU VM; it cannot run issue jobs.
`;
}

function parseArgs(argv) {
  const args = [...argv];
  const global = {
    db: process.env.AGENTQ_DB || defaultDbPath(),
    source: process.env.AGENTQ_SOURCE || 'local',
    orchestratorUrl: process.env.AGENTQ_ORCHESTRATOR_URL || DEFAULT_ORCHESTRATOR_URL,
    workerId: process.env.AGENTQ_WORKER_ID || null,
    // Stale-quota refresh is on by default; --no-quota-refresh disables it.
    quotaRefresh: true,
    authToken: process.env.AUTH_TOKEN || null,
    kind: process.env.AGENTQ_KIND || 'github_issue',
  };
  while (args[0]?.startsWith('--')) {
    const flag = args.shift();
    if (flag === '--db') global.db = needValue(args, flag);
    else if (flag === '--source') global.source = needValue(args, flag);
    else if (flag === '--orchestrator-url') global.orchestratorUrl = needValue(args, flag);
    else if (flag === '--worker-id') global.workerId = needValue(args, flag);
    else if (flag === '--no-quota-refresh') global.quotaRefresh = false;
    else if (flag === '--auth-token') global.authToken = needValue(args, flag);
    else if (flag === '--kind') global.kind = needValue(args, flag);
    else if (flag === '--help' || flag === '-h') return { command: 'help', global, options: {} };
    else throw new Error(`Unknown global option: ${flag}`);
  }

  const command = args.shift() || 'help';
  const options = {};
  // `agentq home [init]`, `agentq paths gaps` and `agentq review <action>` take a
  // bare subcommand, not a flag.
  if ((command === 'home' || command === 'paths' || command === 'review') && args[0] && !args[0].startsWith('--') && args[0] !== '-h') {
    options.action = args.shift();
  }
  while (args.length) {
    const flag = args.shift();
    // `--help`/`-h` after the command (or after a bare subcommand) is a help
    // request, not an option: print usage and exit 0, even when required
    // options are missing.
    if (flag === '--help' || flag === '-h') return { command: 'help', global, options: {} };
    if (flag === '--json') options.json = true;
    else if (flag === '--repo') options.repo = needValue(args, flag);
    else if (flag === '--issue') options.issue = needValue(args, flag);
    else if (flag === '--spec') options.spec = needValue(args, flag);
    else if (flag === '--id') options.id = needValue(args, flag);
    else if (flag === '--model') options.model = needValue(args, flag);
    else if (flag === '--task') options.task = needValue(args, flag);
    else if (flag === '--verdict') options.verdict = needValue(args, flag);
    else if (flag === '--note') options.note = needValue(args, flag);
    else if (flag === '--reviewer') options.reviewer = needValue(args, flag);
    else if (flag === '--base') options.base = needValue(args, flag);
    else if (flag === '--depends-on') options.dependsOn = needValue(args, flag);
    else if (flag === '--untrusted') options.untrusted = true;
    else if (flag === '--trusted') options.trusted = true;
    else if (flag === '--commit') options.commit = true;
    else if (flag === '--no-commit') options.noCommit = true;
    else if (flag === '--commit-author') options.commitAuthor = needValue(args, flag);
    else if (flag === '--allow-untrusted') options.allowUntrusted = true;
    else if (flag === '--force') options.force = true;
    else if (flag === '--executor') options.executor = needValue(args, flag);
    else if (flag === '--sandbox') options.sandbox = needValue(args, flag);
    else if (flag === '--cua') options.cua = true;
    else if (flag === '--quota') options.quota = needValue(args, flag);
    else if (flag === '--tier') options.tier = needValue(args, flag);
    else if (flag === '--private') options.private = true;
    else if (flag === '--threshold') options.threshold = Number(needValue(args, flag));
    else if (flag === '--verify') options.verify = needValue(args, flag);
    else if (flag === '--setup') options.setup = needValue(args, flag);
    else if (flag === '--retry') options.retries = Number(needValue(args, flag));
    else if (flag === '--retry-base-ms') options.retryBaseMs = Number(needValue(args, flag));
    else if (flag === '--stop-when') options.stopWhen = needValue(args, flag);
    else if (flag === '--callback-url') options.callbackUrl = needValue(args, flag);
    else if (flag === '--timeout') options.timeout = Number(needValue(args, flag)) * 1000; // seconds → ms
    else if (flag === '--parallel') options.parallel = Number(needValue(args, flag));
    else if (flag === '--max-age-min' || flag === '--max-age') options.maxAge = Number(needValue(args, flag));
    else if (flag === '--status') options.status = needValue(args, flag);
    else if (flag === '--active') options.active = true;
    else if (flag === '--kind') options.statusKind = needValue(args, flag);
    else if (flag === '--limit') options.limit = Number(needValue(args, flag));
    else if (flag === '--workflow') options.workflow = true;
    else if (flag === '--workflow-name') options.workflowName = needValue(args, flag);
    else if (flag === '--name') options.name = needValue(args, flag);
    else if (flag === '--file') options.file = needValue(args, flag);
    else if (flag === '--log') options.log = needValue(args, flag);
    else throw new Error(`Unknown option for ${command}: ${flag}`);
  }
  if (options.cua && options.sandbox) throw new Error('--cua and --sandbox are mutually exclusive.');
  if (options.cua && options.executor) throw new Error('--cua selects its own feedback executor; --executor cannot be combined.');
  if (options.cua && (options.workflow || options.workflowName)) throw new Error('--cua cannot be combined with workflow execution.');
  if (options.cua && options.parallel > 1) throw new Error('--cua is limited to one concurrent VM per worker.');
  return { command, global, options };
}

function needValue(args, flag) {
  const value = args.shift();
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return value;
}

module.exports = {
  defaultDbPath,
  DEFAULT_ORCHESTRATOR_URL,
  SAVED_WORKFLOWS_DIR,
  usage,
  parseArgs,
  needValue,
};
