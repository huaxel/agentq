# Agentq Workflow, Orchestrator and Jules

Queue commands, orchestrator HTTP mode, and Jules dispatch.

## Agentq Workflow

### Local queue

```bash
# enqueue work (model can be concrete or 'auto')
npm run agentq -- enqueue --repo /path/to/repo --issue 304 --model auto

# run one ready job
npm run agentq -- run-next

# drain everything ready, with optional verification
npm run agentq -- drain --verify 'npm test'

# inspect the ledger
npm run agentq -- status

# rerun a failed/interrupted job, optionally with a different model
npm run agentq -- requeue --id 3f2a8c1e --model xai/grok-4.5

# clean up finished worktrees/branches
npm run agentq -- prune
```

### Advanced options

```bash
# Timeouts and cancellation
npm run agentq -- drain --timeout 3600            # 1 hour per job
npm run agentq -- cancel --id 3f2a8c1e            # kill a running job

# Parallel execution
npm run agentq -- drain --parallel 3               # run up to 3 jobs concurrently

# Webhook callbacks
npm run agentq -- enqueue --repo /path --issue 42 --callback-url https://hooks.slack.com/...

# Stop condition — natural-language objective check
npm run agentq -- drain --stop-when 'all tests pass'
```

### Usage tracking and sync

```bash
# Import legacy local usage.jsonl into the queue DB (one-shot)
npm run agentq -- import-usage

# Import a legacy JSONL event log (one-shot, idempotent)
npm run agentq -- import-log --log <home>/data/agentq.log
```

### Jules session management

```bash
# Reconnect to in-flight Jules sessions (after crash)
npm run agentq -- jules-reconnect

# List all tracked Jules sessions
npm run agentq -- jules-sessions
```

### Important conventions

- **The database is the queue.** `<home>/data/orchestrator.sqlite` (`--db`/`AGENTQ_DB`) is shared by local mode, the orchestrator, the dashboard and the MCP server. Read `tasks`/`task_events` with `sqlite3`; the old `<home>/data/agentq.log` is imported once with `import-log`.
- **Jobs default to untrusted.** Requires `--trusted`, `--sandbox <wrap>`, or `--allow-untrusted` at run time.
- **Worktrees are isolated.** Each git job runs in `<home>/data/worktrees/job-<task-id>/` (beside the queue database) on branch `agentq/job-<task-id>`.
- **`--model auto`** resolves at run time via `<home>/data/quota.json`. Cheapest model with headroom wins.
- **Task ids are UUIDs.** `--id` and `--depends-on` accept a full id or a unique prefix of at least 6 characters.
- **Dependencies** set via `--depends-on ID[,ID...]`. Blocked jobs skipped until prerequisites succeed.
- **Usage** is written to `usage_records` in the queue DB on completion.
- **Refusals are reported.** A job the worker may not run stays pending and `run-next` prints `job <id8>: <reason>` (exit 2, `refused` in `--json`); it is not an empty queue.
- **`prune` reclaims files only.** It removes finished worktrees/branches, records a `pruned` event, and never deletes task rows or usage.
- **Untrusted CLI enqueues carry `approval_required: 1`.** The local CLI may still run them; HTTP orchestrator workers may not claim them until approved.

### Headless pi wrappers

Two bash scripts run pi headless on a pinned task input (a GitHub issue or a local spec) in isolated worktrees:

| Script | Model argument | Workflow style |
|---|---|---|
| `pi-task.sh <N|task-id> <provider/model>` | required | Single-shot prompt with stop-condition support |
| `pi-workflow.sh <N> <provider/model> [workflow]` | required | 3-phase workflow (analyze → implement → verify) via pi-dynamic-workflows |

Neither wrapper has a default model: a missing model is a usage error (exit 2),
so a dropped subscription is never spent silently. `agentq` always passes the
resolved model as the second argument.

Both capture session JSONL for cost tracking and support `AGENTQ_STOP_WHEN` for natural-language stop conditions. See [pipeline data flow](https://github.com/huaxel/roi-tracker/blob/main/docs/pipeline-data.md) for how session data flows into ROI.

### Key files

| File | Role |
|---|---|
| `bin/agentq.js` | CLI entry point (implementation in `src/interfaces/cli/agentq.js`) |
| `src/runners/execute.js` | Job execution, worktree prep, model picking, verification |
| `src/queue/sources.js` | Local in-process SQLite source and orchestrator HTTP source |
| `src/interfaces/cli/menu.js` | Interactive readline menu |
| `pi-task.sh` | Single-shot headless pi runner (`pi-issue.sh` is a wrapper) |
| `pi-workflow.sh` | 3-phase workflow pi runner |

## Orchestrator Mode

Start the orchestrator:

```bash
npm run orchestrator
# with auth:
AUTH_TOKEN=secret npm run orchestrator -- --host 127.0.0.1 --port 8090
```

Then point agentq at it:

```bash
AGENTQ_SOURCE=orchestrator AGENTQ_ORCHESTRATOR_URL=http://localhost:8090 npm run agentq -- status
```

### API endpoints

| Endpoint | Description |
|---|---|
| `GET /api/tasks` | List tasks (query: `status`, `limit`) |
| `PATCH /api/tasks/:id` | Update priority or prompt |
| `DELETE /api/tasks/:id` | Delete completed task |
| `POST /api/tasks/bulk/{approve,reject,delete}` | Bulk operations |
| `GET /api/tasks/export?format={csv,jsonl}` | Export tasks |
| `GET /api/events` | SSE event stream |
| `GET /api/jules-sessions` | List Jules sessions |
| `GET /api/jules-sessions/inflight` | List in-flight Jules sessions |

### Worker client

For agents that want to claim and report tasks programmatically:

```js
const { OrchestratorWorker } = require('./src/queue/worker.js');
const worker = new OrchestratorWorker('http://localhost:8090', 'my-agent');
await worker.register();
const task = await worker.claimNext();
// ... do work ...
await worker.complete(task.id, { status: 'succeeded' });
```

## Jules Cloud Agent

Dispatch to Jules (Google's cloud coding agent) instead of local pi:

```bash
npm run agentq -- enqueue --repo /path/to/repo --issue 304 --model jules --executor src/runners/jules-issue.js
npm run agentq -- drain --verify 'npm test'
```

Requirements: `JULES_API_KEY` env var, repo connected as a Jules source (GitHub app), `gh` CLI authenticated.

### Session states

| State | Meaning |
|---|---|
| `QUEUED` | Waiting to start |
| `PLANNING` | Analyzing the task |
| `IN_PROGRESS` | Working |
| `COMPLETED` / `SUCCEEDED` | Finished |
| `FAILED` | Failed |
